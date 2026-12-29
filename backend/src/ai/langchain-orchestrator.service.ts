import { BadGatewayException, BadRequestException, Injectable, Logger } from '@nestjs/common';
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
    const parsedJson = this.extractJsonFromAiOutput(rawAiOutput);
    const normalizedJson = this.normalizeAiReasoningPayload(parsedJson);
    const validationResult = ClinicalReasoningResponseSchema.safeParse(normalizedJson);

    if (!validationResult.success) {
      this.logger.error(`Zod Schema Validation Failed: ${JSON.stringify(validationResult.error.format())}`);
      throw new BadGatewayException(`AI Output failed clinical safety validation schema.`);
    }

    const validatedResponse = validationResult.data;

    // 6a. Ensure keyFindings and missingInformation are populated and consistent with the case
    validatedResponse.keyFindings = this.resolveKeyFindings(
      maskResult.sanitizedText,
      patient,
      validatedResponse.keyFindings || [],
    );
    validatedResponse.missingInformation = this.resolveMissingInformation(
      rawNote,
      patient,
      validatedResponse.missingInformation || [],
    );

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
   * Lightweight clinical gap endpoint returning only patientSummary, keyFindings, and missingInformation.
   * Skips RAG, Neo4j graph, Radar, ICD-11 lookups, and ledger writes, and caps LLM output to ~350 tokens
   * for significantly faster turnaround.
   */
  async executeMissingInformationAnalysis(
    patientId?: string,
    additionalClinicalNote?: string,
  ): Promise<MissingInformationResponse> {
    const cleanNote = additionalClinicalNote?.trim();
    if (!patientId && !cleanNote) {
      throw new BadRequestException('Provide clinicalNote or patientId to extract missing information.');
    }

    this.logger.log(
      `Starting fast missing-information analysis for ${patientId ? `patient: ${patientId}` : 'general clinical note'}`,
    );

    const patient = patientId ? await this.postgresService.getPatientById(patientId) : null;
    const rawNote =
      cleanNote ||
      `Patient presenting for clinical evaluation. Active chronic conditions: ${patient?.chronicConditions?.join(', ') || 'None'}. Known allergies: ${(patient?.allergies || []).join(', ') || 'None documented'}. Vitals: BP ${patient?.vitals?.bloodPressure || 'N/A'}, HR ${patient?.vitals?.heartRate || 'N/A'} bpm.`;

    const maskResult = this.phiMasker.maskPatientData(rawNote, patient);

    const systemInstruction = `You are the EN NANBA Clinical Intelligence Core performing a fast clinical gap screening.
Return ONLY a single valid JSON object adhering strictly to this schema:
{
  "patientSummary": string,
  "keyFindings": string[],
  "missingInformation": [
    { "field": string, "importance": "HIGH"|"MEDIUM"|"LOW", "reason": string }
  ]
}
Rules:
1. patientSummary: 1 short sentence summarizing the patient presentation.
2. keyFindings: REQUIRED non-empty array of 1 to 4 concise clinical facts explicitly mentioned in the note or vitals (e.g. "Cold and cough for 3 days", "Body temperature 99°F"). Never return an empty array when details exist, and never invent unstated age, gender, vitals, or labs.
3. missingInformation: List 1 to 3 specific individual clinical parameters or red-flag symptoms (such as SpO2, hemoptysis, breathlessness, rash, or hydration status) that are absent from the note. Every reason MUST explain the clinical safety or diagnostic value; never output age/gender/duration when already stated, and never lump multiple parameters together. Omit bloodPressure for mild uncomplicated cold/cough cases without hemodynamic symptoms.
4. Keep every string concise. Do NOT include markdown backticks or commentary outside the JSON.`;

    const demographicsLine = patient
      ? `Age: ${patient.age ?? 'Not specified'}, Gender: ${patient.gender ?? 'Not specified'}, Existing Vitals: BP ${patient.vitals?.bloodPressure || 'N/A'}, HR ${patient.vitals?.heartRate || 'N/A'} bpm, SpO2 ${patient.vitals?.oxygenSaturation ?? 'N/A'}%`
      : `Demographics: Extract directly from the encounter note below.`;

    const promptPayload = `${demographicsLine}\nSanitized Encounter Notes: ${maskResult.sanitizedText}`;

    const rawAiOutput = await this.llmService.generateClinicalReasoning(promptPayload, systemInstruction, 350);
    const parsedJson = this.extractJsonFromAiOutput(rawAiOutput);

    const normalized = {
      patientSummary: String(parsedJson?.patientSummary || 'Clinical evaluation completed.'),
      keyFindings: this.toStringArray(parsedJson?.keyFindings),
      missingInformation: this.normalizeMissingInformationArray(parsedJson?.missingInformation),
    };

    const validationResult = MissingInformationResponseSchema.safeParse(normalized);
    if (!validationResult.success) {
      this.logger.error(`MissingInformation Schema Validation Failed: ${JSON.stringify(validationResult.error.format())}`);
      throw new BadGatewayException(`AI Output failed clinical safety validation schema.`);
    }

    const validated = validationResult.data;
    return {
      patientSummary: validated.patientSummary,
      keyFindings: this.resolveKeyFindings(maskResult.sanitizedText, patient, validated.keyFindings || []),
      missingInformation: this.resolveMissingInformation(rawNote, patient, validated.missingInformation || []),
    };
  }

  private resolveKeyFindings(
    sanitizedNote: string,
    patient: any,
    candidateFindings: string[],
  ): string[] {
    const cleaned = candidateFindings.map(f => f.trim()).filter(Boolean);
    if (cleaned.length > 0) {
      return cleaned;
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
              reason: 'Clinical parameter not documented in encounter note',
            }
          : {
              field: String(m?.field || m?.name || m?.parameter || '').trim(),
              importance: normalizeImportance(m?.importance || m?.priority),
              reason: String(
                m?.reason || m?.rationale || m?.description || 'Clinical parameter needed for complete assessment',
              ).trim(),
            },
      )
      .filter(m => m.field.length > 0);
  }

  private resolveMissingInformation(
    rawNote: string,
    patient: any,
    candidateItems: MissingInformationItem[],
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

    const hasTemperature =
      (!isExplicitlyAbsent('temp(?:erature)?') &&
        /\b(temp|temperature|fever|afebrile|normothermic|febrile|pyrexia)\b/i.test(lowerNote)) ||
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
      /\b(?:\d+|one|two|three|four|five|six|seven|several|few)\s+(?:day|days|week|weeks|month|months|hour|hours)\b/i.test(lowerNote);

    const bpClinicallyIndicated =
      (patient?.chronicConditions?.length ?? 0) > 0 ||
      /\b(?:hypertens\w*|hypotens\w*|dizz\w*|vertigo|syncope|faint\w*|chest\s*pain|angina|palpitat\w*|shortness\s+of\s+breath|dyspnea|orthopnea|edema|cardiac|heart|stroke|diabet\w*|kidney|renal|sepsis|shock)\b/i.test(lowerNote);

    const isLazyReason = (reason: string): boolean =>
      /^(?:not\s+(?:mentioned|stated|provided|documented|specified|available)(?:\s+in\s+(?:the\s+)?(?:clinical\s+)?note)?|missing|n\/a|unknown)\.?$/i.test(
        reason.trim(),
      );

    const shouldExcludeItem = (item: MissingInformationItem): boolean => {
      const f = (item.field || '').toLowerCase();
      if (/^vital\s*signs\b/.test(f)) return true;
      if (/\bage\b/.test(f) && hasAge) return true;
      if (/\b(gender|sex)\b/.test(f) && hasGender) return true;
      if (/\bduration\b/.test(f) && hasDuration) return true;
      if (/temp|fever/.test(f) && hasTemperature) return true;
      if (/spo2|oxygen/.test(f) && hasSpO2) return true;
      if (/hemoptysis/.test(f) && hasHemoptysis) return true;
      if (/(bp|blood.?pressure|hemodynamic)/.test(f) && (hasBloodPressure || !bpClinicallyIndicated)) return true;
      if (isLazyReason(item.reason || '')) return true;
      return false;
    };

    const dedupeMissing = (items: MissingInformationItem[]): MissingInformationItem[] => {
      const seen = new Set<string>();
      return items.filter(item => {
        const key = (item.field || '').trim().toLowerCase();
        if (!key || seen.has(key) || shouldExcludeItem(item)) return false;
        seen.add(key);
        return true;
      });
    };

    const filtered = dedupeMissing(candidateItems);
    if (filtered.length > 0) {
      return filtered;
    }

    const missing: MissingInformationItem[] = [];

    if (/\b(cough|breath|dyspnea|wheez|sputum|chest)\b/i.test(lowerNote)) {
      if (!hasSpO2) {
        missing.push({ field: 'oxygenSaturation', importance: 'HIGH', reason: 'SpO2 is needed to assess respiratory compromise' });
      }
      if (!hasHemoptysis) {
        missing.push({ field: 'hemoptysis', importance: 'HIGH', reason: 'Red-flag symptom needed to rule out severe pulmonary pathology' });
      }
      if (!hasTemperature) {
        missing.push({ field: 'temperature', importance: 'MEDIUM', reason: 'Needed to evaluate infectious etiology' });
      }
    }

    if (/\b(fever|febrile|pyrexia|chills|joint|arthralgia|body\s*pain)\b/i.test(lowerNote)) {
      if (!hasTemperature) {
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
    }

    if (/\b(urin|dysuria|epigastric|abdom|stomach|nausea|bloat)\b/i.test(lowerNote)) {
      if (!/\b(vomit|hematemesis|blood in stool|melena)\b/i.test(lowerNote)) {
        missing.push({ field: 'vomitingOrBleeding', importance: 'HIGH', reason: 'Warning signs needed to assess GI/urinary severity' });
      }
      if (!hasTemperature && !/\b(chills|flank)\b/i.test(lowerNote)) {
        missing.push({ field: 'feverAndFlankPain', importance: 'HIGH', reason: 'Needed to rule out systemic or upper tract involvement' });
      }
    }

    if (!hasBloodPressure && bpClinicallyIndicated) {
      missing.push({
        field: 'bloodPressure',
        importance: 'HIGH',
        reason: 'Blood pressure measurement is unavailable for hemodynamic assessment',
      });
    }

    return dedupeMissing(missing).slice(0, 4);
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
