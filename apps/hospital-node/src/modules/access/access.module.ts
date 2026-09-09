import { Module } from '@nestjs/common';
import { tokenVerifierProvider, TOKEN_VERIFIER } from './token.provider.js';
import { CareContextService } from './care-context.service.js';
import { ClinicalAccessService } from './clinical-access.service.js';
import { AccessGuard } from './access.guard.js';
import { DeskGuard } from './desk.guard.js';
import { AuditModule } from '../audit/audit.module.js';

/**
 * Controle d acces.
 *
 * PIEGE NestJS : `@UseGuards(AccessGuard)` sur un controleur fait instancier
 * le garde dans le module du CONTROLEUR, pas dans celui qui le declare.
 * Exporter la classe ne suffit donc pas : il faut aussi exporter tout ce dont
 * elle depend, sinon l injection echoue au demarrage avec un message qui
 * pointe le module consommateur.
 *
 * On re-exporte donc AuditModule et le verificateur de jetons.
 */
@Module({
  imports: [AuditModule],
  providers: [tokenVerifierProvider, CareContextService, ClinicalAccessService, AccessGuard, DeskGuard],
  exports: [AccessGuard, DeskGuard, CareContextService, ClinicalAccessService, TOKEN_VERIFIER, AuditModule],
})
export class AccessModule {}
