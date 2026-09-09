import { Pool } from 'pg';
import type { Provider } from '@nestjs/common';

export const PG_POOL = Symbol('PG_POOL');

/**
 * Pool de connexions PostgreSQL.
 *
 * Un pool volontairement petit : un nœud hospitalier tourne sur un serveur
 * unique, souvent modeste. Ouvrir 100 connexions ne rend pas la base plus
 * rapide — au-delà d'une poignée de connexions actives, PostgreSQL passe son
 * temps à arbitrer plutôt qu'à travailler. La file d'attente côté client
 * coûte moins cher que la contention côté serveur.
 */
export const pgPoolProvider: Provider = {
  provide: PG_POOL,
  useFactory: (): Pool =>
    new Pool({
      host: process.env['PGHOST'] ?? 'localhost',
      port: Number(process.env['PGPORT'] ?? 5432),
      database: process.env['PGDATABASE'] ?? 'dmpn_hospital',
      user: process.env['PGUSER'] ?? 'dmpn',
      password: process.env['PGPASSWORD'],
      max: Number(process.env['PGPOOL_MAX'] ?? 10),
      idleTimeoutMillis: 30_000,
      // Une requête clinique qui dépasse 15 s est un bug, pas une lenteur :
      // mieux vaut la couper que laisser un praticien devant un écran figé.
      statement_timeout: 15_000,
    }),
};
