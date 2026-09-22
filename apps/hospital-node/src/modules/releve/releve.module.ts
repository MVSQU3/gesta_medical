import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ReleveController } from './releve.controller.js';
import { ReleveService } from './releve.service.js';
import { PrivacyGuard } from './privacy.guard.js';

/**
 * Relevé d'accès.
 *
 * `AccessModule` est importé pour le vérificateur de jetons et pour
 * `AuditModule` qu'il réexporte (§5.5 : exporter le garde ET ses
 * dépendances). Le relevé n'utilise pas `ClinicalAccessService` : il ne rend
 * aucun contenu clinique, seulement des traces — et faire passer sa lecture
 * par la politique de soin exigerait une relation de soin que le délégué à la
 * protection des données n'a précisément pas.
 */
@Module({
  imports: [AccessModule],
  controllers: [ReleveController],
  providers: [ReleveService, PrivacyGuard],
})
export class ReleveModule {}
