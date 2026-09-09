import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchQuery, type Filter } from './query-builder.ts';

const build = (params: Record<string, string[]>) => buildSearchQuery('Observation', params);

const plan = (params: Record<string, string[]>) => {
  const r = build(params);
  assert.equal(r.ok, true, 'la requête aurait dû être acceptée');
  return r.ok ? r.plan : (undefined as never);
};

const rejected = (params: Record<string, string[]>) => {
  const r = build(params);
  assert.equal(r.ok, false, 'la requête aurait dû être refusée');
  return r.ok ? (undefined as never) : r.issues;
};

const only = (params: Record<string, string[]>): Filter => {
  const filters = plan(params).filters;
  assert.equal(filters.length, 1, `un seul filtre attendu, obtenu ${filters.length}`);
  return filters[0]!;
};

test('une recherche vide ne produit aucun filtre et garde le type', () => {
  const p = plan({});
  assert.equal(p.resourceType, 'Observation');
  assert.deepEqual(p.filters, []);
  assert.equal(p.sort, 'date-desc');
});

test('patient : la référence courte est complétée en forme longue', () => {
  assert.deepEqual(only({ patient: ['abc'] }), {
    kind: 'reference',
    column: 'patientRef',
    value: 'Patient/abc',
  });
});

test('subject est un synonyme de patient et vise la même colonne', () => {
  const f = only({ subject: ['Patient/abc'] });
  assert.equal(f.kind === 'reference' && f.column, 'patientRef');
});

test('les valeurs séparées par une virgule forment un OU', () => {
  assert.deepEqual(only({ status: ['final,amended'] }), {
    kind: 'token',
    column: 'status',
    values: ['final', 'amended'],
  });
});

test('les préfixes de date deviennent des opérateurs nommés', () => {
  assert.deepEqual(only({ date: ['ge2024-01-01'] }), {
    kind: 'date',
    column: 'clinicalDate',
    op: 'gte',
    value: '2024-01-01',
  });
  const lt = only({ date: ['lt2024-06-30'] });
  assert.equal(lt.kind === 'date' && lt.op, 'lt');
  // Sans préfixe, l'égalité est implicite (normatif FHIR).
  const eq = only({ date: ['2024-03-12'] });
  assert.equal(eq.kind === 'date' && eq.op, 'eq');
});

test('les préfixes de date au sens ambigu sont refusés avec leur raison', () => {
  const issues = rejected({ date: ['ap2024-01-01'] });
  assert.match(issues[0]!.diagnostics, /ap/);
  assert.match(issues[0]!.diagnostics, /variable selon les serveurs/);
});

test('la recherche par code produit un filtre coding', () => {
  assert.deepEqual(only({ code: ['8310-5'] }), {
    kind: 'coding',
    system: undefined,
    code: '8310-5',
  });
});

test('la recherche par code accepte la forme système|code', () => {
  assert.deepEqual(only({ code: ['http://loinc.org|8310-5'] }), {
    kind: 'coding',
    system: 'http://loinc.org',
    code: '8310-5',
  });
});

test('_count est plafonné au lieu d’être refusé', () => {
  assert.equal(plan({ _count: ['10000'] }).limit, 200);
  assert.equal(plan({ _count: ['25'] }).limit, 25);
});

test('_sort n’accepte que des valeurs de la liste blanche', () => {
  assert.equal(plan({ _sort: ['-date'] }).sort, 'date-desc');
  const issues = rejected({ _sort: ['content; DROP TABLE fhir_resource'] });
  assert.match(issues[0]!.diagnostics, /non supporté/);
});

// -------------------------------------------------------------------------
// Honnêteté des capacités : ne jamais ignorer silencieusement un filtre
// -------------------------------------------------------------------------

test('un paramètre inconnu est refusé, pas ignoré', () => {
  const issues = rejected({ patient: ['abc'], inventé: ['x'] });
  assert.match(issues[0]!.diagnostics, /inconnu/);
  assert.match(issues[0]!.diagnostics, /Supportés/);
});

test('_include est refusé en nommant la phase où il arrivera', () => {
  assert.match(rejected({ _include: ['Observation:patient'] })[0]!.diagnostics, /phase 3/);
});

test('la recherche chaînée est refusée avec une consigne actionnable', () => {
  assert.match(rejected({ 'subject.name': ['Kouassi'] })[0]!.diagnostics, /deux requêtes/);
});

test('un modificateur est refusé et nommé précisément', () => {
  assert.match(rejected({ 'code:below': ['8310-5'] })[0]!.diagnostics, /:below/);
});

test('les erreurs sont cumulées, pas rendues une par une', () => {
  const issues = rejected({ inventé: ['x'], _include: ['y'], 'code:below': ['z'] });
  assert.equal(issues.length, 3, 'les trois problèmes doivent remonter ensemble');
});

// -------------------------------------------------------------------------
// Le plan ne contient que des données, jamais de fragment SQL
// -------------------------------------------------------------------------

test('une charge d’injection reste une valeur inerte dans le plan', () => {
  // Ce module n'écrit plus de SQL : une charge hostile ne peut que voyager
  // comme donnée. La vérification du SQL réellement produit est faite dans
  // apps/hospital-node/src/modules/fhir/search-plan.test.ts.
  const charge = "abc'; DROP TABLE fhir_resource; --";
  const f = only({ patient: [charge] });
  assert.equal(f.kind, 'reference');
  assert.equal(f.kind === 'reference' && f.value, `Patient/${charge}`);
});

test('le type de ressource est porté par le plan, pas concaténé', () => {
  const p = plan({});
  assert.equal(typeof p.resourceType, 'string');
  const hostile = buildSearchQuery("Obs'; DROP TABLE fhir_resource; --", {});
  assert.equal(hostile.ok, true);
  if (hostile.ok) assert.equal(hostile.plan.resourceType, "Obs'; DROP TABLE fhir_resource; --");
});
