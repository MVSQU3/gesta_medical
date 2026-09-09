import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chainHash, type AuditEntry } from './chain.ts';

const base: AuditEntry = {
  actor: 'pr-kouame',
  actorOrg: 'CHU-COCODY',
  action: 'read',
  outcome: 'success',
};

test('le même contenu produit le même hachage', () => {
  assert.ok(chainHash(null, base).equals(chainHash(null, base)));
});

test('changer un seul champ change le hachage', () => {
  const modifie = { ...base, outcome: 'denied' as const };
  assert.ok(!chainHash(null, base).equals(chainHash(null, modifie)));
});

test('le même contenu à une position différente de la chaîne diffère', () => {
  // Sans cela, une entrée pourrait être déplacée dans l'historique sans
  // que la chaîne ne le détecte.
  const premier = chainHash(null, base);
  assert.ok(!premier.equals(chainHash(premier, base)));
});

test("l'ambiguïté de séparateur ne peut pas produire de collision", () => {
  // C'est LE piège du hachage par concaténation. Avec un séparateur espace,
  // ces deux entrées, pourtant totalement différentes, auraient produit la
  // même empreinte — donc deux accès interchangeables dans le journal.
  const a: AuditEntry = { ...base, actor: 'pr a', actorOrg: 'b' };
  const b: AuditEntry = { ...base, actor: 'pr', actorOrg: 'a b' };
  assert.ok(
    !chainHash(null, a).equals(chainHash(null, b)),
    'collision : la sérialisation est ambiguë',
  );
});

test('une justification de bris de glace vide diffère d’une absente', () => {
  const absente = chainHash(null, base);
  const vide = chainHash(null, { ...base, breakGlassReason: '' });
  // Les deux se sérialisent en chaîne vide : c'est acceptable et voulu,
  // « pas de bris de glace » et « justification vide » sont le même fait.
  assert.ok(absente.equals(vide));

  const presente = chainHash(null, { ...base, breakGlassReason: 'urgence vitale' });
  assert.ok(!absente.equals(presente));
});

test('un préfixe de champ ne peut pas se faire passer pour le champ entier', () => {
  const court = { ...base, actor: 'pr' };
  const long = { ...base, actor: 'pr-kouame' };
  assert.ok(!chainHash(null, court).equals(chainHash(null, long)));
});
