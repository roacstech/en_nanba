import { BadGatewayException, BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PhiMaskerService } from './phi-masker.service';
import { LlmService } from '../llm/llm.service';
import { QdrantService } from '../database/qdrant.service';
import { Neo4jService } from '../database/neo4j.service';
import { PostgresService } from '../database/postgres.service';
import { RadarService } from '../graph/radar.service';
import { ExternalTerminologiesService } from '../normalization/external-terminologies.service';
import {
  ClinicalReasoningResponseSchema,
  ClinicalReasoningResponse,
  MissingInformationResponseSchema,
  MissingInformationResponse,
  MissingInformationItem,
} from './schemas/clinical-reasoning.schema';

interface IntakeSession {
  id: string;
  patientId?: string;
  baseNote: string;
  answeredFields: Record<string, { label: string; value: string }>;
  extraNotes: string[];
  lastAskedFields: string[];
  lastAskedItems?: MissingInformationItem[];
  round: number;
  updatedAt: number;
}

@Injectable()
export class LangChainOrchestratorService {
  private readonly logger = new Logger(LangChainOrchestratorService.name);
  private readonly intakeSessions = new Map<string, IntakeSession>();
  private static readonly SESSION_TTL_MS = 24 * 60 * 60 * 1000;
  private static readonly MAX_LOOP_ROUNDS = 5;

  constructor(
    private phiMasker: PhiMaskerService,
    private llmService: LlmService,
    private qdrantService: QdrantService,
    private neo4jService: Neo4jService,
    private postgresService: PostgresService,
    private radarService: RadarService,
    private externalTerminologies: ExternalTerminologiesService,
  ) { }

  // Full Clinical Reasoning Pipeline: Context Fetch -> Graph Radar -> PHI Mask -> RAG -> Gemini -> Zod Validation
  async executeClinicalReasoning(
    patientId?: string,
    additionalClinicalNote?: string,
    sessionId?: string,
  ): Promise<{
    validatedResponse: ClinicalReasoningResponse;
    phiScrubbedTokensCount: number;
    ragContextItemsCount: number;
    graphNodesAnalyzed: number;
    deterministicRadarAlertsCount: number;
  }> {
    let intakeSession: IntakeSession | null = null;
    if (sessionId) {
      intakeSession =
        this.intakeSessions.get(sessionId) ||
        (await this.postgresService.getIntakeSession?.<IntakeSession>(sessionId)) ||
        null;
      if (!intakeSession) {
        throw new NotFoundException(`Intake session '${sessionId}' not found or expired.`);
      }
    }

    const activePatientId = patientId || intakeSession?.patientId;
    this.logger.log(
      `Starting AI Orchestration pipeline for ${activePatientId ? `patient: ${activePatientId}` : 'general clinical note'}`,
    );

    // 1. Fetch patient profile & graph (only when patientId is provided)
    const patient = activePatientId ? await this.postgresService.getPatientById(activePatientId) : null;
    const graphData = activePatientId ? await this.neo4jService.getPatientGraph(activePatientId) : { nodes: [], relationships: [] };
    const radarAlerts = activePatientId ? await this.radarService.evaluatePatientRadar(activePatientId) : [];

    // Format past medical history and remissions (e.g. Cancer, Blood Cancer)
    const pastHistory = (patient?.pastDiseases && patient.pastDiseases.length > 0)
      ? patient.pastDiseases.map((p: any) => {
        if (typeof p === 'string') return p;
        return `${p.condition} (${p.year}: ${p.status || 'Past history'}${p.notes ? ` - ${p.notes}` : ''})`;
      }).join('; ')
      : 'None documented';
    // Clean and sanitize allergies (filters out dirty entries like null, None, or blanks)
    const cleanedAllergies = (patient?.allergies || [])
      .map((a: string) => a?.trim())
      .filter((a: string) => {
        if (!a) return false;
        const lower = a.toLowerCase();
        return !lower.startsWith('null') && !lower.startsWith('none') && lower !== '[]';
      });
    const allergiesStr = cleanedAllergies.length > 0 ? cleanedAllergies.join(', ') : 'None documented';

    // 2. PHI / PII Masking: De-identify all patient identifiers
    const sessionNote = intakeSession ? this.composeSessionNote(intakeSession) : '';
    const rawNote =
      additionalClinicalNote?.trim() ||
      sessionNote ||
      `Patient presenting for clinical evaluation. Active chronic conditions: ${patient?.chronicConditions?.join(', ') || 'None'}. Past Medical History / Remissions: ${pastHistory}. Known allergies: ${allergiesStr}. Vitals: BP ${patient?.vitals?.bloodPressure || 'N/A'}, HR ${patient?.vitals?.heartRate || 'N/A'} bpm.`;

    const maskResult = this.phiMasker.maskPatientData(rawNote, patient);


    // 3. RAG Retrieval via Qdrant: Retrieve clinical guidelines and drug contraindication facts
    const queryTerms = [
      ...graphData.nodes.filter(n => n.label === 'Medication').map(n => n.properties.name),
      ...graphData.nodes.filter(n => n.label === 'Diagnosis').map(n => n.properties.name),
    ].join(' ');

    const ragGuidelineChunks = queryTerms.trim().length > 0
      ? await this.qdrantService.searchTerminology(queryTerms, undefined, 4)
      : [];

    // 4. Construct LangChain Prompt Context
    const systemInstruction = `You are the EN NANBA Clinical Intelligence Core, an expert clinical decision support AI operating under strict medical evidence and safety guidelines.
Your role is to analyze de-identified clinical graph data, detect contraindications, gaps in care, and synthesize a differential diagnosis.

STRICT CLINICAL EVIDENCE & VITAL FIDELITY RULES:
1. NEVER invent, fabricate, or alter the patient's vitals. 
   - A blood pressure of 120/80 mmHg is strictly NORMAL. Do NOT state the patient has "High Blood Pressure" or "BP > 140/90" unless their provided BP reading is actually elevated above 135/85.
   - An oxygen saturation (SpO2) >= 95% is strictly NORMAL. Do NOT claim inadequate oxygen therapy or prescribe supplemental oxygen unless hypoxemia (SpO2 < 94%) or active oxygen therapy is explicitly documented.
   - Do NOT diagnose Essential Hypertension unless explicitly documented under active chronic conditions or supported by elevated BP readings.
2. LAB INTEGRITY: Do NOT invent lab values (such as eGFR) not provided in the case narrative.
3. ALLERGY ACCURACY: Only identify verified allergens (e.g. Penicillin) as contraindications. Never invent imaginary drug names.

CRITICAL INSTRUCTION: You MUST return a single, valid, strictly formatted JSON object adhering to this schema:
{
  "patientSummary": string,
  "keyFindings": string[],
  "differentialDiagnoses": [
    { "conditionName": string, "icdCode": string, "probability": "HIGH"|"MODERATE"|"LOW", "supportingEvidence": string[], "refutingEvidence": string }
  ],
  "contradictionsIdentified": [
    { "severity": "CRITICAL"|"HIGH"|"MEDIUM"|"LOW", "hazard": string, "entitiesInvolved": string[], "recommendation": string }
  ],
  "evidenceCitations": [
    { "source": string, "excerpt": string }
  ],
  "recommendedPlan": {
    "immediateActions": string[],
    "suggestedInvestigations": string[],
    "alternativeTherapies": string[]
  },
  "safetyRiskLevel": "CRITICAL"|"HIGH"|"MODERATE"|"LOW",
  "missingInformation": [
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string }
  ],
  "validationTimestamp": string
}
Keep every string concise (1 short sentence), with at most 2 differentialDiagnoses, 2 missingInformation items, 2 evidenceCitations, and 2 items per recommendedPlan array.
CODING RULE: Always use official WHO ICD-11 MMS codes ONLY (e.g. MG26, 1D9Z, 1D2Z, 1A07, 8A84, CA07, CA00). NEVER use ICD-10 codes (such as R51.9, J20.9, R50-R77) or ICD-9 numeric codes (such as 078.9, 079.9).
STRICT GROUNDING: Before generating any conditionName under differentialDiagnoses, perform a comprehensive, complaint-specific clinical gap analysis and populate missingInformation with the key missing history, exam, or vital parameters for that complaint. Base differentialDiagnoses and supportingEvidence ONLY on symptoms, vitals, and labs explicitly present in the case. Every differentialDiagnosis MUST have at least 1 supportingEvidence from the note—do NOT pad with unsupported diagnoses (e.g. Tuberculosis without cough/weight loss, or Diabetes/Angina without relevant findings).
ORGAN-SPECIFIC DIAGNOSIS RULE: NEVER include an organ-specific diagnosis unless its defining localizing symptoms are explicitly documented in the encounter note. In particular, if cough, cold, runny nose, nasal congestion, sore throat, sputum, and shortness of breath are absent, DO NOT include Upper Respiratory Tract Infection, Common Cold, Sinusitis, Bronchitis, Pharyngitis, or Pneumonia anywhere in differentialDiagnoses, evidenceCitations, or suggestedInvestigations (not even as LOW). Only consider infectious/viral syndromes when fever or infectious symptoms are documented; match every diagnosis strictly to the organ system and symptoms actually present in the note. NEVER invent unmentioned lab values. NEVER flag equivalent age/demographic phrasing (e.g. "45 years old" vs "45-year-old male") as a contradiction.
Do NOT include any markdown backticks or commentary outside the JSON.`;

    const demographicsLine = patient
      ? `Patient Token: ${maskResult.tokensMap['[EN_NANBA_ID_REDACTED]'] ? '[EN_NANBA_ID_REDACTED]' : activePatientId}\nAge: ${patient.age ?? 'Not specified'}, Gender: ${patient.gender ?? 'Not specified'}`
      : `Demographics: Extract directly from the Sanitized Encounter Notes below (if stated there, do not mark as unknown).`;

    const promptPayload = `
DE-IDENTIFIED CLINICAL CASE:
${demographicsLine}
Sanitized Encounter Notes: ${maskResult.sanitizedText}

ACTIVE CLINICAL GRAPH NODES:
${graphData.nodes.map(n => `- [${n.label}] ${n.properties.name || n.properties.id} (Code: ${n.properties.icdCode || n.properties.rxNormCode || n.properties.loincCode || 'N/A'})`).join('\n')}

GRAPH RELATIONSHIPS:
${graphData.relationships.map(r => `- (${r.sourceId}) -[${r.type}]-> (${r.targetId})`).join('\n')}

DETERMINISTIC GRAPH RADAR ALERTS TRIGGERED:
${radarAlerts.map(a => `* [${a.severity}] ${a.ruleName}: ${a.summary} Hazard: ${a.clinicalHazard}`).join('\n')}

RAG CLINICAL KNOWLEDGE / DICTIONARY CONTEXT:
${ragGuidelineChunks.map(g => `* [${g.system} - ${g.code}] ${g.display}: ${g.description}`).join('\n')}

Synthesize the patient case, validate the deterministic alerts, identify all critical contraindications, and provide evidence-backed recommendations.
`;

    // 5. Call LLM Model
    const rawAiOutput = await this.llmService.generateClinicalReasoning(promptPayload, systemInstruction);


    // 6. Resilient JSON Extraction + Normalization + Strict Zod Validation Layer
    const parsedJson = this.extractJsonFromAiOutput(rawAiOutput);
    const normalizedJson = this.normalizeAiReasoningPayload(parsedJson);
    const validationResult = ClinicalReasoningResponseSchema.safeParse(normalizedJson);

    if (!validationResult.success) {
      this.logger.error(`Zod Schema Validation Failed: ${JSON.stringify(validationResult.error.format())}`);
      throw new BadGatewayException(`AI Output failed clinical safety validation schema.`);
    }

    const validatedResponse = validationResult.data;

    // 6a. Ensure keyFindings and missingInformation are populated and consistent with the case
    const answeredExcludeSet = intakeSession
      ? new Set(Object.keys(intakeSession.answeredFields))
      : undefined;
    validatedResponse.patientSummary = this.resolvePatientSummary(
      maskResult.sanitizedText,
      patient,
      validatedResponse.patientSummary,
    );
    validatedResponse.keyFindings = this.resolveKeyFindings(
      maskResult.sanitizedText,
      patient,
      validatedResponse.keyFindings || [],
    );
    const intakeCompleted = Boolean(intakeSession && intakeSession.lastAskedFields.length === 0);
    validatedResponse.missingInformation = intakeCompleted
      ? []
      : this.resolveMissingInformation(
        rawNote,
        patient,
        validatedResponse.missingInformation || [],
        answeredExcludeSet,
      );
    validatedResponse.validationTimestamp = new Date().toISOString();

    // 6b. Enforce clinical evidence grounding on differentialDiagnoses & contradictionsIdentified
    const lowerNoteForGrounding = rawNote.toLowerCase();
    const positiveNoteForResp = lowerNoteForGrounding
      .replace(
        /\b(?:dyspnea|shortness\s+of\s+breath|cough|cold|rhinorrhea|nasal\s+congestion|sore\s+throat|respiratory\s+symptoms?)\s*:\s*(?:no|none|negative|absent|denied)[^.;\n]*/gi,
        ' ',
      )
      .replace(
        /\b(?:no|without|denies?|denied|absent|negative\s+for)\s+(?:any\s+)?(?:cough|cold|runny\s+nose|rhinorrhea|nasal\s+congestion|stuffy\s+nose|sore\s+throat|sputum|phlegm|wheez\w*|dyspnea|shortness\s+of\s+breath|breathless\w*|respiratory\s+symptoms?|uri\s+symptoms?)\b/gi,
        ' ',
      );
    const hasRespiratorySymptoms =
      /\b(?:cough|cold|runny\s+nose|rhinorrhea|nasal|congestion|stuffy\s+nose|sore\s+throat|pharyng\w*|sneez\w*|sputum|phlegm|wheez\w*|dyspnea|shortness\s+of\s+breath|breathless\w*|sinus\w*)\b/i.test(
        positiveNoteForResp,
      );

    if (Array.isArray(validatedResponse.contradictionsIdentified)) {
      const noteAges = new Set(
        Array.from(lowerNoteForGrounding.matchAll(/\b(\d{1,3})\s*(?:-|\s)?(?:year|yr)s?(?:\s*-?\s*old)?\b/g)).map(
          m => m[1],
        ),
      );
      if (patient?.age != null) noteAges.add(String(patient.age));
      if (noteAges.size <= 1) {
        validatedResponse.contradictionsIdentified = validatedResponse.contradictionsIdentified.filter(
          c => !/\b(?:inconsistent|conflicting|unknown|missing)\b.*\bage\b|\bage\b.*\b(?:inconsistent|conflict|discrepancy)\b/i.test(c.hazard || ''),
        );
      }
      const spo2Matches = Array.from(lowerNoteForGrounding.matchAll(/\b(?:spo2|oxygen\s*saturation|o2\s*sat)\D{0,10}(\d{2,3})\s*%?/g)).map(m =>
        Number(m[1]),
      );
      if (patient?.vitals?.oxygenSaturation != null) {
        spo2Matches.push(Number(patient.vitals.oxygenSaturation));
      }
      const hasHypoxemiaOrOxygenTherapy =
        spo2Matches.some(v => v > 0 && v < 94) ||
        /\b(?:hypox(?:ia|emia)|oxygen\s*therapy|o2\s*therapy|supplemental\s*oxygen|nasal\s*cannula|ventilator|non-rebreather)\b/i.test(
          lowerNoteForGrounding,
        );
      if (!hasHypoxemiaOrOxygenTherapy) {
        validatedResponse.contradictionsIdentified = validatedResponse.contradictionsIdentified.filter(
          c =>
            !/\b(?:oxygen\s*therapy|supplemental\s*oxygen|inadequate\s*oxygen)\b/i.test(
              `${c.hazard || ''} ${(c.entitiesInvolved || []).join(' ')}`,
            ),
        );
        if (validatedResponse.recommendedPlan?.immediateActions) {
          validatedResponse.recommendedPlan.immediateActions =
            validatedResponse.recommendedPlan.immediateActions.filter(
              act => !/\b(?:continue\s+oxygen\s+therapy|supplemental\s+oxygen|prescribe\s+oxygen)\b/i.test(act),
            );
        }
      }
      const hasNumericTemp =
        /(?:^|[\s,(])\d+(?:\.\d+)?\s*°\s*[fc]\b/i.test(lowerNoteForGrounding) ||
        /\b(?:9[4-9]|10[0-9]|3[4-9]|4[0-3])(?:\.\d+)?\s*°?\s*[fc]\b/i.test(lowerNoteForGrounding);
      if (hasNumericTemp) {
        validatedResponse.contradictionsIdentified = validatedResponse.contradictionsIdentified.filter(
          c =>
            !/\b(?:inadequate|missing|unknown|unmeasured)\b.*\btemp(?:erature)?\b|\btemp(?:erature)?\b.*\b(?:not\s+measured|missing|unknown|inadequate)\b/i.test(
              c.hazard || '',
            ),
        );
      }
      const bpMatch = lowerNoteForGrounding.match(/\b(\d{2,3})\s*\/\s*(\d{2,3})\b/);
      if (bpMatch) {
        const sys = Number(bpMatch[1]);
        const dia = Number(bpMatch[2]);
        if (sys >= 95 && sys <= 135 && dia >= 60 && dia <= 85) {
          validatedResponse.contradictionsIdentified = validatedResponse.contradictionsIdentified.filter(
            c => !/\b(?:hypertension|hypotension|high\s+blood\s+pressure|low\s+blood\s+pressure)\b/i.test(c.hazard || ''),
          );
        }
      }
    }

    if (Array.isArray(validatedResponse.differentialDiagnoses)) {
      const supported = validatedResponse.differentialDiagnoses.filter(
        d => Array.isArray(d.supportingEvidence) && d.supportingEvidence.length > 0,
      );
      if (supported.length > 0) {
        validatedResponse.differentialDiagnoses = supported;
      }
      const appendRefuting = (diag: any, note: string, matchRe: RegExp) => {
        if (Array.isArray(diag.refutingEvidence)) {
          if (!diag.refutingEvidence.some((r: string) => matchRe.test(r))) {
            diag.refutingEvidence.push(note);
          }
        } else if (!diag.refutingEvidence) {
          diag.refutingEvidence = [note];
        }
      };

      const noNeckStiffness = /\bneck\s*stiffness\s*:\s*no\b|\bno\s+neck\s*stiffness\b/i.test(lowerNoteForGrounding);
      const noPhotophobia = /\bphotophobia\s*:\s*no\b|\bno\s+photophobia\b/i.test(lowerNoteForGrounding);
      const noHeadache =
        /\b(?:no|without|denies?|denied)\s+(?:any\s+)?headache\b|\bheadache\s*:\s*no\b/i.test(lowerNoteForGrounding);
      if (noHeadache) {
        validatedResponse.differentialDiagnoses = validatedResponse.differentialDiagnoses.filter(
          d => !/\b(?:tension\s+headache|migraine|cluster\s+headache|primary\s+headache|^headache)\b/i.test(d.conditionName || ''),
        );
      }
      const noChestPain =
        /\b(?:no|without|denies?|denied)\s+(?:any\s+)?chest\s*pain\b|\bchest\s*pain\s*:\s*no\b/i.test(lowerNoteForGrounding);
      if (noChestPain && !/\b(?:troponin|st\s+elevation|ecg\s+changes|angina)\b/i.test(lowerNoteForGrounding)) {
        validatedResponse.differentialDiagnoses = validatedResponse.differentialDiagnoses.filter(
          d => !/\b(?:angina|myocardial\s+infarction|acute\s+coronary)\b/i.test(d.conditionName || ''),
        );
      }
      const isRespiratoryDiagRe =
        /\b(?:upper\s+respiratory|urti|common\s+cold|nasopharyngitis|acute\s+rhinitis|bronchitis|pneumonia|sinusitis|pharyngitis|tonsillitis|respiratory\s+tract\s+infection)\b/i;
      const hasTbSymptoms =
        hasRespiratorySymptoms ||
        /\b(?:weight\s+loss|night\s+sweats?|hemoptysis|tb\s+contact|tuberculosis)\b/i.test(positiveNoteForResp);
      const isUngroundedResp = (cond: string): boolean =>
        isRespiratoryDiagRe.test(cond) || (!hasTbSymptoms && /\btuberculosis\b/i.test(cond));

      if (!hasRespiratorySymptoms) {
        const beforeCount = validatedResponse.differentialDiagnoses.length;
        validatedResponse.differentialDiagnoses = validatedResponse.differentialDiagnoses.filter(
          d => !isUngroundedResp(d.conditionName || ''),
        );
        const strippedAnyResp = validatedResponse.differentialDiagnoses.length < beforeCount;

        if (strippedAnyResp || validatedResponse.differentialDiagnoses.length === 0) {
          validatedResponse.evidenceCitations = (validatedResponse.evidenceCitations || []).filter(
            e => !isRespiratoryDiagRe.test(`${e.source} ${e.excerpt}`),
          );
          if (validatedResponse.recommendedPlan?.suggestedInvestigations) {
            validatedResponse.recommendedPlan.suggestedInvestigations =
              validatedResponse.recommendedPlan.suggestedInvestigations.filter(
                inv => !/\b(?:sinusitis|upper\s+respiratory|urti|common\s+cold)\b/i.test(inv),
              );
          }

          if (validatedResponse.differentialDiagnoses.length === 0) {
            try {
              const nonRespPrompt = `${demographicsLine}\nSanitized Encounter Notes: ${maskResult.sanitizedText}`;
              const nonRespSystem = `You are a clinical diagnostician. This patient has NO respiratory, cold, cough, nasal, or sore throat symptoms.
Return ONLY valid JSON:
{
  "differentialDiagnoses": [
    { "conditionName": string, "icdCode": string, "probability": "HIGH"|"MODERATE"|"LOW", "supportingEvidence": string[], "refutingEvidence": string[] }
  ],
  "evidenceCitations": [
    { "source": string, "excerpt": string }
  ],
  "suggestedInvestigations": string[]
}
Rules:
- STRICTLY FORBIDDEN: Upper Respiratory Tract Infection, Common Cold, Sinusitis, Bronchitis, Pharyngitis, Tonsillitis, Pneumonia, or Tuberculosis unless localizing symptoms exist in the note.
- Propose 1 to 2 evidence-grounded NON-respiratory differential diagnoses matching the exact documented symptoms (e.g. acute viral/febrile illness, dengue/enteric fever, migraine, meningitis if red flags exist).`;
              const rawRetry = await this.llmService.generateClinicalReasoning(nonRespPrompt, nonRespSystem, 450);
              const parsedRetry = this.extractJsonFromAiOutput(rawRetry);
              const normalizedRetry = this.normalizeAiReasoningPayload({
                differentialDiagnoses: parsedRetry?.differentialDiagnoses,
                evidenceCitations: parsedRetry?.evidenceCitations,
                recommendedPlan: {
                  suggestedInvestigations: parsedRetry?.suggestedInvestigations,
                },
              });
              const groundedRetry = (normalizedRetry.differentialDiagnoses || []).filter(
                (d: any) =>
                  d.conditionName &&
                  Array.isArray(d.supportingEvidence) &&
                  d.supportingEvidence.length > 0 &&
                  !isUngroundedResp(d.conditionName),
              );
              if (groundedRetry.length > 0) {
                validatedResponse.differentialDiagnoses = groundedRetry.slice(0, 2);
              }
              const retryCitations = (normalizedRetry.evidenceCitations || []).filter(
                (e: any) => e.excerpt && !isRespiratoryDiagRe.test(`${e.source} ${e.excerpt}`),
              );
              if (retryCitations.length > 0) {
                validatedResponse.evidenceCitations = retryCitations.slice(0, 2);
              }
              const retryInv = normalizedRetry.recommendedPlan?.suggestedInvestigations || [];
              if (retryInv.length > 0 && validatedResponse.recommendedPlan) {
                validatedResponse.recommendedPlan.suggestedInvestigations = retryInv.slice(0, 2);
              }
            } catch (err: any) {
              this.logger.warn(`Non-respiratory grounding retry skipped: ${err.message}`);
            }
          }
        }
      }

      for (const diag of validatedResponse.differentialDiagnoses) {
        if (/\bmeningitis\b/i.test(diag.conditionName || '') && (noNeckStiffness || noPhotophobia)) {
          if (noNeckStiffness && noPhotophobia) {
            diag.probability = 'LOW';
          }
          const denied = [noNeckStiffness ? 'neck stiffness' : '', noPhotophobia ? 'photophobia' : '']
            .filter(Boolean)
            .join(' and ');
          appendRefuting(diag, `No ${denied} reported`, /neck\s*stiffness|photophobia/i);
        }
      }
      await Promise.all(
        validatedResponse.differentialDiagnoses.map(async (diag) => {
          if (diag.conditionName) {
            try {
              const candidates = [
                diag.conditionName,
                ...diag.conditionName.split(/[\/,]/).map(s => s.trim()).filter(s => s.length >= 4),
              ];
              let matchedCode: string | null = null;
              for (const cand of candidates) {
                const icdMatch = await this.externalTerminologies.verifyIcd11(cand);
                if (icdMatch?.matched && icdMatch.code && icdMatch.code !== 'UNMAPPED') {
                  matchedCode = icdMatch.code;
                  break;
                }
              }
              if (matchedCode) {
                diag.icdCode = matchedCode;
              } else if (!this.externalTerminologies.isValidIcd11Code?.(diag.icdCode)) {
                diag.icdCode = 'UNMAPPED';
              }
            } catch {
              if (!this.externalTerminologies.isValidIcd11Code?.(diag.icdCode)) {
                diag.icdCode = 'UNMAPPED';
              }
            }
          }
        }),
      );
    }

    // 7. Log AI generated insights into PostgreSQL Evidence Ledger
    for (const contra of validatedResponse.contradictionsIdentified) {
      await this.postgresService.addEvidence({
        id: `EV-AI-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        patientId,
        claim: `[${contra.severity} HAZARD] ${contra.hazard}`,
        sourceDocument: 'AI Orchestrator (In-House Meta Llama 3.2 3B nanba-clinical + LangChain)',
        statusTag: 'ai-derived',
        confidenceScore: 0.96,
        recordedAt: new Date().toISOString(),
        clinicalSignificance: contra.recommendation,
      });
    }

    return {
      validatedResponse,
      phiScrubbedTokensCount: maskResult.maskedFieldsCount,
      ragContextItemsCount: ragGuidelineChunks.length,
      graphNodesAnalyzed: graphData.nodes.length,
      deterministicRadarAlertsCount: radarAlerts.length,
    };
  }

  /**
   * Session-based clinical gap intake loop returning patientSummary, keyFindings,
   * and actionable missingInformation questions until all required details are collected.
   */
  async executeMissingInformationAnalysis(
    patientId?: string,
    additionalClinicalNote?: string,
    sessionId?: string,
    answers?: Record<string, string> | Array<{ field: string; answer: string }>,
    singleAnswer?: string,
  ): Promise<MissingInformationResponse> {
    this.pruneExpiredSessions();

    let session: IntakeSession;
    const cleanNote = additionalClinicalNote?.trim();

    if (sessionId) {
      const existing =
        this.intakeSessions.get(sessionId) ||
        (await this.postgresService.getIntakeSession?.<IntakeSession>(sessionId));
      if (!existing) {
        throw new NotFoundException(`Intake session '${sessionId}' not found or expired.`);
      }
      session = existing;
      session.round += 1;
      session.updatedAt = Date.now();
      this.intakeSessions.set(session.id, session);
    } else {
      if (!patientId && !cleanNote) {
        throw new BadRequestException('Provide clinicalNote, patientId, or an active sessionId.');
      }
      const newId = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      session = {
        id: newId,
        patientId,
        baseNote: cleanNote || '',
        answeredFields: {},
        extraNotes: [],
        lastAskedFields: [],
        lastAskedItems: [],
        round: 1,
        updatedAt: Date.now(),
      };
      this.intakeSessions.set(newId, session);
    }

    const activePatientId = patientId || session.patientId;
    const patient = activePatientId ? await this.postgresService.getPatientById(activePatientId) : null;

    if (!session.baseNote && patient) {
      session.baseNote = `Patient presenting for clinical evaluation. Active chronic conditions: ${patient?.chronicConditions?.join(', ') || 'None'}. Known allergies: ${(patient?.allergies || []).join(', ') || 'None documented'}. Vitals: BP ${patient?.vitals?.bloodPressure || 'N/A'}, HR ${patient?.vitals?.heartRate || 'N/A'} bpm.`;
    }

    const previousPendingItems = session.round > 1 ? session.lastAskedItems || [] : [];
    const latestRoundUpdates = this.mergeSessionAnswers(
      session,
      answers,
      singleAnswer,
      sessionId ? cleanNote : undefined,
    );

    const rawNote = this.composeSessionNote(session);
    const maskResult = this.phiMasker.maskPatientData(rawNote, patient);
    const answeredSet = new Set(Object.keys(session.answeredFields));
    const extraNotesText = session.extraNotes.join(' ');
    const carriedForwardItems =
      session.round >= LangChainOrchestratorService.MAX_LOOP_ROUNDS || previousPendingItems.length === 0
        ? []
        : this.resolveMissingInformation(rawNote, patient, previousPendingItems, answeredSet, extraNotesText, 6);

    const systemInstruction =
      session.round === 1
        ? `You are an acute clinical triage physician screening a patient's initial note.
Return ONLY valid JSON:
{
  "patientSummary": string,
  "keyFindings": string[],
  "missingInformation": [
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string, "question": string },
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string, "question": string },
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string, "question": string }
  ]
}
Instructions:
- patientSummary: 1 concise sentence summarizing only the documented facts.
- keyFindings: 1 to 4 concise positive facts strictly stated in the note (never include missing items or "no mention of...").
- missingInformation: Generate 3 to 4 specific acute triage questions tailored strictly to this patient's symptoms to rule in/out dangerous causes:
  1) Unmeasured objective vital signs needed to evaluate the active complaints (e.g. body temperature, SpO2, heart rate, or blood pressure).
  2) Specific red-flag warning symptoms for these complaints (such as neck stiffness/photophobia for fever with headache, dyspnea/hemoptysis for respiratory, tenderness/rebound/dehydration for abdominal pain or fever).
  3) Pain severity, onset, or associated localizing symptoms that narrow the differential diagnosis.
- Ask observable clinical vitals, symptoms, severity, or red flags directly (e.g. "Does the patient have...", never "Is there any mention of...").`
        : `You are an acute clinical triage physician reviewing a follow-up intake session.
Return ONLY valid JSON:
{
  "patientSummary": string,
  "keyFindings": string[],
  "missingInformation": [
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string, "question": string }
  ]
}
Instructions:
- patientSummary & keyFindings: Summarize only documented positive facts and answers from the note (never include missing items or "no mention of...").
- missingInformation: Review ALL symptoms and LATEST PATIENT ANSWERS THIS ROUND against ALREADY ANSWERED and ALREADY CARRIED FORWARD questions. Generate ONLY NEW additional clinical questions triggered by the patient's latest answers or newly reported symptoms (or additional acute vitals/red flags not already listed in ALREADY CARRIED FORWARD). Never repeat ALREADY ANSWERED or ALREADY CARRIED FORWARD items. Return [] if no additional new questions are needed.`;

    const demographicsLine = patient
      ? `Age: ${patient.age ?? 'Not specified'}, Gender: ${patient.gender ?? 'Not specified'}, Existing Vitals: BP ${patient.vitals?.bloodPressure || 'N/A'}, HR ${patient.vitals?.heartRate || 'N/A'} bpm, SpO2 ${patient.vitals?.oxygenSaturation ?? 'N/A'}%`
      : `Demographics: Extract directly from the encounter note below.`;

    const answeredEntries = Object.values(session.answeredFields);
    const answeredLine =
      answeredEntries.length > 0
        ? `\nALREADY ANSWERED (DO NOT ASK AGAIN): ${answeredEntries
          .map(({ label, value }) => `${this.formatAnswerLabel(label)}=${value}`)
          .join(', ')}`
        : '';
    const latestUpdateLine =
      latestRoundUpdates.length > 0
        ? `\nLATEST PATIENT ANSWERS THIS ROUND: ${latestRoundUpdates.join('; ')}`
        : '';
    const pendingLine =
      carriedForwardItems.length > 0
        ? `\nALREADY CARRIED FORWARD PENDING QUESTIONS (DO NOT REPEAT): ${carriedForwardItems.map(m => m.field).join(', ')}`
        : '';

    const promptPayload = `${demographicsLine}\nSanitized Encounter Notes: ${maskResult.sanitizedText}${answeredLine}${latestUpdateLine}${pendingLine}`;

    const rawAiOutput = await this.llmService.generateClinicalReasoning(promptPayload, systemInstruction, 500);
    const parsedJson = this.extractJsonFromAiOutput(rawAiOutput);

    const normalized = {
      patientSummary: String(parsedJson?.patientSummary || 'Clinical evaluation completed.'),
      keyFindings: this.toStringArray(parsedJson?.keyFindings),
      missingInformation: this.normalizeMissingInformationArray(this.extractMissingArray(parsedJson)),
    };

    const validationResult = MissingInformationResponseSchema.safeParse(normalized);
    if (!validationResult.success) {
      this.logger.error(`MissingInformation Schema Validation Failed: ${JSON.stringify(validationResult.error.format())}`);
      throw new BadGatewayException(`AI Output failed clinical safety validation schema.`);
    }

    const validated = validationResult.data;

    const filterSubQuestionsOfPending = (
      existing: MissingInformationItem[],
      incoming: MissingInformationItem[],
    ): MissingInformationItem[] => {
      const bases = existing
        .map(m => (m.field || '').split(':')[0].trim().toLowerCase())
        .filter(b => b.length >= 4);
      return incoming.filter(item => {
        const f = (item.field || '').split(':')[0].trim().toLowerCase();
        return !bases.some(b => f === b || f.startsWith(`${b} `));
      });
    };

    const filteredPrimaryNew = filterSubQuestionsOfPending(
      carriedForwardItems,
      validated.missingInformation || [],
    );

    const denialHintText = [extraNotesText, ...(validated.keyFindings || [])].filter(Boolean).join('. ');

    let remainingMissing =
      session.round >= LangChainOrchestratorService.MAX_LOOP_ROUNDS
        ? []
        : this.resolveMissingInformation(
          rawNote,
          patient,
          [...carriedForwardItems, ...filteredPrimaryNew],
          answeredSet,
          denialHintText,
          6,
          session.round === 1,
        );

    const hasAdditionalFollowUp =
      session.round > 1 && latestRoundUpdates.length > 0 && filteredPrimaryNew.length === 0;
    if (
      session.round <= 2 &&
      (remainingMissing.length < 2 || !remainingMissing.some(m => m.importance === 'HIGH') || hasAdditionalFollowUp)
    ) {
      try {
        const rejectedFromPass1 = (validated.missingInformation || [])
          .map(m => m.field)
          .filter(f => f && !remainingMissing.some(r => r.field.toLowerCase() === f.toLowerCase()));
        const dynamicFollowUp = await this.generateDynamicTriageQuestions(
          demographicsLine,
          maskResult.sanitizedText,
          `${answeredLine}${latestUpdateLine}`,
          [...remainingMissing.map(m => m.field), ...rejectedFromPass1],
        );
        const filteredSecondary = filterSubQuestionsOfPending(remainingMissing, dynamicFollowUp);
        if (filteredSecondary.length > 0) {
          remainingMissing = this.resolveMissingInformation(
            rawNote,
            patient,
            [...remainingMissing, ...filteredSecondary],
            answeredSet,
            denialHintText,
            6,
            session.round === 1,
          );
        }
      } catch (err: any) {
        this.logger.warn(`Secondary dynamic triage pass skipped: ${err.message}`);
      }
    }

    session.lastAskedItems = remainingMissing;
    session.lastAskedFields = remainingMissing.map(m => m.field.toLowerCase());
    await this.postgresService.saveIntakeSession?.(session);

    return {
      sessionId: session.id,
      round: session.round,
      isComplete: remainingMissing.length === 0,
      patientSummary: this.resolvePatientSummary(maskResult.sanitizedText, patient, validated.patientSummary),
      keyFindings: this.resolveKeyFindings(maskResult.sanitizedText, patient, validated.keyFindings || []),
      missingInformation: remainingMissing,
      compiledClinicalNote: maskResult.sanitizedText,
    };
  }

  private async generateDynamicTriageQuestions(
    demographicsLine: string,
    sanitizedNote: string,
    answeredLine: string,
    alreadyQueuedFields: string[],
  ): Promise<MissingInformationItem[]> {
    const triageSystem = `You are an emergency triage physician. Based strictly on the active symptoms in the note, generate 3 HIGH/MEDIUM-priority acute clinical triage questions NOT yet answered:
1) Unmeasured vital signs (such as body temperature, SpO2, heart rate, or blood pressure).
2) Acute red-flag warning symptoms to rule out dangerous conditions for this specific chief complaint.
3) Symptom severity, character, or associated localizing clinical findings.
Ask strictly about acute clinical vitals and physical symptoms (not demographics or administrative intake).
Return ONLY valid JSON:
{
  "missingInformation": [
    { "field": string, "importance": "HIGH"|"MEDIUM", "reason": string, "question": string },
    { "field": string, "importance": "HIGH"|"MEDIUM", "reason": string, "question": string },
    { "field": string, "importance": "HIGH"|"MEDIUM", "reason": string, "question": string }
  ]
}`;

    const queuedNote =
      alreadyQueuedFields.length > 0 ? `\nALREADY QUEUED: ${alreadyQueuedFields.join(', ')}` : '';
    const triagePrompt = `${demographicsLine}\nEncounter Notes: ${sanitizedNote}${answeredLine}${queuedNote}`;
    const raw = await this.llmService.generateClinicalReasoning(triagePrompt, triageSystem, 450);
    const parsed = this.extractJsonFromAiOutput(raw);
    return this.normalizeMissingInformationArray(this.extractMissingArray(parsed));
  }

  private extractMissingArray(parsed: any): any[] {
    if (Array.isArray(parsed)) return parsed;
    if (!parsed || typeof parsed !== 'object') return [];
    const candidate =
      parsed.missingInformation ??
      parsed.missing_information ??
      parsed.questions ??
      parsed.gaps ??
      parsed.items ??
      [];
    return Array.isArray(candidate) ? candidate : [];
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [id, sess] of this.intakeSessions.entries()) {
      if (now - sess.updatedAt > LangChainOrchestratorService.SESSION_TTL_MS) {
        this.intakeSessions.delete(id);
      }
    }
    if (this.intakeSessions.size > 500) {
      const oldest = Array.from(this.intakeSessions.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [id] of oldest.slice(0, this.intakeSessions.size - 500)) {
        this.intakeSessions.delete(id);
      }
    }
  }

  private mergeSessionAnswers(
    session: IntakeSession,
    answers?: Record<string, string> | Array<{ field: string; answer: string }>,
    singleAnswer?: string,
    followUpNote?: string,
  ): string[] {
    let recordedStructuredAnswer = false;
    const roundUpdates: string[] = [];
    const recordAnswer = (field: string, value: string, isExplicitField = false) => {
      const cleanField = field.trim();
      const cleanVal = value.trim();
      if (!cleanField || !cleanVal) return;
      if (/^(clinicalnote|query|note|answer|answers)$/i.test(cleanField)) {
        const lowerExisting = [session.baseNote, ...session.extraNotes].join(' ').toLowerCase();
        if (!lowerExisting.includes(cleanVal.toLowerCase())) {
          session.extraNotes.push(cleanVal);
          roundUpdates.push(cleanVal);
        }
        return;
      }
      session.answeredFields[cleanField.toLowerCase()] = { label: cleanField, value: cleanVal };
      roundUpdates.push(`${this.formatAnswerLabel(cleanField)}: ${cleanVal}`);
      if (isExplicitField) recordedStructuredAnswer = true;
    };

    if (Array.isArray(answers)) {
      for (const entry of answers) {
        if (entry?.field && entry?.answer != null) {
          recordAnswer(String(entry.field), String(entry.answer), true);
        }
      }
    } else if (answers && typeof answers === 'object') {
      for (const [k, v] of Object.entries(answers)) {
        if (v != null) {
          recordAnswer(k, String(v), true);
        }
      }
    }

    const trimmedSingle = singleAnswer?.trim();
    const trimmedFollowUp = followUpNote?.trim();
    const answerText = trimmedSingle || trimmedFollowUp;

    if (answerText && !recordedStructuredAnswer && session.lastAskedFields.length === 1) {
      recordAnswer(session.lastAskedFields[0], answerText);
    } else {
      const candidates = [trimmedFollowUp, trimmedSingle]
        .filter((s): s is string => Boolean(s))
        .sort((a, b) => b.length - a.length);

      for (const c of candidates) {
        const baseTrimmed = session.baseNote.replace(/[.!?\s]+$/, '').trim().toLowerCase();
        let cleaned = c;
        if (baseTrimmed && cleaned.toLowerCase().startsWith(baseTrimmed)) {
          cleaned = cleaned.slice(baseTrimmed.length).replace(/^[.,;:\s]+/, '').trim();
        }
        if (!cleaned) continue;
        const lowerC = cleaned.toLowerCase();
        const lowerExisting = [session.baseNote, ...session.extraNotes].join(' ').toLowerCase();
        if (!lowerExisting.includes(lowerC)) {
          session.extraNotes = session.extraNotes.filter(n => !lowerC.includes(n.toLowerCase()));
          session.extraNotes.push(cleaned);
          roundUpdates.push(cleaned);
        }
      }
    }
    return roundUpdates;
  }

  private formatAnswerLabel(label: string): string {
    const lower = label.trim().toLowerCase();
    if (lower === 'oxygensaturation' || lower === 'spo2') return 'SpO2';
    if (lower === 'feverduration') return 'Fever duration';
    if (lower === 'jointswelling') return 'Joint swelling';
    if (lower === 'bloodpressure') return 'Blood pressure';
    if (lower === 'neckstiffness') return 'Neck stiffness';
    if (lower === 'associatedsymptoms') return 'Associated symptoms';
    return label.replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  }

  private composeSessionNote(session: IntakeSession): string {
    const answerPairs = Object.values(session.answeredFields).map(
      ({ label, value }) => `${this.formatAnswerLabel(label)}: ${value}`,
    );
    return [session.baseNote, ...answerPairs, ...session.extraNotes]
      .map(s => s?.replace(/\.+$/, '').trim())
      .filter(Boolean)
      .join('. ');
  }

  private resolvePatientSummary(
    sanitizedNote: string,
    patient: any,
    candidateSummary?: string,
  ): string {
    const clean = (candidateSummary || '').trim();
    if (!clean) return sanitizedNote;
    const grounded = this.resolveKeyFindings(sanitizedNote, patient, [clean]);
    if (grounded.length === 1 && grounded[0].toLowerCase() === clean.toLowerCase()) {
      return clean;
    }
    const firstSentence = sanitizedNote.split(/[.\n]/)[0]?.trim() || sanitizedNote;
    return firstSentence;
  }

  private resolveKeyFindings(
    sanitizedNote: string,
    patient: any,
    candidateFindings: string[],
  ): string[] {
    const sourceContext = [
      sanitizedNote,
      patient?.age != null ? String(patient.age) : '',
      patient?.vitals?.bloodPressure || '',
      patient?.vitals?.heartRate != null ? String(patient.vitals.heartRate) : '',
      patient?.vitals?.oxygenSaturation != null ? String(patient.vitals.oxygenSaturation) : '',
      patient?.vitals?.bloodGlucose || '',
    ]
      .join(' ')
      .toLowerCase();

    const sourceNumbers = new Set(sourceContext.match(/\d+(?:\.\d+)?/g) || []);
    const hasHallucinatedNumber = (finding: string): boolean => {
      const nums = finding.match(/\d+(?:\.\d+)?/g) || [];
      return nums.some(n => !sourceNumbers.has(n));
    };

    const nonEmpty = candidateFindings.map(f => f.trim()).filter(Boolean);
    const isMetaGapPhrase = (f: string): boolean =>
      /\b(?:without\s+(?:\w+\s+){0,2}specified|not\s+(?:specified|mentioned|provided|documented|recorded)|no\s+mention\s+(?:of\b)?|unavailable|missing|unknown)\b/i.test(
        f,
      );
    const normalizeRoot = (w: string): string =>
      w
        .toLowerCase()
        .replace(/^voimit\w*|^vommit\w*|^vomit\w*$/, 'vomit')
        .replace(/^cough\w*$/, 'cough')
        .replace(/^headache\w*$/, 'headache')
        .replace(/^fever\w*|^febrile$/, 'fever')
        .replace(/^temp(?:erature)?$/, 'temp')
        .replace(/^afebrile$/, 'afebrile');
    const sourceNormalized = `${sourceContext} ${hasMeasuredTemperatureWords(sourceContext)}`;
    function hasMeasuredTemperatureWords(ctx: string): string {
      return /°\s*[fc]|\b(?:9[4-9]|10[0-9]|3[4-9]|4[0-3])(?:\.\d+)?\s*°?\s*[fc]\b/i.test(ctx)
        ? 'temp temperature fever'
        : '';
    }
    const sourceWords = new Set(
      sourceNormalized
        .split(/[^a-z0-9°]+/)
        .map(normalizeRoot)
        .filter(w => w.length >= 3),
    );
    const stopWords = new Set([
      'no', 'not', 'none', 'without', 'denies', 'denied', 'absent', 'negative', 'positive',
      'yes', 'mild', 'moderate', 'severe', 'patient', 'male', 'female', 'old', 'year', 'years',
      'day', 'days', 'week', 'weeks', 'month', 'months', 'with', 'for', 'from', 'since', 'last',
      'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'is', 'was', 'has', 'have', 'had',
      'recent', 'changes', 'history', 'normal', 'symptoms', 'symptom', 'finding', 'findings',
      'presenting', 'presents', 'available', 'reported', 'elevated', 'currently', 'associated',
    ]);
    const isUngroundedFinding = (finding: string): boolean => {
      const fLower = finding.toLowerCase();
      const tokens = fLower
        .split(/[^a-z0-9]+/)
        .map(normalizeRoot)
        .filter(w => w.length >= 3 && !stopWords.has(w) && !/^\d+$/.test(w));
      if (tokens.length === 0) return false;
      const isNegativeFinding = /\b(?:no|without|denies?|denied|absent|negative)\b/i.test(fLower) || /:\s*no\b/i.test(fLower);
      if (isNegativeFinding) {
        const noteHasNegation = /\b(?:no|without|denies?|denied|absent|negative)\b|:\s*no\b/i.test(sourceContext);
        if (!noteHasNegation) return true;
        const negMatches = Array.from(
          fLower.matchAll(/\b(?:no|without|denies?|denied|absent|negative)\s+([^.;,]+)/gi),
        ).flatMap(m =>
          m[1]
            .split(/[^a-z0-9]+/)
            .map(normalizeRoot)
            .filter(w => w.length >= 3 && !stopWords.has(w) && !/^\d+$/.test(w)),
        );
        const checkTokens = negMatches.length > 0 ? negMatches : tokens;
        return !checkTokens.every(t => sourceWords.has(t));
      }
      return !tokens.some(t => sourceWords.has(t));
    };

    const validFindings = nonEmpty.filter(
      f => !hasHallucinatedNumber(f) && !isMetaGapPhrase(f) && !isUngroundedFinding(f),
    );
    const dedupeFindings = (list: string[]): string[] =>
      list.filter((item, idx) => {
        const lower = item.toLowerCase();
        return !list.some((other, otherIdx) => {
          if (otherIdx === idx) return false;
          const otherLower = other.toLowerCase();
          if (otherLower === lower) return otherIdx < idx;
          return otherLower.length > lower.length && otherLower.includes(lower);
        });
      });

    if (validFindings.length > 0) {
      return dedupeFindings(validFindings);
    }

    const clauses = sanitizedNote
      .split(/(?:[;\n]+|,(?!\s*(?:or|and)\b)|\.(?!\d))/i)
      .map(part => part.trim())
      .filter(part => part.length > 1 && !/^patient presenting for clinical evaluation$/i.test(part));

    const extracted = clauses.map(clause => {
      if (/^(?:9[4-9]|10[0-9]|3[4-9]|4[0-3])(?:\.\d+)?\s*°?\s*[fc]$/i.test(clause)) {
        return `Body temperature: ${clause}`;
      }
      if (/^\d{2,3}\s*\/\s*\d{2,3}(?:\s*mmhg)?$/i.test(clause)) {
        return `Blood pressure: ${clause}`;
      }
      return clause;
    });

    if (patient?.vitals?.bloodPressure && !extracted.some(e => /blood pressure|\bbp\b/i.test(e))) {
      extracted.push(`Blood pressure: ${patient.vitals.bloodPressure}`);
    }
    if (patient?.vitals?.oxygenSaturation && !extracted.some(e => /spo2|oxygen/i.test(e))) {
      extracted.push(`Oxygen saturation: ${patient.vitals.oxygenSaturation}%`);
    }

    return Array.from(new Set(extracted)).slice(0, 5);
  }

  private extractJsonFromAiOutput(rawAiOutput: string): any {
    try {
      const stripped = rawAiOutput.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
      const firstBrace = stripped.indexOf('{');
      const lastBrace = stripped.lastIndexOf('}');
      const jsonCandidate =
        firstBrace !== -1 && lastBrace > firstBrace ? stripped.slice(firstBrace, lastBrace + 1) : stripped;
      return JSON.parse(jsonCandidate);
    } catch (parseError: any) {
      this.logger.error(`JSON parse failed from AI output: ${parseError.message}. Raw: ${rawAiOutput.slice(0, 300)}`);
      throw new BadGatewayException(`AI generated non-JSON content: ${parseError.message}`);
    }
  }

  private formatStringItem(v: any): string {
    if (v == null) return '';
    if (typeof v === 'object') {
      return Object.values(v).map(x => String(x ?? '').trim()).filter(Boolean).join(' - ');
    }
    return String(v).trim();
  }

  private toStringArray(val: any): string[] {
    if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
    if (!Array.isArray(val)) return [];
    return val.map(v => this.formatStringItem(v)).filter(Boolean);
  }

  private normalizeMissingInformationArray(rawMissing: any): MissingInformationItem[] {
    if (!Array.isArray(rawMissing)) return [];
    const normalizeImportance = (val: any): 'HIGH' | 'MEDIUM' | 'LOW' => {
      const upper = String(val || 'MEDIUM').toUpperCase();
      if (upper === 'CRITICAL' || upper === 'HIGH') return 'HIGH';
      if (upper === 'LOW') return 'LOW';
      return 'MEDIUM';
    };

    return rawMissing
      .map((m: any) =>
        typeof m === 'string'
          ? {
            field: m.trim(),
            importance: 'MEDIUM' as const,
            reason: 'Clinical parameter needed for accurate assessment',
            question: `Please provide details about ${this.formatAnswerLabel(m.trim()).toLowerCase()}.`,
          }
          : {
            field: String(m?.field || m?.name || m?.parameter || '').trim(),
            importance: normalizeImportance(m?.importance || m?.priority),
            reason: String(
              m?.reason || m?.rationale || m?.description || 'Clinical parameter needed for complete assessment',
            ).trim(),
            question: m?.question
              ? String(m.question).trim()
              : `Please provide details about ${this.formatAnswerLabel(
                String(m?.field || m?.name || m?.parameter || '').trim(),
              ).toLowerCase()}.`,
          },
      )
      .filter(m => m.field.length > 0);
  }

  private resolveMissingInformation(
    rawNote: string,
    patient: any,
    candidateItems: MissingInformationItem[],
    excludeFields?: Set<string>,
    followUpExtraText?: string,
    maxItems = 4,
    isInitialRound = false,
  ): MissingInformationItem[] {
    const lowerNote = rawNote.toLowerCase();
    const isExplicitlyAbsent = (vitalPattern: string): boolean => {
      const before = new RegExp(
        `\\b(?:no|without|missing|unavailable|not\\s+available|not\\s+recorded|not\\s+measured|not\\s+checked|unknown|pending)\\s+(?:recent\\s+)?(?:${vitalPattern})\\b`,
        'i',
      );
      const after = new RegExp(
        `\\b(?:${vitalPattern})\\b[^.;\\n]{0,25}\\b(?:unavailable|not\\s+available|not\\s+recorded|not\\s+measured|missing|unknown|n\\/a)\\b`,
        'i',
      );
      return before.test(lowerNote) || after.test(lowerNote);
    };

    const hasMeasuredTemperature =
      (!isExplicitlyAbsent('temp(?:erature)?') &&
        /\b(?:afebrile|normothermic|normal\s+(?:body\s+)?temp(?:erature)?)\b/i.test(lowerNote)) ||
      /(?:^|[\s,(])\d+(?:\.\d+)?\s*°\s*[fc]\b/i.test(lowerNote) ||
      /\b(?:9[4-9]|10[0-9])(?:\.\d+)?\s*°?\s*f\b/i.test(lowerNote) ||
      /\b(?:3[4-9]|4[0-3])(?:\.\d+)?\s*°?\s*c\b/i.test(lowerNote);
    const hasSpO2 =
      Boolean(patient?.vitals?.oxygenSaturation) ||
      (!isExplicitlyAbsent('spo2|sp02|o2\\s*sat|oxygen(?:\\s*saturation)?|pulse\\s*ox(?:imetry)?') &&
        /\b(spo2|sp02|o2\s*sat|oxygen(?:\s*saturation)?|pulse\s*ox(?:imetry)?)\b/i.test(lowerNote));
    const hasHemoptysis = /\b(blood|hemoptysis)\b/i.test(lowerNote);
    const hasBloodPressure =
      Boolean(patient?.vitals?.bloodPressure) ||
      (!isExplicitlyAbsent('bp|blood\\s*pressure') &&
        /\b(bp|blood\s*pressure|\d{2,3}\s*\/\s*\d{2,3})\b/i.test(lowerNote));
    const hasAge =
      Boolean(patient?.age) ||
      /\b\d{1,3}\s*(?:-|\s)?(?:year|yr|month|mo|week|wk|day)s?(?:\s*-\s*old|\s+old)?\b|\b\d{1,3}\s*[mf]\b/i.test(lowerNote);
    const hasGender =
      Boolean(patient?.gender) ||
      /\b(male|female|man|woman|boy|girl)\b/i.test(lowerNote);
    const hasDuration =
      /\b(?:\d+|one|two|three|four|five|six|seven|several|few)\s+(?:day|days|week|weeks|month|months|hour|hours)\b/i.test(lowerNote) ||
      /\bsince\s+(?:this\s+)?(?:morning|afternoon|evening|yesterday|last\s+night|tonight|today|\d{4})\b/i.test(lowerNote);
    const hasJointSwellingMention = /\b(?:joint\s*swelling|jointswelling|swelling|swollen|redness|erythema|warmth)\b/i.test(
      lowerNote,
    );
    const hasHeartRate =
      Boolean(patient?.vitals?.heartRate) ||
      (!isExplicitlyAbsent('hr|heart\\s*rate|pulse') &&
        /\b(?:hr|heart\s*rate|pulse)\s*(?::|is|of|=)?\s*\d{2,3}\b|\b\d{2,3}\s*bpm\b/i.test(lowerNote));
    const hasRespiratoryRate =
      !isExplicitlyAbsent('rr|respiratory\\s*rate') &&
      /\b(?:rr|respiratory\s*rate|breathing\s*rate)\s*(?::|is|of|=)?\s*\d{1,2}\b|\b\d{1,2}\s*(?:breaths?\s*\/\s*min|bpm)\b/i.test(
        lowerNote,
      );

    const bpClinicallyIndicated =
      (patient?.chronicConditions?.length ?? 0) > 0 ||
      /\b(?:hypertens\w*|hypotens\w*|dizz\w*|vertigo|syncope|faint\w*|chest\s*pain|angina|palpitat\w*|shortness\s+of\s+breath|dyspnea|orthopnea|edema|cardiac|heart|stroke|diabet\w*|kidney|renal|sepsis|shock)\b/i.test(lowerNote);

    const isPurePlaceholderReason = (reason: string): boolean =>
      /^(?:not\s+(?:explicitly\s+|clearly\s+|specifically\s+|fully\s+|completely\s+)?(?:mentioned|stated|provided|documented|specified|available|described)(?:\s+in\s+(?:the\s+)?(?:(?:clinical|encounter|previous|latest)\s+)*(?:notes?|patient\s+answers?|answers?))?|no\s+mention(?:\s+of(?:\s+in\s+(?:the\s+)?(?:previous\s+)?notes?)?)?|missing|n\/a|unknown)\.?$/i.test(
        reason.trim(),
      );

    const isLazyReason = (reason: string): boolean =>
      /^(?:[a-z\s/]{1,30}\s+)?(?:not\s+(?:explicitly\s+|clearly\s+|specifically\s+|fully\s+|completely\s+|yet\s+)?(?:mentioned|stated|provided|documented|specified|available|covered|described)(?:\s+in\s+(?:the\s+)?(?:(?:clinical|encounter|previous|latest)\s+)*(?:notes?|patient\s+answers?|answers?))?|no\s+mention(?:\s+of\b.*)?|not\s+enough\s+information.*|missing|n\/a|unknown)\.?$/i.test(
        reason.trim(),
      ) || /\bwas\s+mentioned\s+in\s+(?:the\s+)?(?:clinical\s+|encounter\s+)?notes?\b/i.test(reason.trim());

    const isRoutineLowValueField = (fieldBase: string): boolean =>
      /\b(?:medications?|allerg(?:y|ies)|family\s*history|previous\s*illness(?:es)?|(?:past\s*)?medical\s*history|lab\s*results?|travel(?:\s+(?:history|or\s+exposure))?|social\s*history)\b/i.test(
        fieldBase,
      );

    const stripFieldPrefix = (val: string): string =>
      (val || '')
        .trim()
        .replace(
          /^(?:vital\s*signs?|symptoms?|red\s*flags?|clinical\s*findings?|parameters?|physical\s*exam(?:ination)?)\s*:\s*/i,
          '',
        )
        .trim();

    const normalizeSymptomStems = (text: string): string =>
      (text || '')
        .toLowerCase()
        .replace(/\b(?:voimit\w*|vommit\w*|vomiting|vomited|vomit|emesis)\b/g, 'vomit')
        .replace(/\bcough(?:ing|ed|s)?\b/g, 'cough')
        .replace(/\bhead\s*aches?\b/g, 'headache')
        .replace(/\bcolds?\b/g, 'cold')
        .replace(/\bdiarrh(?:ea|oea)\b/g, 'diarrhea')
        .replace(/\bnause(?:a|ous)\b/g, 'nausea')
        .replace(/\bfevers?\b/g, 'fever');

    const denialCorpus = normalizeSymptomStems(`${lowerNote}. ${followUpExtraText || ''}`);

    const isTermExplicitlyDeniedInNote = (term: string): boolean => {
      const cleanT = normalizeSymptomStems(term).trim();
      if (cleanT.length < 3) return false;
      const esc = cleanT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return (
        new RegExp(
          `\\b(?:no|without|denies?|denied|absent|negative\\s+for|no\\s+history\\s+of)\\s+(?:any\\s+)?(?:or\\s+)?${esc}\\b`,
          'i',
        ).test(denialCorpus) ||
        new RegExp(
          `\\b(?:no|without|denies?|denied)\\s+[a-z\\s,]{1,25}\\b(?:and|or)\\s+(?:no\\s+)?${esc}\\b`,
          'i',
        ).test(denialCorpus) ||
        new RegExp(`\\b${esc}\\s*:\\s*(?:no|none|absent|negative)\\b`, 'i').test(denialCorpus)
      );
    };

    const deniedRootsInCorpus = Array.from(
      new Set([
        ...Array.from(
          denialCorpus.matchAll(/\b(?:no|without|denies?|denied)\s+(?:any\s+)?([a-z]{4,20})(?:\s+(?:and|or)\s+(?:no\s+)?([a-z]{4,20}))?\b/g),
        ).flatMap(m => [m[1], m[2]].filter(Boolean).map(normalizeSymptomStems)),
        ...Array.from(
          denialCorpus.matchAll(/\b([a-z]{4,20})\s*:\s*(?:no|none|absent|negative)\b/g),
        ).map(m => normalizeSymptomStems(m[1])),
      ]),
    ).filter(w => !/^(?:history|symptoms?|signs?|other|known|chronic)$/.test(w));

    const canonicalKey = (field: string): string => {
      const f = stripFieldPrefix(field)
        .split(':')[0]
        .trim()
        .toLowerCase()
        .replace(/\s+(?:findings?|results?|details?|status|value|level|reading)$/g, '')
        .trim();
      if (/^(spo2|sp02|oxygensaturation|oxygen_saturation|o2\s*sat|oxygen\s*saturation)$/.test(f)) return 'oxygensaturation';
      if (/^(feverduration|fever_duration|duration)$/.test(f)) return 'feverduration';
      if (/^(temperature|body\s*temperature|temp)$/.test(f)) return 'temperature';
      if (/^(bp|bloodpressure|blood\s*pressure)$/.test(f)) return 'bloodpressure';
      if (/^(hr|heartrate|heart\s*rate|pulse|pulse\s*rate)$/.test(f)) return 'heartrate';
      if (/^(rr|respiratoryrate|respiratory\s*rate|breathing\s*rate)$/.test(f)) return 'respiratoryrate';
      if (/^(sob|dyspnea|shortness\s*of\s*breath|difficulty\s*breathing|breathlessness)$/.test(f)) return 'dyspnea';
      if (/^(neckstiffness|neck\s*stiffness|stiff\s*neck)$/.test(f)) return 'neckstiffness';
      if (/^(photophobia|light\s*sensitivity|sensitivity\s*to\s*light)$/.test(f)) return 'photophobia';
      if (/^(associatedsymptoms|associated\s*symptoms|other\s*symptoms)$/.test(f)) return 'associatedsymptoms';
      if (/^(medical\s*history|past\s*medical\s*history|pmh)$/.test(f)) return 'medicalhistory';
      const normalizedBag = f
        .replace(/\b(?:of|the|in|on|patient'?s|any)\b/g, ' ')
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
        .sort()
        .join('|');
      return normalizedBag || f;
    };

    const hasTemperatureMention =
      hasMeasuredTemperature ||
      (!isExplicitlyAbsent('temp(?:erature)?') &&
        /\b(temp|temperature|fever|febrile|pyrexia)\b/i.test(lowerNote));

    const shouldExcludeItem = (item: MissingInformationItem): boolean => {
      const f = stripFieldPrefix(item.field || '').toLowerCase();
      const fieldBase = f.split(':')[0].trim();
      const canon = canonicalKey(fieldBase);
      if (excludeFields) {
        if (excludeFields.has(f) || excludeFields.has(fieldBase) || excludeFields.has(canon)) return true;
        for (const ans of excludeFields) {
          const cleanAns = stripFieldPrefix(ans).toLowerCase();
          if (
            cleanAns &&
            (f.startsWith(`${cleanAns}:`) ||
              f.startsWith(`${cleanAns} `) ||
              f.includes(cleanAns) ||
              canonicalKey(cleanAns) === canon)
          ) {
            return true;
          }
        }
      }
      if (fieldBase.length >= 4 && lowerNote.includes(`${fieldBase}:`)) return true;
      const documentedKeys = Array.from(lowerNote.matchAll(/(?:^|[.\n;])\s*([a-z][a-z\s]{2,30})\s*:/g)).map(m =>
        m[1].trim(),
      );
      if (documentedKeys.some(k => fieldBase === k || fieldBase.startsWith(`${k} `))) return true;
      const fieldParts = fieldBase
        .split(/[\/,]|\b(?:or|and)\b/i)
        .map(p => p.trim())
        .filter(p => p.length >= 3);
      if (fieldParts.some(part => isTermExplicitlyDeniedInNote(part))) return true;
      if (fieldBase.includes(' ') || fieldBase.includes('/')) {
        if (lowerNote.includes(fieldBase)) return true;
      }
      const isBinaryPresenceQuestion =
        /^(?:is|does|has|are|have)\s+(?:the\s+patient\s+)?(?:experiencing|having|have|developed|any)\b/i.test(
          (item.question || '').trim(),
        );
      if (
        isBinaryPresenceQuestion &&
        fieldParts.some(part => part.length >= 4 && new RegExp(`\\b${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lowerNote))
      ) {
        return true;
      }
      if (
        /\b(?:associated|other|additional|general|systemic|gi|gastrointestinal|respiratory|neurological)\s*symptoms?\b/i.test(
          fieldBase,
        ) &&
        deniedRootsInCorpus.length > 0
      ) {
        const normalizedQuestion = normalizeSymptomStems(item.question || '');
        if (
          deniedRootsInCorpus.some(root =>
            new RegExp(`\\b${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(normalizedQuestion),
          )
        ) {
          return true;
        }
      }
      if (followUpExtraText && fieldBase.length >= 3) {
        const escField = fieldBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const answeredInFollowUp =
          new RegExp(
            `\\b(?:no|without|denies?|denied|absent|negative|yes|present|mild|moderate|severe)\\s+(?:any\\s+)?${escField}\\b`,
            'i',
          ).test(followUpExtraText) || new RegExp(`\\b${escField}\\s*(?::|is|was|=|-)\\s*\\w+`, 'i').test(followUpExtraText);
        if (answeredInFollowUp) return true;
      }
      if (/^vital\s*signs?(?:\s+for\b.*)?$/i.test(f)) {
        return true;
      }
      if (
        /\b(?:cause|etiology|diagnosis)\b/i.test(fieldBase) ||
        /\bwhat\s+is\s+the\s+(?:cause|etiology|diagnosis)\b/i.test(item.question || '')
      ) {
        return true;
      }
      if (/\b(?:height|weight|bmi)\b/.test(fieldBase) && !/\b(?:weight\s*(?:loss|gain)|bmi|obesity)\b/.test(lowerNote)) {
        return true;
      }
      if (/\ballerg(?:y|ies)\b/.test(fieldBase) && !/\b(?:allerg|rash|hives|anaphylaxis|reaction)\b/.test(lowerNote)) {
        return true;
      }
      if (/\bage\b/.test(fieldBase) && hasAge) return true;
      if (/\b(gender|sex)\b/.test(fieldBase) && hasGender) return true;
      if (/duration|\bonset\b/.test(fieldBase)) return hasDuration;
      if (/temp|temperature/.test(fieldBase) && hasMeasuredTemperature) return true;
      if (/spo2|oxygen/.test(fieldBase) && hasSpO2) return true;
      if (canon === 'heartrate' && hasHeartRate) return true;
      if (canon === 'respiratoryrate' && hasRespiratoryRate) return true;
      if (/hemoptysis/.test(fieldBase) && hasHemoptysis) return true;
      if (/swelling/.test(fieldBase) && hasJointSwellingMention) return true;
      if (/(bp|blood.?pressure|hemodynamic)/.test(fieldBase) && (hasBloodPressure || !bpClinicallyIndicated)) return true;
      if (
        (isInitialRound && isRoutineLowValueField(fieldBase)) ||
        (isRoutineLowValueField(fieldBase) && item.importance === 'LOW') ||
        (isLazyReason(item.reason || '') && (item.importance === 'LOW' || isRoutineLowValueField(fieldBase)))
      ) {
        return true;
      }
      if (/\(e\.g\./i.test(item.field || '')) return true;
      return false;
    };

    const hasFalsePositiveDeniedReason = (reason: string): boolean => {
      const deniedTerms = Array.from(
        lowerNote.matchAll(/\b(?:no|without|denies?|denied)\s+(?:any\s+)?([a-z]{4,20}(?:\s+[a-z]{3,15})?)\b/g),
      ).map(m => m[1].trim());
      if (deniedTerms.length === 0) return false;
      const rLower = reason.toLowerCase();
      return deniedTerms.some(term => {
        if (/^(?:fever|pain|symptom|symptoms|sign|signs|history|other|known|chronic)$/.test(term)) return false;
        const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return (
          new RegExp(`\\bwith\\s+${esc}\\b`, 'i').test(rLower) ||
          new RegExp(`\\b(?:presenting|presents|has|having|reported)\\s+(?:with\\s+)?${esc}\\b`, 'i').test(rLower)
        );
      });
    };

    const seen = new Set<string>();
    const seenParts = new Set<string>();
    const seenQuestions = new Set<string>();
    return candidateItems
      .filter(item => {
        const cleanField = stripFieldPrefix(item.field) || item.field;
        const normalizedForCheck = { ...item, field: cleanField };
        const key = canonicalKey(cleanField);
        const qKey = (item.question || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const parts = cleanField
          .split(':')[0]
          .toLowerCase()
          .split(/[\/,]|\b(?:or|and)\b/i)
          .map(p => canonicalKey(p.trim()))
          .filter(p => p.length >= 4);
        const overlapsExisting = parts.some(p => seenParts.has(p));
        if (
          !key ||
          seen.has(key) ||
          overlapsExisting ||
          (qKey && seenQuestions.has(qKey)) ||
          shouldExcludeItem(normalizedForCheck)
        ) {
          return false;
        }
        seen.add(key);
        for (const p of parts) seenParts.add(p);
        if (qKey) seenQuestions.add(qKey);
        return true;
      })
      .map(item => {
        const cleanField = stripFieldPrefix(item.field) || item.field;
        const rawReason = item.reason || '';
        const cleanReason =
          isPurePlaceholderReason(rawReason) || hasFalsePositiveDeniedReason(rawReason)
            ? `Needed to safely evaluate ${this.formatAnswerLabel(cleanField).toLowerCase()} for this presentation`
            : rawReason;
        return {
          ...item,
          field: cleanField,
          reason: cleanReason,
          question:
            item.question ||
            `Please provide details about ${this.formatAnswerLabel(cleanField).toLowerCase()}.`,
        };
      })
      .slice(0, maxItems);
  }

  /**
   * Normalizes minor 3B LLM formatting variations (case/synonyms/nulls/missing optional arrays)
   * before running strict Zod clinical schema validation.
   */
  private normalizeAiReasoningPayload(raw: any): any {
    const obj = raw && typeof raw === 'object' ? raw : {};

    const normalizeProb = (val: any): 'HIGH' | 'MODERATE' | 'LOW' => {
      const upper = String(val || 'MODERATE').toUpperCase();
      if (upper === 'HIGH') return 'HIGH';
      if (upper === 'LOW') return 'LOW';
      return 'MODERATE';
    };

    const normalizeSeverity = (val: any): 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' => {
      const upper = String(val || 'MEDIUM').toUpperCase();
      if (upper === 'CRITICAL') return 'CRITICAL';
      if (upper === 'HIGH') return 'HIGH';
      if (upper === 'LOW') return 'LOW';
      return 'MEDIUM';
    };

    const normalizeRisk = (val: any): 'CRITICAL' | 'HIGH' | 'MODERATE' | 'LOW' => {
      const upper = String(val || 'MODERATE').toUpperCase();
      if (upper === 'CRITICAL') return 'CRITICAL';
      if (upper === 'HIGH') return 'HIGH';
      if (upper === 'LOW') return 'LOW';
      return 'MODERATE';
    };

    return {
      patientSummary: String(obj.patientSummary || 'Clinical evaluation completed.'),
      keyFindings: this.toStringArray(obj.keyFindings),
      differentialDiagnoses: Array.isArray(obj.differentialDiagnoses)
        ? obj.differentialDiagnoses.map((d: any) => ({
          conditionName: String(d?.conditionName || 'Unspecified condition'),
          icdCode: String(d?.icdCode || 'N/A'),
          probability: normalizeProb(d?.probability),
          supportingEvidence: this.toStringArray(d?.supportingEvidence),
          refutingEvidence: d?.refutingEvidence == null
            ? []
            : Array.isArray(d.refutingEvidence)
              ? this.toStringArray(d.refutingEvidence)
              : String(d.refutingEvidence),
        }))
        : [],
      contradictionsIdentified: Array.isArray(obj.contradictionsIdentified)
        ? obj.contradictionsIdentified.map((c: any) => ({
          severity: normalizeSeverity(c?.severity),
          hazard: String(c?.hazard || 'Clinical safety alert'),
          entitiesInvolved: this.toStringArray(c?.entitiesInvolved),
          recommendation: String(c?.recommendation || 'Review clinically'),
        }))
        : [],
      evidenceCitations: Array.isArray(obj.evidenceCitations)
        ? obj.evidenceCitations.map((e: any) =>
          typeof e === 'string'
            ? { source: 'Clinical Guideline', excerpt: e }
            : {
              source: String(e?.source || 'Clinical Guideline'),
              excerpt: String(e?.excerpt || ''),
            },
        )
        : [],
      recommendedPlan: {
        immediateActions: this.toStringArray(obj.recommendedPlan?.immediateActions),
        suggestedInvestigations: this.toStringArray(obj.recommendedPlan?.suggestedInvestigations),
        alternativeTherapies: this.toStringArray(obj.recommendedPlan?.alternativeTherapies),
      },
      safetyRiskLevel: normalizeRisk(obj.safetyRiskLevel),
      missingInformation: this.normalizeMissingInformationArray(obj.missingInformation),
      validationTimestamp: obj.validationTimestamp
        ? String(obj.validationTimestamp)
        : new Date().toISOString(),
    };
  }
}
