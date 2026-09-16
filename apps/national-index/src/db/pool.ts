import { Pool } from 'pg';
import type { Provider } from '@nestjs/common';

export const PG_POOL = Symbol('PG_POOL');

/**
 * Pool de connexions vers la base NATIONALE.
 *
 * `dmpn_national` par défaut, et jamais `dmpn_hospital` : la séparation des
 * deux bases est la topologie fédérée traduite en infrastructure. Aucune
 * jointure entre identité et clinique ne doit être physiquement possible —
 * si elle l'est, quelqu'un finira par l'écrire.
 *
 * Contrairement au nœud hospitalier, cet index sert TOUS les établissements :
 * le pool est donc plus large, et la charge y est faite de requêtes courtes
 * et nombreuses plutôt que de lectures cliniques lourdes.
 */
export const pgPoolProvider: Provider = {
  provide: PG_POOL,
  useFactory: (): Pool =>
    new Pool({
      host: process.env['PGHOST'] ?? 'localhost',
      port: Number(process.env['PGPORT'] ?? 5432),
      database: process.env['PGDATABASE_NATIONAL'] ?? 'dmpn_national',
      user: process.env['PGUSER'] ?? 'dmpn',
      password: process.env['PGPASSWORD'],
      max: Number(process.env['PGPOOL_MAX'] ?? 20),
      idleTimeoutMillis: 30_000,
      // Un rapprochement qui dépasse 10 s bloque une admission au guichet,
      // avec un patient qui attend devant. Mieux vaut échouer : le nœud
      // hospitalier sait admettre sans NPI et régulariser plus tard.
      statement_timeout: 10_000,
    }),
};
