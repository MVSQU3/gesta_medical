import { Module } from '@nestjs/common';
import { SyncPublisher } from './sync.publisher.js';

/**
 * Synchronisation vers l'index national.
 *
 * Aucun contrôleur : ce module ne sert rien, il pousse. Le nœud reste
 * pleinement fonctionnel si ce module ne fait jamais rien — c'est la promesse
 * de l'architecture fédérée, et elle se vérifie ici : rien d'autre n'en dépend.
 */
@Module({ providers: [SyncPublisher], exports: [SyncPublisher] })
export class SyncModule {}
