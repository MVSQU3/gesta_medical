import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalize,
  jaroWinkler,
  compareBirthDate,
  scoreTraits,
  classify,
} from './matching.ts';

test('la normalisation supprime accents et ponctuation', () => {
  assert.equal(normalize("N'Diaye  Fatoumata-Zahra"), 'N DIAYE FATOUMATA ZAHRA');
  assert.equal(normalize('Éloïse Ngoué'), 'ELOISE NGOUE');
  // Les chiffres doivent survivre : certains noms d'usage en contiennent.
  assert.equal(normalize('Koffi 2'), 'KOFFI 2');
});

test('Jaro-Winkler tolère les fautes de frappe sur les noms', () => {
  assert.equal(jaroWinkler('KOUASSI', 'KOUASSI'), 1);
  assert.ok(jaroWinkler('KOUASSI', 'KOUASI') > 0.9, 'lettre manquante');
  assert.ok(jaroWinkler('KONE', 'KONEE') > 0.85, 'lettre en trop');
  assert.ok(jaroWinkler('KOUASSI', "N'GUESSAN") < 0.75, 'noms distincts');
});

test('les dates de naissance approximatives sont gérées', () => {
  assert.equal(compareBirthDate('1985-04-12', '1985-04-12'), 1);
  // 1er janvier : valeur par défaut de masse, donc moins probante.
  assert.ok(compareBirthDate('1985-01-01', '1985-01-01') < 1);
  // Année seule connue d'un côté.
  assert.ok(compareBirthDate('1985', '1985-04-12') > 0.5);
  // Jour et mois intervertis.
  assert.ok(compareBirthDate('1985-04-12', '1985-12-04') > 0.5);
  assert.equal(compareBirthDate('1985-04-12', '1990-04-12'), 0);
});

test('même patient, saisies imparfaites : rapprochement automatique', () => {
  const admissionCHU = {
    familyName: 'Kouassi',
    givenName: 'Aminata',
    birthDate: '1985-04-12',
    gender: 'female' as const,
    motherName: "N'Guessan Mariam",
  };
  const admissionBouake = {
    familyName: 'Kouassi', // sans accent
    givenName: 'Aminatta', // faute de frappe
    birthDate: '1985-04-12',
    gender: 'female' as const,
    motherName: "N'Guessan Mariam",
  };
  const { score } = scoreTraits(admissionCHU, admissionBouake);
  assert.equal(classify(score), 'auto', `score obtenu : ${score.toFixed(1)}`);
});

test('deux patients distincts au nom courant : pas de rapprochement automatique', () => {
  const a = {
    familyName: 'Koné',
    givenName: 'Ibrahim',
    birthDate: '1990-03-02',
    gender: 'male' as const,
  };
  const b = {
    familyName: 'Koné',
    givenName: 'Issa',
    birthDate: '1978-11-25',
    gender: 'male' as const,
  };
  const { score } = scoreTraits(a, b);
  assert.notEqual(classify(score), 'auto', `score obtenu : ${score.toFixed(1)}`);
});

test('les traits absents ne pénalisent jamais le patient', () => {
  const complet = {
    familyName: 'Kouamé',
    givenName: 'Salif',
    birthDate: '1970-06-01',
    gender: 'male' as const,
    motherName: 'Yao Awa',
  };
  // Patient sans état civil : seuls le nom et le prénom sont connus.
  const minimal = { familyName: 'Kouamé', givenName: 'Salif' };

  const { score, breakdown } = scoreTraits(complet, minimal);
  assert.ok(score > 0, 'un dossier incomplet ne doit pas produire un score négatif');
  assert.deepEqual(Object.keys(breakdown).sort(), ['familyName', 'givenName']);
});

test('homonymie parfaite sans autre trait : revue manuelle, jamais fusion', () => {
  const a = { familyName: 'Diallo', givenName: 'Mamadou' };
  const b = { familyName: 'Diallo', givenName: 'Mamadou' };
  const { score } = scoreTraits(a, b);
  assert.notEqual(
    classify(score),
    'auto',
    `deux homonymes sans date de naissance ne doivent jamais fusionner seuls (score ${score.toFixed(1)})`,
  );
});
