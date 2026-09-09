/**
 * Registre des paramètres de recherche FHIR réellement supportés.
 *
 * ────────────────────────────────────────────────────────────────────────
 * DÉCISION : une liste blanche, et un refus explicite pour tout le reste.
 * ────────────────────────────────────────────────────────────────────────
 *
 * La recherche FHIR complète est immense : chaînage (`subject.name=Kouassi`),
 * recherche inverse (`_has`), inclusion de ressources liées (`_include`),
 * modificateurs par type (`:exact`, `:contains`, `:below`, `:missing`)...
 * Personne ne l'implémente intégralement, et surtout pas en phase 1.
 *
 * Deux façons de gérer ça :
 *
 *   a) Ignorer silencieusement les paramètres non supportés.
 *      C'est ce que fait le serveur FHIR par défaut, et c'est un piège :
 *      `GET /Observation?patient=X&code=1234-5` renverrait alors TOUTES les
 *      observations du patient, présentées comme le résultat d'un filtre.
 *      En clinique, un résultat trop large qui se fait passer pour un
 *      résultat filtré est un danger — le praticien croit voir une réponse
 *      à sa question.
 *
 *   b) Refuser explicitement, avec un OperationOutcome qui nomme le
 *      paramètre fautif et liste ce qui est supporté.
 *
 * On choisit (b). Un serveur FHIR qui ment sur ses capacités casse les
 * intégrations des autres, et la casse est silencieuse.
 *
 * Ce registre est aussi la source unique du CapabilityStatement : ce que le
 * serveur déclare savoir faire et ce qu'il sait faire ne peuvent pas diverger,
 * parce que c'est la même donnée.
 */

/** Colonne physique interrogeable, ou expression JSONB. */
export type SearchKind = 'token' | 'reference' | 'date' | 'coding' | 'special';

export interface SearchParamDef {
  /** Nom FHIR du paramètre, tel qu'il apparaît dans l'URL. */
  readonly name: string;
  readonly kind: SearchKind;
  /** Colonne SQL ciblée. Absent pour les paramètres `special`. */
  readonly column?: string;
  readonly doc: string;
}

/**
 * Paramètres communs à toutes les ressources cliniques.
 *
 * `patient` et `subject` visent la même colonne : FHIR les traite comme
 * synonymes sur les ressources dont le sujet est un patient, et les clients
 * utilisent l'un ou l'autre indifféremment.
 */
export const COMMON_SEARCH_PARAMS: readonly SearchParamDef[] = [
  { name: '_id', kind: 'token', column: 'id', doc: "Identifiant technique de la ressource" },
  { name: '_lastUpdated', kind: 'date', column: 'last_updated', doc: "Date de dernière écriture" },
  { name: 'patient', kind: 'reference', column: 'patient_ref', doc: "Patient concerné" },
  { name: 'subject', kind: 'reference', column: 'patient_ref', doc: "Synonyme de `patient`" },
  { name: 'encounter', kind: 'reference', column: 'encounter_ref', doc: "Venue ou séjour" },
  { name: 'status', kind: 'token', column: 'status', doc: "Statut de la ressource" },
  { name: 'date', kind: 'date', column: 'clinical_date', doc: "Date cliniquement pertinente" },
  { name: 'code', kind: 'coding', doc: "Code clinique (LOINC, CIM-10, SNOMED)" },
];

/** Paramètres de contrôle du résultat, non filtrants. */
export const RESULT_PARAMS: readonly SearchParamDef[] = [
  { name: '_count', kind: 'special', doc: "Nombre de résultats par page (max 200)" },
  { name: '_offset', kind: 'special', doc: "Décalage de pagination" },
  { name: '_sort', kind: 'special', doc: "Tri : `date`, `-date`, `_lastUpdated`, `-_lastUpdated`" },
];

/**
 * Paramètres FHIR volontairement NON supportés, avec la raison.
 *
 * Les nommer explicitement vaut mieux que de laisser le client découvrir
 * l'absence par un résultat faux. Le message d'erreur cite cette raison.
 */
export const UNSUPPORTED_PARAMS: Readonly<Record<string, string>> = {
  _include: "inclusion de ressources liées — prévu en phase 3 (partage)",
  _revinclude: "inclusion inverse — prévu en phase 3 (partage)",
  _has: "recherche inverse chaînée — non prévu",
  _text: "recherche plein texte narratif — non prévu",
  _content: "recherche plein texte sur le contenu — non prévu",
  _filter: "langage de filtre FHIR — non prévu",
  _summary: "projection partielle — non prévu, renvoyer la ressource entière est plus sûr",
  _elements: "projection partielle — non prévu, renvoyer la ressource entière est plus sûr",
};

const BY_NAME = new Map<string, SearchParamDef>(
  [...COMMON_SEARCH_PARAMS, ...RESULT_PARAMS].map((p) => [p.name, p]),
);

export function lookup(name: string): SearchParamDef | undefined {
  return BY_NAME.get(name);
}

export function isResultParam(name: string): boolean {
  return RESULT_PARAMS.some((p) => p.name === name);
}

/** Liste lisible des paramètres filtrants, pour les messages d'erreur. */
export function supportedNames(): string[] {
  return [...COMMON_SEARCH_PARAMS, ...RESULT_PARAMS].map((p) => p.name).sort();
}

// ---------------------------------------------------------------------------
// Préfixes de comparaison sur les dates
// ---------------------------------------------------------------------------

/**
 * FHIR encode l'opérateur dans la valeur : `date=ge2024-01-01`.
 *
 * `sa` (starts-after), `eb` (ends-before) et `ap` (approximately) ne sont pas
 * supportés : les deux premiers n'ont de sens que sur des périodes, le
 * troisième est délibérément flou dans la norme — son comportement dépend de
 * l'implémentation. Un opérateur dont le sens varie d'un serveur à l'autre n'a
 * pas sa place dans un dossier médical.
 */
export type DateOperator = 'eq' | 'ne' | 'gt' | 'lt' | 'gte' | 'lte';

/**
 * Prefixe FHIR -> nom d operateur. Ce sont des NOMS, pas des symboles SQL :
 * la traduction en operateur reel appartient a la couche de persistance, pas
 * a la validation metier.
 */
export const DATE_PREFIXES: Readonly<Record<string, DateOperator>> = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  lt: 'lt',
  ge: 'gte',
  le: 'lte',
};

export const REFUSED_DATE_PREFIXES: Readonly<Record<string, string>> = {
  sa: "`sa` (starts-after) ne s'applique qu'aux périodes",
  eb: "`eb` (ends-before) ne s'applique qu'aux périodes",
  ap: "`ap` (approximately) a un sens variable selon les serveurs",
};

export interface ParsedDate {
  readonly op: DateOperator;
  readonly value: string;
}

/**
 * Découpe `ge2024-01-01` en opérateur et valeur.
 * Sans préfixe, l'égalité est implicite (comportement normatif FHIR).
 */
export function parseDateValue(raw: string): ParsedDate | { readonly error: string } {
  const prefix = raw.slice(0, 2);

  if (prefix in REFUSED_DATE_PREFIXES) {
    return { error: `Préfixe de date « ${prefix} » non supporté : ${REFUSED_DATE_PREFIXES[prefix]}.` };
  }
  if (prefix in DATE_PREFIXES) {
    const value = raw.slice(2);
    if (!value) return { error: `Préfixe « ${prefix} » sans valeur de date.` };
    return { op: DATE_PREFIXES[prefix]!, value };
  }
  return { op: 'eq', value: raw };
}

/**
 * Normalise une référence FHIR.
 *
 * Un client peut écrire `patient=Patient/abc` ou `patient=abc` — la norme
 * admet les deux. On stocke la forme longue, donc on complète la forme courte.
 */
export function normalizeReference(raw: string, targetType = 'Patient'): string {
  return raw.includes('/') ? raw : `${targetType}/${raw}`;
}
