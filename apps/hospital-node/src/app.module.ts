import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module.js';
import { FhirModule } from './modules/fhir/fhir.module.js';
import { IdentityModule } from './modules/identity/identity.module.js';
import { ParcoursModule } from './modules/parcours/parcours.module.js';
import { PrescriptionModule } from './modules/prescription/prescription.module.js';
import { SyncModule } from './modules/sync/sync.module.js';
import { PartageModule } from './modules/partage/partage.module.js';
import { ReleveModule } from './modules/releve/releve.module.js';

@Module({ imports: [DatabaseModule, FhirModule, IdentityModule, ParcoursModule, PrescriptionModule, SyncModule, PartageModule, ReleveModule] })
export class AppModule {}
