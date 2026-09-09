/**
 * Détecte toute divergence entre la description Drizzle et la base réelle.
 *
 * ────────────────────────────────────────────────────────────────────────
 * POURQUOI CE CONTRÔLE EXISTE
 * ────────────────────────────────────────────────────────────────────────
 * Le schéma est défini en SQL (`infra/migrations/`), et Drizzle se contente
 * de le DÉCRIRE (`apps/hospital-node/src/db/schema.ts`). C'est un choix
 * délibéré : drizzle-kit ne sait pas exprimer nos RULE, triggers, contrainte
 * EXCLUDE ni vue récursive, et régénérer le DDL les supprimerait en silence.
 *
 * Mais deux sources qui décrivent la même chose finissent toujours par
 * diverger. Sans ce contrôle, une colonne ajoutée en SQL et oubliée dans
 * Drizzle donnerait une erreur à l'exécution, en production, sur une requête
 * clinique — c'est-à-dire au pire endroit possible.
 *
 * Ce script échoue si une colonne existe d'un côté et pas de l'autre.
 *
 *   PGPASSWORD=... node infra/verify/schema-drift.mjs
 */
import { Client } from 'pg';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../../apps/hospital-node/src/db/schema.ts';

const db = new Client({
  host: process.env.PGHOST ?? 'localhost',
  database: process.env.PGDATABASE ?? 'dmpn_hospital',
  user: process.env.PGUSER ?? 'dmpn',
  password: process.env.PGPASSWORD,
});
await db.connect();

const { rows } = await db.query(`
  SELECT table_name, column_name
    FROM information_schema.columns
   WHERE table_schema = 'public'
   ORDER BY table_name, ordinal_position
`);
await db.end();

/** Colonnes réelles, par table. */
const actual = new Map();
for (const r of rows) {
  if (!actual.has(r.table_name)) actual.set(r.table_name, new Set());
  actual.get(r.table_name).add(r.column_name);
}

/** Colonnes décrites par Drizzle, par table. */
const described = new Map();
for (const value of Object.values(schema)) {
  let config;
  try {
    config = getTableConfig(value);
  } catch {
    continue; // pas une table (helper, type…)
  }
  described.set(config.name, new Set(config.columns.map((c) => c.name)));
}

let problems = 0;

for (const [table, cols] of described) {
  const real = actual.get(table);
  if (!real) {
    console.log(`TABLE ABSENTE   ${table} — décrite par Drizzle, introuvable en base`);
    problems++;
    continue;
  }
  for (const col of cols) {
    if (!real.has(col)) {
      console.log(`COLONNE ABSENTE ${table}.${col} — décrite par Drizzle, introuvable en base`);
      problems++;
    }
  }
  for (const col of real) {
    if (!cols.has(col)) {
      console.log(`NON DÉCRITE     ${table}.${col} — présente en base, absente de schema.ts`);
      problems++;
    }
  }
}

// Les tables présentes en base mais non décrites ne sont pas une erreur :
// toutes n'ont pas besoin d'être interrogées par le code.
const undescribed = [...actual.keys()].filter((t) => !described.has(t));
if (undescribed.length > 0) {
  console.log(`\n  (non décrites, sans conséquence : ${undescribed.join(', ')})`);
}

console.log('');
if (problems === 0) {
  console.log(`  Aucune dérive — ${described.size} table(s) décrite(s) conformes à la base.`);
} else {
  console.log(`  ${problems} divergence(s) détectée(s)`);
  process.exit(1);
}
