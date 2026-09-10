import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkAllergies,
  type CrossReactivityRule,
  type PatientAllergy,
  type PrescribedMedication,
} from './allergy-check.ts';

const AMOXICILLINE: PrescribedMedication = {
  code: 'AMOX500',
  label: 'Amoxicilline',
  atcCode: 'J01CA04',
};
const CEFTRIAXONE: PrescribedMedication = {
  code: 'CEFTRI1G',
  label: 'Ceftriaxone',
  atcCode: 'J01DD04',
};
const AZITHROMYCINE: PrescribedMedication = {
  code: 'AZITHRO',
  label: 'Azithromycine',
  atcCode: 'J01FA10',
};
const IBUPROFENE: PrescribedMedication = {
  code: 'IBU400',
  label: 'Ibuprofène',
  atcCode: 'M01AE01',
};

/** Le cas de très loin le plus fréquent : « allergique à la pénicilline ». */
const ALLERGIE_PENICILLINE: PatientAllergy = {
  atcCode: 'J01C',
  label: 'Pénicillines',
  criticality: 'high',
  verificationStatus: 'confirmed',
};

const REGLES: CrossReactivityRule[] = [
  {
    allergenAtc: 'J01C',
    reactiveAtc: 'J01D',
    likelihood: 'moderate',
    rationale: 'Noyau bêta-lactame commun.',
    validated: false,
  },
  {
    allergenAtc: 'N02BA',
    reactiveAtc: 'M01A',
    likelihood: 'high',
    rationale: 'Inhibition des COX.',
    validated: false,
  },
];

// -------------------------------------------------------------------------
// Le cas qui justifie tout le module
// -------------------------------------------------------------------------

test('allergie « pénicilline » + amoxicilline : bloqué', () => {
  // Comparer les codes à l'identique aurait laissé passer : le patient est
  // enregistré allergique à J01C, l'amoxicilline est J01CA04.
  const r = checkAllergies(AMOXICILLINE, [ALLERGIE_PENICILLINE], REGLES);
  assert.equal(r.blocked, true);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0]!.match, 'class');
  assert.match(r.alerts[0]!.explanation, /classe/i);
});

test('la même allergie n’empêche pas une alternative d’une autre classe', () => {
  // L'azithromycine (macrolide, J01F) est justement l'alternative usuelle.
  // Si le système alertait ici, il alerterait sur tout — et plus personne
  // ne lirait les alertes.
  const r = checkAllergies(AZITHROMYCINE, [ALLERGIE_PENICILLINE], REGLES);
  assert.equal(r.blocked, false);
  assert.deepEqual(r.alerts, []);
});

test('allergie à la molécule exacte : correspondance « exact »', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, atcCode: 'J01CA04', label: 'Amoxicilline' }],
    REGLES,
  );
  assert.equal(r.alerts[0]!.match, 'exact');
  assert.equal(r.blocked, true);
});

// -------------------------------------------------------------------------
// Graduation : la criticité décide, pas la sévérité passée
// -------------------------------------------------------------------------

test('criticité basse : alerte, mais la prescription passe', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, criticality: 'low' }],
    REGLES,
  );
  assert.equal(r.blocked, false);
  assert.equal(r.alerts[0]!.level, 'warn');
});

test('criticité non évaluable : alerte, sans bloquer', () => {
  // Bloquer sur « unable-to-assess » transformerait chaque dossier mal
  // documenté en impasse — or c'est là qu'on a le plus besoin d'agir.
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, criticality: 'unable-to-assess' }],
    REGLES,
  );
  assert.equal(r.blocked, false);
  assert.equal(r.alerts[0]!.level, 'warn');
});

// -------------------------------------------------------------------------
// Statut de vérification
// -------------------------------------------------------------------------

test('une allergie RÉFUTÉE ne déclenche rien', () => {
  // « refuted » est une information positive : quelqu'un a écarté cette
  // allergie. En faire une alerte annulerait le travail d'investigation.
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, verificationStatus: 'refuted' }],
    REGLES,
  );
  assert.deepEqual(r.alerts, []);
  assert.equal(r.blocked, false);
});

test('une saisie erronée ne déclenche rien', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, verificationStatus: 'entered-in-error' }],
    REGLES,
  );
  assert.deepEqual(r.alerts, []);
});

test('une allergie non confirmée alerte quand même, et le dit', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, verificationStatus: 'unconfirmed' }],
    REGLES,
  );
  assert.equal(r.blocked, true);
  assert.match(r.alerts[0]!.explanation, /non confirmée/i);
});

// -------------------------------------------------------------------------
// Réaction croisée entre classes — ce que le préfixe ATC seul rate
// -------------------------------------------------------------------------

test('pénicilline + ceftriaxone : le préfixe ATC seul aurait raté ce croisement', () => {
  // J01C et J01D ne partagent que « J01 ». Sans la table de règles, aucune
  // alerte — alors que le croisement bêta-lactame est cliniquement réel.
  const r = checkAllergies(CEFTRIAXONE, [ALLERGIE_PENICILLINE], REGLES);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0]!.match, 'cross-class');
});

test('un croisement NON VALIDÉ alerte mais ne bloque jamais', () => {
  // Bloquer sur une base de connaissance que personne n'a relue ferait
  // porter au médecin une décision dont le système ne répond pas.
  const r = checkAllergies(CEFTRIAXONE, [ALLERGIE_PENICILLINE], REGLES);
  assert.equal(r.blocked, false);
  assert.equal(r.alerts[0]!.level, 'warn');
  assert.match(r.alerts[0]!.explanation, /non validée/i);
});

test('un croisement VALIDÉ, probable et de criticité haute bloque', () => {
  const valideees = REGLES.map((r) => ({ ...r, validated: true, likelihood: 'high' as const }));
  const r = checkAllergies(CEFTRIAXONE, [ALLERGIE_PENICILLINE], valideees);
  assert.equal(r.blocked, true);
  assert.equal(r.alerts[0]!.level, 'block');
});

test('aspirine et AINS : classes ATC éloignées, croisement réel', () => {
  const allergieAspirine: PatientAllergy = {
    atcCode: 'N02BA01',
    label: 'Acide acétylsalicylique',
    criticality: 'high',
    verificationStatus: 'confirmed',
  };
  const r = checkAllergies(IBUPROFENE, [allergieAspirine], REGLES);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0]!.match, 'cross-class');
});

// -------------------------------------------------------------------------
// Absence de données : le piège le plus dangereux
// -------------------------------------------------------------------------

test('aucune allergie enregistrée = statut INCONNU, pas « aucune allergie »', () => {
  const r = checkAllergies(AMOXICILLINE, [], REGLES);
  assert.equal(r.allergyStatusUnknown, true);
  assert.equal(r.blocked, false);
  assert.deepEqual(r.alerts, []);
});

test('un patient avec des allergies connues n’est pas « inconnu »', () => {
  const r = checkAllergies(AZITHROMYCINE, [ALLERGIE_PENICILLINE], REGLES);
  // Aucune alerte sur ce médicament, mais le statut allergique EST connu.
  assert.deepEqual(r.alerts, []);
  assert.equal(r.allergyStatusUnknown, false);
});

// -------------------------------------------------------------------------
// Présentation
// -------------------------------------------------------------------------

test('les alertes bloquantes sont présentées en premier', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [
      { atcCode: 'J01CA', label: 'Pénicillines large spectre', criticality: 'low', verificationStatus: 'confirmed' },
      ALLERGIE_PENICILLINE,
    ],
    REGLES,
  );
  assert.equal(r.alerts.length, 2);
  assert.equal(r.alerts[0]!.level, 'block', 'le bloquant doit être en tête : on lit le haut de liste');
});

test('la casse du code ATC n’influence pas la détection', () => {
  const r = checkAllergies(
    { ...AMOXICILLINE, atcCode: 'j01ca04' },
    [{ ...ALLERGIE_PENICILLINE, atcCode: 'j01c' }],
    REGLES,
  );
  assert.equal(r.blocked, true);
});

test('un allergène sans code ne fait pas correspondre tout le formulaire', () => {
  // Un préfixe vide « commence » toute chaîne : sans garde, une allergie mal
  // saisie bloquerait TOUTE prescription du patient.
  const r = checkAllergies(
    AMOXICILLINE,
    [{ ...ALLERGIE_PENICILLINE, atcCode: '' }],
    REGLES,
  );
  assert.deepEqual(r.alerts, []);
});

test('plusieurs allergies produisent plusieurs alertes distinctes', () => {
  const r = checkAllergies(
    AMOXICILLINE,
    [
      ALLERGIE_PENICILLINE,
      { atcCode: 'J01CA04', label: 'Amoxicilline', criticality: 'high', verificationStatus: 'confirmed' },
    ],
    REGLES,
  );
  assert.equal(r.alerts.length, 2);
  assert.equal(r.blocked, true);
});
