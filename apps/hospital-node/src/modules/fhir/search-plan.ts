/**
 * Traduction d'un plan de recherche FHIR en conditions Drizzle.
 *
 * Fichier volontairement sans décorateur ni injection : il ne contient que
 * des fonctions pures, donc Node peut l'exécuter directement et les tests
 * tournent sans build ni base de données.
 */
import { and, eq, gt, gte, lt, lte, ne, inArray, desc, asc, sql, type SQL } from 'drizzle-orm';
import type { Filter, SearchPlan } from '@dmpn/fhir-domain';
import { fhirResource } from '../../db/schema.ts';

/**
 * Colonnes logiques du plan → colonnes réelles.
 *
 * C'est le SEUL endroit où un nom de paramètre FHIR devient une colonne. Le
 * type de la table rend l'association vérifiable par le compilateur : une
 * colonne renommée dans `schema.ts` casse ici, pas en production.
 */
const COLUMNS = {
  id: fhirResource.id,
  status: fhirResource.status,
  patientRef: fhirResource.patientRef,
  encounterRef: fhirResource.encounterRef,
  clinicalDate: fhirResource.clinicalDate,
  lastUpdated: fhirResource.lastUpdated,
} as const;

export const RESOURCE_COLUMNS = {
  id: fhirResource.id,
  resourceType: fhirResource.resourceType,
  versionId: fhirResource.versionId,
  lastUpdated: fhirResource.lastUpdated,
  content: fhirResource.content,
} as const;

export function toConditions(plan: SearchPlan): SQL | undefined {
  const conditions: (SQL | undefined)[] = [
    eq(fhirResource.resourceType, plan.resourceType),
    // Appliqué systématiquement : une ressource supprimée logiquement ne doit
    // jamais apparaître dans un résultat de recherche.
    eq(fhirResource.deleted, false),
  ];

  for (const filter of plan.filters) {
    conditions.push(toCondition(filter));
  }

  return and(...conditions);
}

function toCondition(filter: Filter): SQL | undefined {
  switch (filter.kind) {
    case 'token': {
      const col = COLUMNS[filter.column];
      return filter.values.length === 1
        ? eq(col, filter.values[0]!)
        : inArray(col, filter.values);
    }

    case 'reference':
      return eq(COLUMNS[filter.column], filter.value);

    case 'date': {
      const col = COLUMNS[filter.column];
      const value = sql`${filter.value}::timestamptz`;
      switch (filter.op) {
        case 'eq':
          return eq(col, value);
        case 'ne':
          return ne(col, value);
        case 'gt':
          return gt(col, value);
        case 'lt':
          return lt(col, value);
        case 'gte':
          return gte(col, value);
        case 'lte':
          return lte(col, value);
      }
      return undefined;
    }

    case 'coding': {
      // Containment JSONB : couvert par l'index GIN `jsonb_path_ops`.
      // Drizzle n'a pas d'opérateur `@>` dédié, mais l'échappatoire `sql` reste
      // paramétrée — la valeur ne rejoint jamais le texte de la requête.
      const probe = {
        code: { coding: [filter.system ? { system: filter.system, code: filter.code } : { code: filter.code }] },
      };
      return sql`${fhirResource.content} @> ${JSON.stringify(probe)}::jsonb`;
    }
  }
}

export function toOrderBy(sort: SearchPlan['sort']): SQL {
  switch (sort) {
    case 'date-asc':
      return sql`${asc(fhirResource.clinicalDate)} NULLS LAST`;
    case 'date-desc':
      return sql`${desc(fhirResource.clinicalDate)} NULLS LAST`;
    case 'updated-asc':
      return sql`${asc(fhirResource.lastUpdated)}`;
    case 'updated-desc':
      return sql`${desc(fhirResource.lastUpdated)}`;
  }
}

