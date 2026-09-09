import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { buildSearchQuery, type SearchPlan } from '@dmpn/fhir-domain';
import { toConditions, toOrderBy, RESOURCE_COLUMNS } from './search-plan.ts';
import { fhirResource } from '../../db/schema.ts';

/**
 * Ces tests inspectent le SQL RÉELLEMENT produit par Drizzle.
 *
 * C'est le changement important par rapport à la version en SQL brut : on ne
 * vérifie plus que le code a été écrit prudemment, on vérifie ce que la
 * bibliothèque émet. `.toSQL()` rend la requête et ses paramètres sans
 * l'exécuter — aucune connexion n'est ouverte.
 */

// `new Pool()` ne se connecte pas tant qu'aucune requête n'est exécutée.
const db = drizzle(new Pool(), { schema: { fhirResource } });

function compile(params: Record<string, string[]>): { sql: string; params: unknown[] } {
  const built = buildSearchQuery('Observation', params);
  assert.equal(built.ok, true);
  const plan = (built as { ok: true; plan: SearchPlan }).plan;

  return db
    .select(RESOURCE_COLUMNS)
    .from(fhirResource)
    .where(toConditions(plan))
    .orderBy(toOrderBy(plan.sort))
    .limit(plan.limit)
    .offset(plan.offset)
    .toSQL();
}

test('le type de ressource et le filtre « supprimé » sont toujours appliqués', () => {
  const q = compile({});
  assert.match(q.sql, /"resource_type" = \$\d/);
  assert.match(q.sql, /"deleted" =/);
  assert.ok(q.params.includes('Observation'));
});

test('un filtre patient devient une égalité paramétrée', () => {
  const q = compile({ patient: ['abc'] });
  assert.match(q.sql, /"patient_ref" = \$\d/);
  assert.ok(q.params.includes('Patient/abc'));
});

test('plusieurs valeurs deviennent un IN paramétré', () => {
  const q = compile({ status: ['final,amended'] });
  assert.match(q.sql, /"status" in \(\$\d, \$\d\)/i);
  assert.ok(q.params.includes('final') && q.params.includes('amended'));
});

test('les opérateurs de date sont traduits en comparaisons SQL', () => {
  assert.match(compile({ date: ['ge2024-01-01'] }).sql, /"clinical_date" >=/);
  assert.match(compile({ date: ['lt2024-06-30'] }).sql, /"clinical_date" </);
});

test('la recherche par code produit un containment JSONB paramétré', () => {
  const q = compile({ code: ['8310-5'] });
  assert.match(q.sql, /@>/);
  // La sonde JSON part en paramètre, pas dans le texte de la requête.
  assert.ok(!q.sql.includes('8310-5'), 'le code ne doit pas figurer dans le SQL');
  assert.ok(q.params.some((p) => String(p).includes('8310-5')));
});

test('_sort ne produit que des expressions de la liste blanche', () => {
  assert.match(compile({ _sort: ['-date'] }).sql, /order by .*"clinical_date" desc/i);
  assert.match(compile({ _sort: ['_lastUpdated'] }).sql, /order by .*"last_updated" asc/i);
});

// -------------------------------------------------------------------------
// Injection SQL — vérifiée sur le SQL émis, pas sur l'intention du code
// -------------------------------------------------------------------------

test("aucune valeur client n'atteint le texte de la requête", () => {
  const attaques = [
    "abc'; DROP TABLE fhir_resource; --",
    "abc' OR '1'='1",
    'abc") OR 1=1 --',
    "'; UPDATE fhir_resource SET deleted = true; --",
  ];

  for (const charge of attaques) {
    const q = compile({ patient: [charge] });
    // On cherche la charge EXACTE, pas des mots-clés : « last_updated »
    // contient « UPDATE », et une assertion trop large produirait un faux
    // positif sur du SQL parfaitement sain.
    assert.ok(
      !q.sql.includes(charge),
      `charge présente dans le SQL émis : ${q.sql}`,
    );
    // Aucune apostrophe : tout littéral de chaîne serait le signe d'une
    // valeur concaténée plutôt que paramétrée.
    assert.ok(!q.sql.includes("'"), `littéral de chaîne dans le SQL : ${q.sql}`);
    assert.ok(
      q.params.some((p) => String(p).includes(charge)),
      'la charge devrait voyager comme paramètre',
    );
  }
});

test('le type de ressource lui-même part en paramètre', () => {
  const built = buildSearchQuery("Obs'; DROP TABLE fhir_resource; --", {});
  assert.equal(built.ok, true);
  const plan = (built as { ok: true; plan: SearchPlan }).plan;

  const q = db.select(RESOURCE_COLUMNS).from(fhirResource).where(toConditions(plan)).toSQL();
  assert.ok(!q.sql.includes('DROP'));
  assert.ok(q.params.includes("Obs'; DROP TABLE fhir_resource; --"));
});

test('le nombre de paramètres suit le nombre de filtres', () => {
  // Un contrôle grossier mais utile : si une valeur cessait d'être paramétrée,
  // elle disparaîtrait de cette liste tout en restant dans le SQL.
  const q = compile({ patient: ['abc'], status: ['final'], date: ['ge2024-01-01'] });
  assert.ok(q.params.length >= 4, `paramètres attendus, obtenu ${q.params.length}`);
});
