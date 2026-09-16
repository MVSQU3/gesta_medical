import { Module } from '@nestjs/common';
import { NationalAuditService } from './audit.service.js';

@Module({ providers: [NationalAuditService], exports: [NationalAuditService] })
export class AuditModule {}
