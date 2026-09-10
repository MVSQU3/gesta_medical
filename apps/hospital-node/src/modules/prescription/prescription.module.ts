import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { FhirModule } from '../fhir/fhir.module.js';
import { PrescriptionController } from './prescription.controller.js';
import { PrescriptionService } from './prescription.service.js';

/**
 * Prescription medicamenteuse avec controle d allergie.
 *
 * Depend de FhirModule pour ecrire la ressource MedicationRequest par le
 * meme depot que le reste du clinique : une ordonnance suit exactement les
 * memes regles d historisation et d append-only que les autres donnees.
 */
@Module({
  imports: [AccessModule, FhirModule],
  controllers: [PrescriptionController],
  providers: [PrescriptionService],
  exports: [PrescriptionService],
})
export class PrescriptionModule {}
