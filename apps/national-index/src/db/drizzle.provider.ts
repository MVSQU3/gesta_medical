import type { Provider } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { PG_POOL } from './pool.js';
import * as schema from './schema.js';

export const DRIZZLE = Symbol('DRIZZLE');

/** Type de la base typee, a utiliser dans les services. */
export type Db = NodePgDatabase<typeof schema>;

/**
 * Drizzle est construit PAR-DESSUS le pool existant, pas a cote.
 *
 * Il n ouvre aucune connexion propre : c est une couche de typage et de
 * construction de requetes sur le meme pool. Les reglages de production
 * (taille du pool, statement_timeout) restent donc definis a un seul endroit,
 * et le code qui utilise encore `pg` directement partage les memes connexions
 * et les memes transactions.
 */
export const drizzleProvider: Provider = {
  provide: DRIZZLE,
  inject: [PG_POOL],
  useFactory: (pool: Pool): Db => drizzle(pool, { schema }),
};
