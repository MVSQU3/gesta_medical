import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { FhirController } from './fhir.controller.js';
import { FhirRepository } from './fhir.repository.js';

/**
 * Module FHIR — la brique dont tout le reste dépend.
 * Il importe AccessModule : aucune route FHIR n'est servie sans passer par
 * le contrôle d'accès (cf. ARCHITECTURE.md §7).
 */
@Module({
  imports: [AccessModule],
  controllers: [FhirController],
  providers: [FhirRepository],
  exports: [FhirRepository],
})
export class FhirModule {}
