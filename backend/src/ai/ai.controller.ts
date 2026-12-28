import { Controller, Post, Body } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { LangChainOrchestratorService } from './langchain-orchestrator.service';
import { PhiMaskerService } from './phi-masker.service';
import { MaskPhiDto, RunReasoningDto } from '../common/dto/clinical.dto';

@ApiTags('AI Orchestration & Reasoning (Gemini + LangChain)')
@Controller(['api/ai', 'ai'])
export class AiController {
  constructor(
    private readonly orchestrator: LangChainOrchestratorService,
    private readonly phiMasker: PhiMaskerService,
  ) {}

  @Post('reasoning')
  @ApiOperation({ summary: 'Run de-identified clinical reasoning via nanba-clinical LLM' })
  async runReasoning(@Body() dto: RunReasoningDto) {
    return this.orchestrator.executeClinicalReasoning(dto.patientId, dto.clinicalNote);
  }

  @Post('reasoning/general')
  async runGeneralReasoning(@Body() body: { clinicalNote?: string; query?: string }) {
    return this.orchestrator.executeClinicalReasoning(undefined as any, body.clinicalNote || body.query || '');
  }

  @Post('mask-phi')
  @ApiOperation({ summary: 'Mask PHI/PII tokens in clinical text prior to LLM processing' })
  @ApiBody({ type: MaskPhiDto })
  async maskPhi(@Body() dto: MaskPhiDto) {
    return this.phiMasker.maskPatientData(dto.text);
  }
}
