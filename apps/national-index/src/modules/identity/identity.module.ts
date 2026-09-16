import { Module } from '@nestjs/common';
import { IdentityController } from './identity.controller.js';
import { IdentityService } from './identity.service.js';
import { ReviewController } from './review.controller.js';
import { ReviewService } from './review.service.js';
import { AccessModule } from '../access/access.module.js';
import { AuditModule } from '../audit/audit.module.js';

@Module({
  imports: [AccessModule, AuditModule],
  controllers: [IdentityController, ReviewController],
  providers: [IdentityService, ReviewService],
  exports: [IdentityService, ReviewService],
})
export class IdentityModule {}
