import { Global, Module } from '@nestjs/common';
import { pgPoolProvider, PG_POOL } from './pool.js';
import { drizzleProvider, DRIZZLE } from './drizzle.provider.js';

/**
 * Fournit LE pool de connexions, une seule fois pour toute l application.
 *
 * Declare @Global deliberement : si chaque module declarait le fournisseur,
 * NestJS instancierait un pool par module. Trois modules donneraient trois
 * pools de 10 connexions chacun sur un serveur hospitalier qui n en supporte
 * qu une poignee — et la contention apparaitrait en production, pas en test.
 */
@Global()
@Module({
  providers: [pgPoolProvider, drizzleProvider],
  exports: [PG_POOL, DRIZZLE],
})
export class DatabaseModule {}
