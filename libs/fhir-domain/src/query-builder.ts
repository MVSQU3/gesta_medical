/**
 * Validation d'une recherche FHIR, et traduction en plan de requête.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE MODULE NE PRODUIT PLUS DE SQL.
 * ────────────────────────────────────────────────────────────────────────
 * Il valide les paramètres reçus et rend un PLAN structuré : quels filtres,
 * sur quelles colonnes logiques, avec quels opérateurs. C'est le dépôt qui
 * traduit ce plan en requête, via Drizzle.
 *
 * Pourquoi ce découpage :
 *
 *   - la validation FHIR (paramètres supportés, préfixes de date, refus
 *     explicites) est de la logique métier, testable sans base ;
 *   - la construction de la requête est de l'infrastructure, et Drizzle la
 *     paramètre correctement par construction.
 *
 * Auparavant ce fichier concaténait des fragments SQL. C'était correct, mais
 * la sûreté reposait sur la discipline du relecteur : un `${}` mal placé
 * suffisait à ouvrir une injection. Ici, aucune valeur client ne peut plus
 * atteindre du texte SQL, parce que ce module n'en écrit plus.
 */

import {
  lookup,
  isResultParam,
  supportedNames,
  parseDateValue,
  normalizeReference,
  UNSUPPORTED_PARAMS,
  type DateOperator,
} from './search-params.ts';

export interface QueryIssue {
  readonly severity: 'error';
  readonly code: string;
  readonly diagnostics: string;
}

/** Colonnes logiques interrogeables. Le dépôt les relie aux colonnes réelles. */
export type FilterColumn = 'id' | 'status' | 'patientRef' | 'encounterRef' | 'clinicalDate' | 'lastUpdated';

export type Filter =
  /** Égalité sur une valeur parmi N (le « ou » de FHIR, séparé par virgules). */
  | { readonly kind: 'token'; readonly column: FilterColumn; readonly values: string[] }
  | { readonly kind: 'reference'; readonly column: FilterColumn; readonly value: string }
  | {
      readonly kind: 'date';
      readonly column: FilterColumn;
      readonly op: DateOperator;
      readonly value: string;
    }
  /** Recherche par code clinique, résolue en containment JSONB par le dépôt. */
  | { readonly kind: 'coding'; readonly system?: string | undefined; readonly code: string };

export type SortOrder = 'date-asc' | 'date-desc' | 'updated-asc' | 'updated-desc';

export interface SearchPlan {
  readonly resourceType: string;
  readonly filters: readonly Filter[];
  readonly limit: number;
  readonly offset: number;
  readonly sort: SortOrder;
}

export type BuildResult =
  | { readonly ok: true; readonly plan: SearchPlan }
  | { readonly ok: false; readonly issues: QueryIssue[] };

/** Plafond dur de pagination : protège la base d'une requête ruineuse. */
const MAX_COUNT = 200;
const DEFAULT_COUNT = 50;

const SORT_MAP: Readonly<Record<string, SortOrder>> = {
  date: 'date-asc',
  '-date': 'date-desc',
  _lastUpdated: 'updated-asc',
  '-_lastUpdated': 'updated-desc',
};

/** Nom FHIR du paramètre → colonne logique. Liste blanche, jamais l'entrée client. */
const COLUMN_OF: Readonly<Record<string, FilterColumn>> = {
  _id: 'id',
  _lastUpdated: 'lastUpdated',
  patient: 'patientRef',
  subject: 'patientRef',
  encounter: 'encounterRef',
  status: 'status',
  date: 'clinicalDate',
};

export function buildSearchQuery(
  resourceType: string,
  params: Readonly<Record<string, string[]>>,
): BuildResult {
  const issues: QueryIssue[] = [];
  const filters: Filter[] = [];

  let limit = DEFAULT_COUNT;
  let offset = 0;
  let sort: SortOrder = 'date-desc';

  for (const [rawName, rawValues] of Object.entries(params)) {
    // Les modificateurs (`code:below`, `name:exact`) ne sont pas supportés.
    // On les détecte pour produire un message utile plutôt qu'un « paramètre
    // inconnu » qui laisserait croire à une faute de frappe.
    const [name, modifier] = rawName.split(':', 2);
    if (!name) continue;

    if (modifier) {
      issues.push({
        severity: 'error',
        code: 'not-supported',
        diagnostics: `Le modificateur « :${modifier} » sur « ${name} » n'est pas supporté.`,
      });
      continue;
    }

    if (name in UNSUPPORTED_PARAMS) {
      issues.push({
        severity: 'error',
        code: 'not-supported',
        diagnostics: `Le paramètre « ${name} » n'est pas supporté : ${UNSUPPORTED_PARAMS[name]}.`,
      });
      continue;
    }

    // Chaînage : `subject.name=Kouassi`. Message dédié, car c'est l'erreur
    // la plus probable d'un intégrateur habitué à un serveur complet.
    if (name.includes('.')) {
      issues.push({
        severity: 'error',
        code: 'not-supported',
        diagnostics: `La recherche chaînée « ${name} » n'est pas supportée. Faites deux requêtes.`,
      });
      continue;
    }

    const def = lookup(name);
    if (!def) {
      issues.push({
        severity: 'error',
        code: 'not-supported',
        diagnostics:
          `Paramètre de recherche inconnu : « ${name} ». ` +
          `Supportés : ${supportedNames().join(', ')}.`,
      });
      continue;
    }

    const first = rawValues[0];
    if (first === undefined || first === '') {
      issues.push({
        severity: 'error',
        code: 'invalid',
        diagnostics: `Le paramètre « ${name} » est vide.`,
      });
      continue;
    }

    // ---- Paramètres de contrôle du résultat ----
    if (isResultParam(name)) {
      if (name === '_count') {
        const n = Number(first);
        if (!Number.isInteger(n) || n < 1) {
          issues.push({ severity: 'error', code: 'invalid', diagnostics: '_count doit être un entier positif.' });
          continue;
        }
        // On plafonne silencieusement plutôt que de refuser : un client qui
        // demande 10 000 résultats veut « beaucoup », pas une erreur.
        limit = Math.min(n, MAX_COUNT);
      } else if (name === '_offset') {
        const n = Number(first);
        if (!Number.isInteger(n) || n < 0) {
          issues.push({ severity: 'error', code: 'invalid', diagnostics: '_offset doit être un entier positif ou nul.' });
          continue;
        }
        offset = n;
      } else if (name === '_sort') {
        const mapped = SORT_MAP[first];
        if (!mapped) {
          issues.push({
            severity: 'error',
            code: 'not-supported',
            diagnostics: `Tri « ${first} » non supporté. Valeurs admises : ${Object.keys(SORT_MAP).join(', ')}.`,
          });
          continue;
        }
        sort = mapped;
      }
      continue;
    }

    // ---- Paramètres filtrants ----
    const column = COLUMN_OF[name];

    switch (def.kind) {
      case 'token': {
        if (!column) break;
        // Plusieurs valeurs séparées par une virgule = OU logique (normatif FHIR).
        const values = first.split(',').filter(Boolean);
        if (values.length > 0) filters.push({ kind: 'token', column, values });
        break;
      }

      case 'reference': {
        if (!column) break;
        filters.push({ kind: 'reference', column, value: normalizeReference(first) });
        break;
      }

      case 'date': {
        if (!column) break;
        const parsed = parseDateValue(first);
        if ('error' in parsed) {
          issues.push({ severity: 'error', code: 'not-supported', diagnostics: parsed.error });
          continue;
        }
        filters.push({ kind: 'date', column, op: parsed.op, value: parsed.value });
        break;
      }

      case 'coding': {
        // Accepte `1234-5` ou `http://loinc.org|1234-5`.
        const [maybeSystem, maybeCode] = first.includes('|')
          ? first.split('|', 2)
          : [undefined, first];
        filters.push({ kind: 'coding', system: maybeSystem, code: maybeCode ?? first });
        break;
      }

      case 'special':
        break;
    }
  }

  if (issues.length > 0) return { ok: false, issues };

  return { ok: true, plan: { resourceType, filters, limit, offset, sort } };
}
