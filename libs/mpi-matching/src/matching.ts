/**
 * Moteur de rapprochement d'identité du MPI national.
 *
 * Variante simplifiée de Fellegi-Sunter : chaque trait comparé produit un poids
 * en log-vraisemblance, positif si les traits concordent, négatif sinon. La somme
 * des poids est le score de rapprochement.
 *
 *   poids_accord    = log2( m / u )
 *   poids_desaccord = log2( (1 - m) / (1 - u) )
 *
 *   m = probabilité que le trait concorde alors que c'est le MÊME patient
 *       (donc 1 - m = taux d'erreur de saisie du trait)
 *   u = probabilité que le trait concorde alors que ce sont DEUX patients
 *       différents (donc lié au pouvoir discriminant du trait)
 *
 * Un nom de famille rare concorde rarement par hasard (u faible) : sa concordance
 * pèse lourd. Le sexe concorde une fois sur deux par hasard (u ≈ 0,5) : sa
 * concordance ne prouve presque rien, mais sa discordance est un signal fort.
 *
 * Les valeurs m/u ci-dessous sont des points de départ raisonnables. Elles
 * DOIVENT être recalibrées sur des données réelles une fois le premier corpus
 * d'identités constitué — c'est un travail d'identitovigilance, pas de dev.
 */

import type {
  IdentityTraits,
  MatchCandidate,
} from '@dmpn/contracts';

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/**
 * Réduit une chaîne à sa forme comparable : sans accent, sans ponctuation,
 * majuscules, espaces normalisés.
 *
 * « N'Diaye  Fatoumata-Zahra » → « NDIAYE FATOUMATA ZAHRA »
 */
export function normalize(input: string): string {
  return input
    .normalize('NFD')
    .replace(/\p{M}/gu, '') // marques combinatoires laissées par NFD
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/**
 * Similarité de Jaro-Winkler, entre 0 et 1.
 *
 * Choisie plutôt que la distance de Levenshtein parce qu'elle favorise les
 * chaînes partageant un préfixe commun — exactement le profil des erreurs de
 * saisie sur des noms (troncature, faute en fin de mot).
 */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatched = new Array<boolean>(a.length).fill(false);
  const bMatched = new Array<boolean>(b.length).fill(false);

  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, b.length);
    for (let j = start; j < end; j++) {
      if (bMatched[j] || a[i] !== b[j]) continue;
      aMatched[i] = true;
      bMatched[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;

  // Transpositions : caractères appariés mais dans un ordre différent.
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) continue;
    while (!bMatched[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  transpositions /= 2;

  const jaro =
    (matches / a.length + matches / b.length + (matches - transpositions) / matches) / 3;

  // Bonus Winkler sur les 4 premiers caractères communs.
  let prefix = 0;
  for (let i = 0; i < Math.min(4, a.length, b.length); i++) {
    if (a[i] !== b[i]) break;
    prefix++;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

// ---------------------------------------------------------------------------
// Poids par trait
// ---------------------------------------------------------------------------

interface TraitWeight {
  /** Probabilité de concordance chez un même patient (1 - taux d'erreur de saisie). */
  readonly m: number;
  /** Probabilité de concordance chez deux patients différents (pouvoir discriminant). */
  readonly u: number;
}

/**
 * Paramètres m/u par trait. À recalibrer sur données réelles.
 *
 * `motherName` a un u très faible (deux patients distincts ont rarement la même
 * mère) : c'est le trait le plus discriminant disponible quand l'état civil est
 * lacunaire, et il justifie à lui seul d'être collecté à l'admission.
 */
export const TRAIT_WEIGHTS: Readonly<Record<keyof IdentityTraits, TraitWeight>> = {
  familyName: { m: 0.92, u: 0.02 },
  givenName: { m: 0.9, u: 0.03 },
  birthDate: { m: 0.75, u: 0.005 },
  gender: { m: 0.98, u: 0.5 },
  birthPlace: { m: 0.7, u: 0.05 },
  motherName: { m: 0.85, u: 0.008 },
  phone: { m: 0.6, u: 0.001 },
};

const agreementWeight = (w: TraitWeight): number => Math.log2(w.m / w.u);
const disagreementWeight = (w: TraitWeight): number => Math.log2((1 - w.m) / (1 - w.u));

/**
 * Interpole entre poids de désaccord et poids d'accord selon une similarité
 * continue dans [0, 1]. Une similarité de 1 rend le poids d'accord plein,
 * une similarité de 0 le poids de désaccord plein.
 */
function partialWeight(w: TraitWeight, similarity: number): number {
  const agree = agreementWeight(w);
  const disagree = disagreementWeight(w);
  return disagree + (agree - disagree) * similarity;
}

// ---------------------------------------------------------------------------
// Comparaison de dates de naissance
// ---------------------------------------------------------------------------

/**
 * Compare deux dates de naissance en tolérant les imprécisions réelles du terrain.
 *
 * Cas traités volontairement comme des concordances partielles :
 * - date réduite à l'année (`1985` vs `1985-04-12`) : très fréquent quand la
 *   date exacte est déclarée de mémoire ;
 * - jour et mois inversés (12/04 vs 04/12) : erreur de saisie classique ;
 * - `01-01` : valeur par défaut massivement saisie quand la date est inconnue,
 *   donc peu informative — on ne la traite pas comme une concordance forte.
 */
export function compareBirthDate(a: string, b: string): number {
  if (a === b) return a.endsWith('-01-01') ? 0.7 : 1;

  const parse = (s: string) => {
    const [y, m, d] = s.split('-');
    return { y, m, d };
  };
  const pa = parse(a);
  const pb = parse(b);

  if (pa.y !== pb.y) return 0;

  // Année seule connue d'un côté : concordance partielle.
  if (!pa.m || !pb.m) return 0.6;

  if (pa.m === pb.m && pa.d === pb.d) return 1;

  // Jour et mois intervertis.
  if (pa.m === pb.d && pa.d === pb.m) return 0.75;

  // Même année, mois différent : faible, mais pas nul.
  return 0.25;
}

// ---------------------------------------------------------------------------
// Score
// ---------------------------------------------------------------------------

export interface Scored {
  readonly score: number;
  readonly breakdown: Readonly<Record<string, number>>;
}

/**
 * Calcule le score de rapprochement entre deux jeux de traits.
 *
 * Un trait absent d'un des deux côtés est **ignoré**, il ne contribue ni
 * positivement ni négativement. C'est essentiel : pénaliser l'absence
 * reviendrait à défavoriser systématiquement les patients dont l'état civil
 * est incomplet, c'est-à-dire précisément ceux que le système doit servir.
 */
export function scoreTraits(a: IdentityTraits, b: IdentityTraits): Scored {
  const breakdown: Record<string, number> = {};

  const textTraits = ['familyName', 'givenName', 'birthPlace', 'motherName'] as const;
  for (const trait of textTraits) {
    const va = a[trait];
    const vb = b[trait];
    if (!va || !vb) continue;
    const similarity = jaroWinkler(normalize(va), normalize(vb));
    // En deçà de 0,7 la ressemblance n'est pas significative sur un nom.
    breakdown[trait] = partialWeight(TRAIT_WEIGHTS[trait], similarity < 0.7 ? 0 : similarity);
  }

  if (a.birthDate && b.birthDate) {
    breakdown['birthDate'] = partialWeight(
      TRAIT_WEIGHTS.birthDate,
      compareBirthDate(a.birthDate, b.birthDate),
    );
  }

  if (a.gender && b.gender && a.gender !== 'unknown' && b.gender !== 'unknown') {
    breakdown['gender'] = partialWeight(TRAIT_WEIGHTS.gender, a.gender === b.gender ? 1 : 0);
  }

  if (a.phone && b.phone) {
    // Comparaison sur les 8 derniers chiffres : absorbe indicatif pays et préfixes.
    const tail = (s: string) => s.replace(/\D/g, '').slice(-8);
    breakdown['phone'] = partialWeight(TRAIT_WEIGHTS.phone, tail(a.phone) === tail(b.phone) ? 1 : 0);
  }

  const score = Object.values(breakdown).reduce((sum, w) => sum + w, 0);
  return { score, breakdown };
}

// ---------------------------------------------------------------------------
// Seuils de décision
// ---------------------------------------------------------------------------

/**
 * Seuils de décision, exprimés dans l'unité du score (bits de log-vraisemblance).
 *
 * Ils sont délibérément prudents : la zone de revue manuelle est large.
 * Un faux rapprochement fusionne deux dossiers médicaux et peut tuer
 * (allergie attribuée au mauvais patient) ; un doublon non détecté n'est
 * qu'une perte d'information, rattrapable plus tard. L'asymétrie de gravité
 * doit se lire dans les seuils.
 */
export const MATCH_THRESHOLDS = {
  /** Au-dessus : rapprochement automatique. */
  auto: 18,
  /** En dessous : nouveau patient. Entre les deux : revue humaine. */
  review: 8,
} as const;

export type Classification = 'auto' | 'review' | 'new';

export function classify(score: number): Classification {
  if (score >= MATCH_THRESHOLDS.auto) return 'auto';
  if (score >= MATCH_THRESHOLDS.review) return 'review';
  return 'new';
}

/** Trie les candidats par score décroissant et écarte le bruit sous le seuil de revue. */
export function rankCandidates(
  candidates: readonly MatchCandidate[],
): MatchCandidate[] {
  return candidates
    .filter((c) => c.score >= MATCH_THRESHOLDS.review)
    .sort((x, y) => y.score - x.score);
}
