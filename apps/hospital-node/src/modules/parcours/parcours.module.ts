import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { ParcoursController } from './parcours.controller.js';
import { ParcoursService } from './parcours.service.js';

/**
 * Parcours de soin : venues, lits, sortie, frise.
 *
 * Depend d AccessModule pour DeskGuard (authentification) ET pour
 * ClinicalAccessService (decision ABAC explicite, route par route).
 */
@Module({
  imports: [AccessModule],
  controllers: [ParcoursController],
  providers: [ParcoursService],
  exports: [ParcoursService],
})
export class ParcoursModule {}
