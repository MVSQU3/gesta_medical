import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, type AccessRequest } from './access-policy.ts';

const base: AccessRequest = {
  subject: { practitionerId: 'pr-1', organizationId: 'CHU-COCODY', roles: ['physician'] },
  action: 'read',
  resource: { patientNpi: 'BF-x', confidentiality: 'normal', ownerOrg: 'CHU-COCODY' },
  care: { hasActiveEncounter: true, patientObjected: false, designatedByPatient: false },
};

const withCare = (care: Partial<AccessRequest['care']>): AccessRequest => ({
  ...base,
  care: { ...base.care, ...care },
});

test('médecin en prise en charge : accès accordé', () => {
  assert.equal(evaluate(base).effect, 'permit');
});

test('sans prise en charge ni désignation : accès refusé', () => {
  const d = evaluate(withCare({ hasActiveEncounter: false }));
  assert.equal(d.effect, 'deny');
  assert.match(d.reason, /prise en charge/i);
});

test('praticien désigné par le patient : accès accordé hors prise en charge', () => {
  const d = evaluate(withCare({ hasActiveEncounter: false, designatedByPatient: true }));
  assert.equal(d.effect, 'permit');
});

test("l'opposition du patient prime sur la prise en charge en cours", () => {
  const d = evaluate(withCare({ hasActiveEncounter: true, patientObjected: true }));
  assert.equal(d.effect, 'deny');
  assert.match(d.reason, /[Oo]pposition/);
});

test('le bris de glace surmonte une opposition, mais exige une justification', () => {
  const req = {
    ...withCare({ hasActiveEncounter: false, patientObjected: true }),
    breakGlass: { invoked: true, reason: 'Patient inconscient aux urgences, pronostic vital engagé' },
  };
  const d = evaluate(req);
  assert.equal(d.effect, 'permit-break-glass');
});

test('bris de glace sans justification sérieuse : refusé', () => {
  const req = {
    ...withCare({ hasActiveEncounter: false, patientObjected: true }),
    breakGlass: { invoked: true, reason: 'urgence' },
  };
  assert.equal(evaluate(req).effect, 'deny');
});

test('donnée à cloisonnement renforcé : infirmier refusé, médecin accordé', () => {
  const restricted = {
    ...base,
    resource: { ...base.resource, confidentiality: 'very-restricted' as const },
  };
  assert.equal(
    evaluate({ ...restricted, subject: { ...base.subject, roles: ['nurse'] } }).effect,
    'deny',
  );
  assert.equal(evaluate(restricted).effect, 'permit');
});

test("l'agent d'accueil n'accède pas au clinique sensible", () => {
  const clerk = { ...base, subject: { ...base.subject, roles: ['admin-clerk' as const] } };
  assert.equal(evaluate(clerk).effect, 'permit');
  assert.equal(
    evaluate({
      ...clerk,
      resource: { ...base.resource, confidentiality: 'restricted' as const },
    }).effect,
    'deny',
  );
});

test('un rôle non habilité ne peut pas écrire', () => {
  const d = evaluate({
    ...base,
    action: 'write',
    subject: { ...base.subject, roles: ['lab-technician'] },
  });
  assert.equal(d.effect, 'deny');
});

// -------------------------------------------------------------------------
// Fenêtre d'accès après la sortie
// -------------------------------------------------------------------------

test('une venue close récemment garde l’accès, avec un motif explicite', () => {
  const d = evaluate(withCare({ hasActiveEncounter: false, recentlyDischarged: true }));
  assert.equal(d.effect, 'permit');
  // Le motif doit dire la VÉRITÉ : ce n'est pas une prise en charge en cours.
  assert.match(d.reason, /close/i);
});

test('la prise en charge en cours prime sur la sortie récente dans le motif', () => {
  const d = evaluate(withCare({ hasActiveEncounter: true, recentlyDischarged: true }));
  assert.equal(d.effect, 'permit');
  assert.match(d.reason, /en cours/);
});

test('une sortie ancienne ne donne plus aucun accès', () => {
  // `recentlyDischarged: false` = la fenêtre est passée. Il faut alors une
  // nouvelle venue, ou le bris de glace.
  const d = evaluate(withCare({ hasActiveEncounter: false, recentlyDischarged: false }));
  assert.equal(d.effect, 'deny');
});

test('la sortie récente ne surmonte PAS une opposition du patient', () => {
  const d = evaluate(
    withCare({ hasActiveEncounter: false, recentlyDischarged: true, patientObjected: true }),
  );
  assert.equal(d.effect, 'deny');
  assert.match(d.reason, /[Oo]pposition/);
});

test('une prise en charge AFFIRMÉE ne lève pas le cloisonnement renforcé', () => {
  // Un médecin d’un autre établissement, dont la relation de soin est
  // seulement déclarée : le masquage national (§5.16) serait vidé de son sens
  // si une déclaration non vérifiable ouvrait le document en entier.
  const affirme = {
    ...base,
    care: { ...base.care, hasActiveEncounter: true, asserted: true },
    resource: { ...base.resource, confidentiality: 'very-restricted' as const },
  };
  assert.equal(evaluate(affirme).effect, 'deny');

  // Le même médecin, chez lui, avec une venue CONSTATÉE : accordé.
  assert.equal(
    evaluate({ ...affirme, care: { ...base.care, hasActiveEncounter: true } }).effect,
    'permit',
  );

  // Et le bris de glace motivé rouvre la voie, comme partout ailleurs.
  assert.equal(
    evaluate({
      ...affirme,
      breakGlass: { invoked: true, reason: 'Patient inconscient aux urgences, antecedents requis' },
    }).effect,
    'permit-break-glass',
  );
});

test('la sortie récente ne lève PAS le cloisonnement renforcé', () => {
  const d = evaluate({
    ...withCare({ hasActiveEncounter: false, recentlyDischarged: true }),
    subject: { practitionerId: 'pr-1', organizationId: 'CHU-COCODY', roles: ['nurse'] },
    resource: { patientNpi: 'CI-x', confidentiality: 'very-restricted', ownerOrg: 'CHU-COCODY' },
  });
  assert.equal(d.effect, 'deny');
});
