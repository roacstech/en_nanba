import { IsString, IsNotEmpty, IsOptional, IsEnum, IsArray, IsEmail } from 'class-validator';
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
