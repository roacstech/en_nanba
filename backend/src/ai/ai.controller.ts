import { Controller, Post, Body } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { LangChainOrchestratorService } from './langchain-orchestrator.service';
import { PhiMaskerService } from './phi-masker.service';
import { MaskPhiDto, RunReasoningDto, GeneralReasoningDto, MissingInformationDto } from '../common/dto/clinical.dto';

@ApiTags('AI Orchestration & Reasoning (Gemini + LangChain)')
@Controller(['api/ai', 'ai'])
export class AiController {
  constructor(
    private readonly orchestrator: LangChainOrchestratorService,
    private readonly phiMasker: PhiMaskerService,
  ) { }

  @Post('reasoning')
  @ApiOperation({ summary: 'Run de-identified clinical reasoning via nanba-clinical LLM' })
  async runReasoning(@Body() dto: RunReasoningDto) {
    return this.orchestrator.executeClinicalReasoning(dto.patientId, dto.clinicalNote, dto.sessionId);
  }

  @Post('reasoning/general')
  @ApiOperation({ summary: 'Run de-identified clinical reasoning without a patientId' })
  @ApiBody({ type: GeneralReasoningDto })
  async runGeneralReasoning(@Body() dto?: GeneralReasoningDto) {
    return this.orchestrator.executeClinicalReasoning(
      undefined,
      dto?.clinicalNote || dto?.query || '',
      dto?.sessionId,
    );
  }

  @Post('missing-information')
  @ApiOperation({
    summary: 'Session-based clinical intake loop returning patientSummary, keyFindings, and missingInformation questions',
  })
  @ApiBody({ type: MissingInformationDto })
  async getMissingInformation(@Body() dto?: MissingInformationDto) {
    return this.orchestrator.executeMissingInformationAnalysis(
      dto?.patientId,
      dto?.clinicalNote || dto?.query,
      dto?.sessionId,
      dto?.answers,
      dto?.answer,
    );
  }

  @Post('mask-phi')
  @ApiOperation({ summary: 'Mask PHI/PII tokens in clinical text prior to LLM processing' })
  @ApiBody({ type: MaskPhiDto })
  async maskPhi(@Body() dto: MaskPhiDto) {
    return this.phiMasker.maskPatientData(dto.text);
  }
}
