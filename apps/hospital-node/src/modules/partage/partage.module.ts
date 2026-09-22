import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { PartageController } from './partage.controller.js';
import { PartageService } from './partage.service.js';
import { PeerGuard } from './peer.guard.js';
import { RecuperationController } from './recuperation.controller.js';
import { RecuperationService } from './recuperation.service.js';

/**
 * Partage inter-établissement : les deux sens.
 *
 * `AccessModule` est importé — et non réimplémenté — parce que la décision de
 * servir un document à un confrère doit passer par le MÊME
 * `ClinicalAccessService` que les demandes internes. Un module de partage qui
 * porterait sa propre politique serait une porte dérobée qu'on aurait appelée
 * fédération (§5.5 : exporter le garde ET ses dépendances).
 *
 * `PeerGuard` est déclaré ici : il ne sert qu'à cette voie, et n'a rien à
 * faire dans le contrôle d'accès clinique général.
 */
@Module({
  imports: [AccessModule],
  controllers: [PartageController, RecuperationController],
  providers: [PartageService, RecuperationService, PeerGuard],
})
export class PartageModule {}
