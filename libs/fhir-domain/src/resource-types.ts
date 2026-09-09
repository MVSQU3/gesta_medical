/**
 * Types de ressources FHIR servis par un nœud hospitalier en phase 1.
 *
 * Liste délibérément courte. FHIR R4 définit environ 145 ressources ; en
 * servir 145 dont 130 vides ne rend service à personne et donne une fausse
 * impression de couverture. On déclare ce qui correspond à un usage clinique
 * réel de la phase 1 — admission, consultation, prescription, résultats — et
 * on refuse le reste par un 404 explicite.
 *
 * Ajouter une ressource ici est le seul geste nécessaire pour l'activer :
 * le stockage (JSONB) et la recherche (colonnes générées) sont génériques,
 * il n'y a ni table ni migration à écrire. C'est tout l'intérêt du choix de
 * persistance.
 */

export const SUPPORTED_RESOURCE_TYPES = [
  'Patient',
  'Encounter',
  'Condition',
  'Observation',
  'DiagnosticReport',
  'MedicationRequest',
  'MedicationAdministration',
  'AllergyIntolerance',
  'Immunization',
  'Procedure',
  'DocumentReference',
  'EpisodeOfCare',
] as const;

export type SupportedResourceType = (typeof SUPPORTED_RESOURCE_TYPES)[number];

const SUPPORTED = new Set<string>(SUPPORTED_RESOURCE_TYPES);

export function isSupportedResourceType(t: string): t is SupportedResourceType {
  return SUPPORTED.has(t);
}

/**
 * Structure minimale d'un OperationOutcome — la façon normative de signaler
 * une erreur en FHIR. Renvoyer du JSON d'erreur maison casserait les clients
 * FHIR, qui savent déjà lire ce format.
 */
export interface OperationOutcomeIssue {
  readonly severity: 'error' | 'warning' | 'information';
  readonly code: string;
  readonly diagnostics: string;
}

export function operationOutcome(issues: readonly OperationOutcomeIssue[]): Record<string, unknown> {
  return {
    resourceType: 'OperationOutcome',
    issue: issues.map((i) => ({
      severity: i.severity,
      code: i.code,
      diagnostics: i.diagnostics,
    })),
  };
}

/** Enveloppe `Bundle` de type `searchset`, format normatif d'un résultat de recherche. */
export function searchBundle(
  total: number,
  resources: readonly { readonly content: Record<string, unknown> }[],
): Record<string, unknown> {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total,
    entry: resources.map((r) => ({ resource: r.content })),
  };
}
