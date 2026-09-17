import { Module } from '@nestjs/common';
import { tokenVerifierProvider, TOKEN_VERIFIER } from './token.provider.js';
import { NodeGuard, OfficerGuard, PublisherGuard } from './node.guard.js';

/**
 * `@UseGuards(NodeGuard)` instancie le garde dans le module du CONTRÔLEUR,
 * pas ici. Il faut donc exporter le garde ET sa dépendance (cf. CLAUDE.md §5.5),
 * sans quoi l'injection échoue au démarrage avec un message qui pointe le
 * module consommateur plutôt que celui-ci.
 */
@Module({
  providers: [tokenVerifierProvider, NodeGuard, OfficerGuard, PublisherGuard],
  exports: [TOKEN_VERIFIER, NodeGuard, OfficerGuard, PublisherGuard],
})
export class AccessModule {}
