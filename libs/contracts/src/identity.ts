/**
 * Identité patient — contrats partagés entre le MPI national,
 * les nœuds hospitaliers et le frontend Angular.
 */

/**
 * Numéro Patient d'Identification : identifiant national, immuable, à vie.
 * Format : `<ISO pays>-<uuid v4>` — ex. `CI-2f8a9c21-4e07-4b3d-9f11-6c2a0d5e7b84`.
 *
 * Volontairement opaque et sans signification : il n'encode ni la date de
 * naissance, ni le sexe, ni la région. Un identifiant « parlant » finit
 * toujours par devenir faux (erreur de saisie initiale, changement de sexe
 * à l'état civil) et fuite des données personnelles dans les journaux.
 */
export type Npi = string & { readonly __brand: 'Npi' };

/** Identifiant local d'un patient dans un établissement donné. */
export interface LocalIdentifier {
  /** Code de l'établissement émetteur — ex. `CHU-COCODY`. */
  readonly system: string;
  /** Numéro de dossier tel qu'utilisé localement. */
  readonly value: string;
}

export type AdministrativeGender = 'male' | 'female' | 'other' | 'unknown';

/**
 * Traits d'identité utilisés pour le rapprochement probabiliste.
 * Tous optionnels sauf le nom : en contexte d'état civil incomplet,
 * exiger une date de naissance exacte exclurait une partie de la population.
 */
export interface IdentityTraits {
  readonly familyName: string;
  readonly givenName?: string;
  /** ISO 8601. Peut n'être qu'une année (`1985`) si la date exacte est inconnue. */
  readonly birthDate?: string;
  readonly gender?: AdministrativeGender;
  readonly birthPlace?: string;
  /** Nom de la mère — trait très discriminant là où l'état civil est lacunaire. */
  readonly motherName?: string;
  readonly phone?: string;
}

/** Décision rendue par le moteur de rapprochement du MPI. */
export type MatchDecision =
  /** Score au-dessus du seuil haut : rapprochement automatique. */
  | { readonly kind: 'matched'; readonly npi: Npi; readonly score: number }
  /** Zone grise : nécessite une revue humaine d'identitovigilance. */
  | { readonly kind: 'review'; readonly candidates: MatchCandidate[] }
  /** Aucun candidat crédible : création d'un nouveau NPI. */
  | { readonly kind: 'created'; readonly npi: Npi };

export interface MatchCandidate {
  readonly npi: Npi;
  readonly score: number;
  readonly traits: IdentityTraits;
  /** Détail du score par trait, pour que l'agent puisse justifier sa décision. */
  readonly breakdown: Readonly<Record<string, number>>;
}
