import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { PhiMaskerService } from './phi-masker.service';
import { LlmService } from '../llm/llm.service';
import { QdrantService } from '../database/qdrant.service';
import { Neo4jService } from '../database/neo4j.service';
import { PostgresService } from '../database/postgres.service';
import { RadarService } from '../graph/radar.service';
import { ExternalTerminologiesService } from '../normalization/external-terminologies.service';
import { ClinicalReasoningResponseSchema, ClinicalReasoningResponse } from './schemas/clinical-reasoning.schema';

@Injectable()
export class LangChainOrchestratorService {
  private readonly logger = new Logger(LangChainOrchestratorService.name);

  constructor(
    private phiMasker: PhiMaskerService,
    private llmService: LlmService,
    private qdrantService: QdrantService,
    private neo4jService: Neo4jService,
    private postgresService: PostgresService,
    private radarService: RadarService,
    private externalTerminologies: ExternalTerminologiesService,
  ) {}

  // Full Clinical Reasoning Pipeline: Context Fetch -> Graph Radar -> PHI Mask -> RAG -> Gemini -> Zod Validation
  async executeClinicalReasoning(patientId?: string, additionalClinicalNote?: string): Promise<{
    validatedResponse: ClinicalReasoningResponse;
    phiScrubbedTokensCount: number;
    ragContextItemsCount: number;
    graphNodesAnalyzed: number;
    deterministicRadarAlertsCount: number;
  }> {
    this.logger.log(`Starting AI Orchestration pipeline for ${patientId ? `patient: ${patientId}` : 'general clinical note'}`);

    // 1. Fetch patient profile & graph (only when patientId is provided)
    const patient = patientId ? await this.postgresService.getPatientById(patientId) : null;
    const graphData = patientId ? await this.neo4jService.getPatientGraph(patientId) : { nodes: [], relationships: [] };
    const radarAlerts = patientId ? await this.radarService.evaluatePatientRadar(patientId) : [];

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
    const rawNote = additionalClinicalNote || 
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
STRICT GROUNDING: Before generating any conditionName under differentialDiagnoses, perform a comprehensive, complaint-specific clinical gap analysis and populate missingInformation with the key missing history, exam, or vital parameters for that complaint. Base differentialDiagnoses and supportingEvidence ONLY on symptoms, vitals, and labs explicitly present in the case. Every differentialDiagnosis MUST have at least 1 supportingEvidence from the note—do NOT pad with unsupported diagnoses (e.g. Tuberculosis without cough/weight loss, or Diabetes/Angina without relevant findings). NEVER invent unmentioned lab values. If age/gender is stated in the encounter note, do NOT flag unknown age/gender as a contradiction.
Do NOT include any markdown backticks or commentary outside the JSON.`;

    const demographicsLine = patient
      ? `Patient Token: ${maskResult.tokensMap['[EN_NANBA_ID_REDACTED]'] ? '[EN_NANBA_ID_REDACTED]' : patientId}\nAge: ${patient.age ?? 'Not specified'}, Gender: ${patient.gender ?? 'Not specified'}`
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
    let parsedJson: any;
    try {
      const stripped = rawAiOutput.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
      const firstBrace = stripped.indexOf('{');
      const lastBrace = stripped.lastIndexOf('}');
      const jsonCandidate = firstBrace !== -1 && lastBrace > firstBrace
        ? stripped.slice(firstBrace, lastBrace + 1)
        : stripped;
      parsedJson = JSON.parse(jsonCandidate);
    } catch (parseError: any) {
      this.logger.error(`JSON parse failed from AI output: ${parseError.message}. Raw: ${rawAiOutput.slice(0, 300)}`);
      throw new BadGatewayException(`AI generated non-JSON content: ${parseError.message}`);
    }

    const normalizedJson = this.normalizeAiReasoningPayload(parsedJson);
    const validationResult = ClinicalReasoningResponseSchema.safeParse(normalizedJson);

    if (!validationResult.success) {
      this.logger.error(`Zod Schema Validation Failed: ${JSON.stringify(validationResult.error.format())}`);
      throw new BadGatewayException(`AI Output failed clinical safety validation schema.`);
    }

    const validatedResponse = validationResult.data;

    // 6a. Ensure missingInformation is populated with complaint-specific symptoms, associated symptoms & warning signs
    if (!validatedResponse.missingInformation || validatedResponse.missingInformation.length === 0) {
      const lowerNote = rawNote.toLowerCase();
      const missing: Array<{ field: string; importance: 'HIGH' | 'MEDIUM' | 'LOW'; reason: string }> = [];

      if (/\b(fever|febrile|pyrexia|chills|joint|arthralgia|body\s*pain)\b/i.test(lowerNote)) {
        if (!/\b(temp|temperature|°f|°c|\d{2,3}(\.\d)?\s*(f|c))\b/i.test(lowerNote)) {
          missing.push({ field: 'temperature', importance: 'HIGH', reason: 'Objective fever measurement is unavailable' });
        }
        if (!/\b(swelling|swollen|redness|erythema|warmth)\b/i.test(lowerNote)) {
          missing.push({ field: 'jointSwelling', importance: 'MEDIUM', reason: 'Needed to characterize inflammatory joint involvement' });
        }
        if (!/\b(rash|petechiae|spots|skin)\b/i.test(lowerNote)) {
          missing.push({ field: 'rash', importance: 'HIGH', reason: 'Skin rash or petechiae assessment is needed for infectious/rheumatic evaluation' });
        }
        if (!/\b(vomit|vomiting|nausea|hydration|oral intake)\b/i.test(lowerNote)) {
          missing.push({ field: 'vomiting', importance: 'HIGH', reason: 'Important for hydration and warning sign assessment' });
        }
      } else if (/\b(cough|breath|dyspnea|wheez|sputum|chest)\b/i.test(lowerNote)) {
        if (!/\b(spo2|oxygen|saturation)\b/i.test(lowerNote)) {
          missing.push({ field: 'oxygenSaturation', importance: 'HIGH', reason: 'SpO2 is needed to assess respiratory compromise' });
        }
        if (!/\b(blood|hemoptysis)\b/i.test(lowerNote)) {
          missing.push({ field: 'hemoptysis', importance: 'HIGH', reason: 'Red-flag symptom needed to rule out severe pulmonary pathology' });
        }
        if (!/\b(temp|temperature|fever)\b/i.test(lowerNote)) {
          missing.push({ field: 'temperature', importance: 'MEDIUM', reason: 'Needed to evaluate infectious etiology' });
        }
      } else if (/\b(urin|dysuria|epigastric|abdom|stomach|nausea|bloat)\b/i.test(lowerNote)) {
        if (!/\b(vomit|hematemesis|blood in stool|melena)\b/i.test(lowerNote)) {
          missing.push({ field: 'vomitingOrBleeding', importance: 'HIGH', reason: 'Warning signs needed to assess GI/urinary severity' });
        }
        if (!/\b(fever|chills|flank)\b/i.test(lowerNote)) {
          missing.push({ field: 'feverAndFlankPain', importance: 'HIGH', reason: 'Needed to rule out systemic or upper tract involvement' });
        }
      }

      if (!patient?.vitals?.bloodPressure && !/\b(bp|blood pressure|\d{2,3}\/\d{2,3})\b/i.test(lowerNote)) {
        missing.push({
          field: 'bloodPressure',
          importance: 'HIGH',
          reason: 'Blood pressure measurement is unavailable for hemodynamic assessment',
        });
      }

      validatedResponse.missingInformation = missing.slice(0, 4);
    }

    // 6b. Remove unsupported differentialDiagnoses (empty supportingEvidence) and ground icdCode against ICD-11
    if (Array.isArray(validatedResponse.differentialDiagnoses)) {
      const supported = validatedResponse.differentialDiagnoses.filter(
        d => Array.isArray(d.supportingEvidence) && d.supportingEvidence.length > 0,
      );
      if (supported.length > 0) {
        validatedResponse.differentialDiagnoses = supported;
      }
      await Promise.all(
        validatedResponse.differentialDiagnoses.map(async (diag) => {
          if (diag.conditionName) {
            try {
              const icdMatch = await this.externalTerminologies.verifyIcd11(diag.conditionName);
              if (icdMatch?.matched && icdMatch.code) {
                diag.icdCode = icdMatch.code;
              }
            } catch {
              // Keep original code if lookup fails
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
   * Normalizes minor 3B LLM formatting variations (case/synonyms/nulls/missing optional arrays)
   * before running strict Zod clinical schema validation.
   */
  private normalizeAiReasoningPayload(raw: any): any {
    const obj = raw && typeof raw === 'object' ? raw : {};
    const formatItem = (v: any): string => {
      if (v == null) return '';
      if (typeof v === 'object') {
        return Object.values(v).map(x => String(x ?? '').trim()).filter(Boolean).join(' - ');
      }
      return String(v).trim();
    };
    const toStringArray = (val: any): string[] => {
      if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
      if (!Array.isArray(val)) return [];
      return val.map(formatItem).filter(Boolean);
    };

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
      keyFindings: toStringArray(obj.keyFindings),
      differentialDiagnoses: Array.isArray(obj.differentialDiagnoses)
        ? obj.differentialDiagnoses.map((d: any) => ({
            conditionName: String(d?.conditionName || 'Unspecified condition'),
            icdCode: String(d?.icdCode || 'N/A'),
            probability: normalizeProb(d?.probability),
            supportingEvidence: toStringArray(d?.supportingEvidence),
            refutingEvidence: d?.refutingEvidence == null
              ? []
              : Array.isArray(d.refutingEvidence)
                ? toStringArray(d.refutingEvidence)
                : String(d.refutingEvidence),
          }))
        : [],
      contradictionsIdentified: Array.isArray(obj.contradictionsIdentified)
        ? obj.contradictionsIdentified.map((c: any) => ({
            severity: normalizeSeverity(c?.severity),
            hazard: String(c?.hazard || 'Clinical safety alert'),
            entitiesInvolved: toStringArray(c?.entitiesInvolved),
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
        immediateActions: toStringArray(obj.recommendedPlan?.immediateActions),
        suggestedInvestigations: toStringArray(obj.recommendedPlan?.suggestedInvestigations),
        alternativeTherapies: toStringArray(obj.recommendedPlan?.alternativeTherapies),
      },
      safetyRiskLevel: normalizeRisk(obj.safetyRiskLevel),
      validationTimestamp: obj.validationTimestamp
        ? String(obj.validationTimestamp)
        : new Date().toISOString(),
    };
  }
}
