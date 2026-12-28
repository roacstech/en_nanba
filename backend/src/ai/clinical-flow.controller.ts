import { Controller, Post, Body } from '@nestjs/common';
import { ClinicalFlowService } from './clinical-flow.service';
import { ExecuteClinicalFlowDto, ClinicalFlowDecisionDto } from '../common/dto/clinical.dto';

@Controller(['api/clinical-flow', 'clinical-flow'])
export class ClinicalFlowController {
  constructor(private readonly clinicalFlowService: ClinicalFlowService) {}

  @Post('execute')
  async executeFlow(@Body() payload: ExecuteClinicalFlowDto) {
    return this.clinicalFlowService.executeFlow(payload);
  }

  @Post('decision')
  async recordDecision(@Body() body: ClinicalFlowDecisionDto) {
    return this.clinicalFlowService.recordDecision(body);
  }
}
