import { IsString, IsNotEmpty, IsOptional, IsEnum, IsArray, IsEmail, IsObject } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class DoctorLoginDto {
  @IsString()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  password: string;
}

export class PatientLoginDto {
  @IsString()
  @IsNotEmpty()
  identifier: string; // email or phone

  @IsString()
  @IsNotEmpty()
  password: string;
}

export class PatientSignupDto {
  @IsString()
  @IsNotEmpty()
  fullName: string;

  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsNotEmpty()
  password: string;
}

export class IngestTextDto {
  @IsString()
  @IsNotEmpty()
  patientId: string;

  @IsString()
  @IsNotEmpty()
  clinicalText: string;

  @IsString()
  @IsOptional()
  documentType?: string; // 'doctor_notes', 'discharge_summary', 'lab_report', 'prescription'

  @IsString()
  @IsOptional()
  encounterDate?: string;
}

export class IngestFhirDto {
  @IsString()
  @IsNotEmpty()
  patientId: string;

  @IsNotEmpty()
  fhirBundle: Record<string, any>;
}

export class NormalizeQueryDto {
  @IsString()
  @IsNotEmpty()
  term: string;

  @IsOptional()
  @IsEnum(['ICD-11', 'LOINC', 'RxNorm', 'UCUM', 'ALL'])
  system?: 'ICD-11' | 'LOINC' | 'RxNorm' | 'UCUM' | 'ALL';

  @IsOptional()
  limit?: number;
}

export class ClinicalDecisionDto {
  @IsString()
  @IsNotEmpty()
  patientId: string;

  @IsEnum(['ACCEPT', 'MODIFY', 'REJECT'])
  decision: 'ACCEPT' | 'MODIFY' | 'REJECT';

  @IsString()
  @IsOptional()
  reasoningNotes?: string;

  @IsString()
  @IsOptional()
  modifiedPrescription?: string;

  @IsString()
  @IsNotEmpty()
  doctorName: string;
}

export class RunReasoningDto {
  @ApiProperty({
    description: 'Patient ID whose profile and clinical graph will be analyzed',
    example: 'P-1005',
  })
  @IsString()
  @IsNotEmpty()
  patientId: string;

  @ApiProperty({
    description: 'Optional encounter note to analyze alongside stored patient history',
    example: 'Patient reports dizziness; BP 120/80 mmHg, HbA1c 8.2%.',
    required: false,
  })
  @IsString()
  @IsOptional()
  clinicalNote?: string;

  @ApiProperty({
    description: 'Optional completed intake sessionId to reuse compiled answers without re-asking them',
    required: false,
  })
  @IsString()
  @IsOptional()
  sessionId?: string;
}

export class GeneralReasoningDto {
  @ApiProperty({
    description: 'Clinical note or symptom description to analyze without a patientId',
    example: '45-year-old male presenting with persistent dry cough and mild fever for 3 days.',
    required: false,
  })
  @IsString()
  @IsOptional()
  clinicalNote?: string;

  @ApiProperty({
    description: 'Optional completed intake sessionId to reuse compiled answers without re-asking them',
    required: false,
  })
  @IsString()
  @IsOptional()
  sessionId?: string;

  @ApiProperty({
    description: 'Alternative query field for clinical reasoning',
    required: false,
  })
  @IsString()
  @IsOptional()
  query?: string;
}

export class MissingInformationDto {
  @ApiProperty({
    description: 'Existing session ID to continue a Q&A intake loop (omit on first call to start a new session)',
    required: false,
  })
  @IsString()
  @IsOptional()
  sessionId?: string;

  @ApiProperty({
    description: 'Clinical note or symptom description (required when starting a new session without patientId)',
    example: 'I have fever',
    required: false,
  })
  @IsString()
  @IsOptional()
  clinicalNote?: string;

  @ApiProperty({
    description: 'Answers to previously asked missingInformation items (map { field: answer } or array [{ field, answer }])',
    required: false,
  })
  @IsOptional()
  answers?: Record<string, string> | Array<{ field: string; answer: string }>;

  @ApiProperty({
    description: 'Single free-text answer when continuing an existing session',
    required: false,
  })
  @IsString()
  @IsOptional()
  answer?: string;

  @ApiProperty({
    description: 'Optional Patient ID to include stored profile demographics and vitals',
    required: false,
  })
  @IsString()
  @IsOptional()
  patientId?: string;

  @ApiProperty({
    description: 'Alternative query field for clinical text',
    required: false,
  })
  @IsString()
  @IsOptional()
  query?: string;
}

export class MaskPhiDto {
  @ApiProperty({
    description: 'Raw clinical note or narrative to de-identify before LLM processing',
    example: 'Patient Rajesh Kumar (MRN: 45821), email rajesh@example.com, phone +91 98401 23456 presents with Type 2 Diabetes and HbA1c 8.2%.',
  })
  @IsString()
  @IsNotEmpty()
  text: string;
}

export class CreatePatientDto {
  @IsString()
  @IsOptional()
  id?: string;

  @IsString()
  @IsOptional()
  patientId?: string;

  @IsString()
  @IsOptional()
  enNanbaId?: string;

  @IsString()
  @IsNotEmpty()
  fullName: string;

  @IsNotEmpty()
  age: number;

  @IsString()
  @IsNotEmpty()
  gender: 'M' | 'F' | 'Other';

  @IsString()
  @IsNotEmpty()
  dob: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @IsOptional()
  bloodType?: string;

  @IsArray()
  @IsOptional()
  chronicConditions?: string[];

  @IsArray()
  @IsOptional()
  pastDiseases?: any[];

  @IsArray()
  @IsOptional()
  allergies?: string[];

  @IsOptional()
  vitals?: Record<string, any>;

  @IsArray()
  @IsOptional()
  currentMedications?: string[];

  @IsString()
  @IsOptional()
  symptomsNotes?: string;
}

export class UpdatePatientDto {
  @IsString()
  @IsOptional()
  patientId?: string;

  @IsString()
  @IsOptional()
  fullName?: string;

  @IsOptional()
  age?: number;

  @IsString()
  @IsOptional()
  gender?: 'M' | 'F' | 'Other';

  @IsString()
  @IsOptional()
  dob?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsString()
  @IsOptional()
  bloodType?: string;

  @IsArray()
  @IsOptional()
  chronicConditions?: string[];

  @IsArray()
  @IsOptional()
  pastDiseases?: any[];

  @IsArray()
  @IsOptional()
  allergies?: string[];

  @IsOptional()
  vitals?: Record<string, any>;

  @IsArray()
  @IsOptional()
  currentMedications?: string[];

  @IsString()
  @IsOptional()
  symptomsNotes?: string;
}

export class PatientIntakeDto {
  @IsString()
  @IsOptional()
  patientId?: string;

  @IsString()
  @IsOptional()
  fullName?: string;

  @IsOptional()
  age?: number;

  @IsString()
  @IsOptional()
  gender?: 'M' | 'F' | 'Other';

  @IsString()
  @IsOptional()
  dob?: string;

  @IsString()
  @IsOptional()
  phone?: string;

  @IsString()
  @IsOptional()
  bloodType?: string;

  @IsArray()
  @IsOptional()
  chronicConditions?: string[];

  @IsArray()
  @IsOptional()
  pastDiseases?: any[];

  @IsArray()
  @IsOptional()
  allergies?: string[];

  @IsOptional()
  vitals?: Record<string, any>;

  @IsArray()
  @IsOptional()
  currentMedications?: string[];

  @IsString()
  @IsOptional()
  symptomsNotes?: string;
}

export class VerifyInteractionsDto {
  @ApiProperty({
    description: 'List of RxNorm RxCUI identifiers to check for Drug-Drug Interactions',
    example: ['136443', '7052'],
    type: [String],
  })
  @IsArray()
  rxcuis: string[];
}

export class ValidateFhirDto {
  @ApiProperty({
    description: 'HL7 FHIR Bundle JSON object to validate',
    example: { resourceType: 'Bundle', type: 'collection', entry: [] },
  })
  @IsNotEmpty()
  fhirBundle: Record<string, any>;
}

export class ExecuteClinicalFlowDto {
  @ApiProperty({ required: false, example: 'P-1005' })
  @IsString()
  @IsOptional()
  patientId?: string;

  @ApiProperty({ required: false, example: 'Manikandan' })
  @IsString()
  @IsOptional()
  patientName?: string;

  @ApiProperty({
    description: 'Unstructured clinical note for the 7-step flow',
    example: 'Type 2 Diabetes, Metformin 500mg, HbA1c 8.2%, allergic to Penicillin',
  })
  @IsString()
  @IsOptional()
  rawText: string;

  @ApiProperty({ required: false, example: 'Amoxicillin 500mg' })
  @IsString()
  @IsOptional()
  proposedMedication?: string;

  @ApiProperty({ required: false, example: 'Dr. Aravind Swamy, MD' })
  @IsString()
  @IsOptional()
  doctorName?: string;
}

export class ClinicalFlowDecisionDto {
  @ApiProperty({ example: 'P-1005' })
  @IsString()
  @IsNotEmpty()
  patientId: string;

  @ApiProperty({ enum: ['ACCEPT', 'MODIFY', 'REJECT'], example: 'ACCEPT' })
  @IsEnum(['ACCEPT', 'MODIFY', 'REJECT'])
  decision: 'ACCEPT' | 'MODIFY' | 'REJECT';

  @ApiProperty({ example: 'Dr. Aravind Swamy, MD' })
  @IsString()
  @IsNotEmpty()
  doctorName: string;

  @ApiProperty({ required: false, example: 'Reviewed and approved alternative regimen' })
  @IsString()
  @IsOptional()
  notes?: string;

  @ApiProperty({ required: false, example: 'CMC-CARD-001' })
  @IsString()
  @IsOptional()
  signature?: string;
}

export class CreateGraphNodeDto {
  @ApiProperty({ example: 'diag-5a11' })
  @IsString()
  @IsNotEmpty()
  id: string;

  @ApiProperty({
    enum: ['Patient', 'Symptom', 'Diagnosis', 'Medication', 'Investigation', 'Allergy', 'Outcome'],
    example: 'Diagnosis',
  })
  @IsEnum(['Patient', 'Symptom', 'Diagnosis', 'Medication', 'Investigation', 'Allergy', 'Outcome'])
  label: 'Patient' | 'Symptom' | 'Diagnosis' | 'Medication' | 'Investigation' | 'Allergy' | 'Outcome';

  @ApiProperty({ example: { name: 'Type 2 Diabetes Mellitus', icdCode: '5A11' } })
  @IsObject()
  properties: Record<string, any>;
}

export class CreateGraphRelationshipDto {
  @ApiProperty({ example: 'rel-P-1005-diag-5a11' })
  @IsString()
  @IsNotEmpty()
  id: string;

  @ApiProperty({ example: 'P-1005' })
  @IsString()
  @IsNotEmpty()
  sourceId: string;

  @ApiProperty({ example: 'diag-5a11' })
  @IsString()
  @IsNotEmpty()
  targetId: string;

  @ApiProperty({
    enum: ['EXPERIENCES', 'DIAGNOSED_WITH', 'PRESCRIBED', 'HAS_ALLERGY', 'INVESTIGATED_WITH', 'CONTRAINDICATED_WITH', 'CONFLICTS_WITH'],
    example: 'DIAGNOSED_WITH',
  })
  @IsEnum(['EXPERIENCES', 'DIAGNOSED_WITH', 'PRESCRIBED', 'HAS_ALLERGY', 'INVESTIGATED_WITH', 'CONTRAINDICATED_WITH', 'CONFLICTS_WITH'])
  type: 'EXPERIENCES' | 'DIAGNOSED_WITH' | 'PRESCRIBED' | 'HAS_ALLERGY' | 'INVESTIGATED_WITH' | 'CONTRAINDICATED_WITH' | 'CONFLICTS_WITH';

  @ApiProperty({ required: false, example: {} })
  @IsObject()
  @IsOptional()
  properties?: Record<string, any>;
}
