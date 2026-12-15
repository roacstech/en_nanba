import { Module, forwardRef } from '@nestjs/common';
import { NormalizationService } from './normalization.service';
import { NormalizationController } from './normalization.controller';
import { ExternalTerminologiesService } from './external-terminologies.service';
import { DailyMedService } from './dailymed.service';
import { TerminologySyncService } from './terminology-sync.service';
import { AiModule } from '../ai/ai.module';

@Module({
  imports: [forwardRef(() => AiModule)],
  controllers: [NormalizationController],
  providers: [NormalizationService, ExternalTerminologiesService, DailyMedService, TerminologySyncService],
  exports: [NormalizationService, ExternalTerminologiesService, DailyMedService, TerminologySyncService],
})
export class NormalizationModule {}

