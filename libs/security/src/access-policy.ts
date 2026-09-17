/**
 * Décision d'accès à une donnée clinique — moteur ABAC.
 *
 * Le rôle seul ne décide de rien. « Médecin » n'est pas une autorisation :
 * un médecin n'a pas à consulter le dossier d'un patient qu'il ne soigne pas.
 * La question réelle est la conjonction de quatre attributs :
 *
 *   1. habilitation  — le rôle permet-il ce type d'accès ?
 *   2. relation      — existe-t-il une prise en charge liant soignant et patient ?
 *   3. consentement  — le patient s'est-il opposé au partage ?
 *   4. sensibilité   — la donnée relève-t-elle d'un cloisonnement renforcé ?
 *
 * Toute décision est explicite et motivée : un refus sans motif intelligible
 * est un refus que les équipes contourneront.
 */

export type Role =
  | 'physician'
  | 'nurse'
  | 'midwife'
  | 'pharmacist'
  | 'lab-technician'
  | 'admin-clerk'
  | 'identity-officer'
  /**
   * Le NŒUD lui-même, quand il publie ses pointeurs vers l'index national.
   *
   * Ce n'est pas une personne : aucun soignant ne porte ce rôle. Il désigne le
   * processus de synchronisation d'un établissement, et ne donne accès à
   * AUCUNE donnée clinique — seulement au dépôt de pointeurs.
   *
   * Rôle distinct plutôt que réutilisation d'`admin-clerk` : un jeton volé au
   * publieur ne doit pas ouvrir le registre d'identité, et un jeton d'accueil
   * ne doit pas pouvoir écrire dans le registre national de documents.
   */
  | 'node-publisher';

export type Action = 'read' | 'write' | 'search' | 'export';

/**
 * Niveau de confidentialité, aligné sur le ValueSet FHIR `Confidentiality`.
 * `restricted` couvre les données à cloisonnement renforcé : sérologie VIH,
 * psychiatrie, IVG, addictologie, génétique.
 */
export type Confidentiality = 'normal' | 'restricted' | 'very-restricted';

export interface Subject {
  readonly practitionerId: string;
  readonly organizationId: string;
  readonly roles: readonly Role[];
}

export interface ResourceContext {
  readonly patientNpi: string;
  readonly confidentiality: Confidentiality;
  /** Établissement détenteur de la donnée. */
  readonly ownerOrg: string;
}

export interface CareContext {
  /**
   * Une prise en charge (`Encounter`) est active entre ce soignant — ou son
   * service — et ce patient.
   */
  readonly hasActiveEncounter: boolean;
  /**
   * Le patient s'est explicitement opposé au partage de son dossier avec cet
   * établissement. L'opposition prime sur la relation de soin.
   */
  readonly patientObjected: boolean;
  /**
   * Le patient a désigné nommément ce praticien (médecin traitant, spécialiste
   * suivi au long cours). Ouvre l'accès même hors prise en charge active.
   */
  readonly designatedByPatient: boolean;
  /**
   * Le praticien a participé à une venue CLOSE récemment (fenêtre définie en
   * base, 30 jours par défaut).
   *
   * Pourquoi cette notion existe : couper l'accès à la seconde où la venue est
   * close rendrait impossible de rédiger le courrier de sortie, de recevoir un
   * résultat de laboratoire tardif ou de répondre au patient qui rappelle le
   * lendemain. Surtout, les équipes cesseraient de clore les venues pour
   * conserver l'accès — l'hôpital perdrait la vision de ses lits occupés en
   * plus de sa traçabilité. Une règle qu'on contourne est pire qu'absente.
   *
   * L'accès est accordé, mais le motif le dit explicitement : il apparaît tel
   * quel dans le journal d'audit.
   */
  readonly recentlyDischarged?: boolean | undefined;
}

/** Bris de glace : accès forcé en situation d'urgence vitale. */
export interface BreakGlass {
  readonly invoked: boolean;
  /** Justification libre saisie par le soignant. Obligatoire, non vide. */
  readonly reason: string;
}

export type Decision =
  | { readonly effect: 'permit'; readonly reason: string }
  | { readonly effect: 'permit-break-glass'; readonly reason: string }
  | { readonly effect: 'deny'; readonly reason: string };

const WRITE_ROLES: ReadonlySet<Role> = new Set<Role>([
  'physician',
  'nurse',
  'midwife',
]);

const CLINICAL_ROLES: ReadonlySet<Role> = new Set<Role>([
  'physician',
  'nurse',
  'midwife',
  'pharmacist',
  'lab-technician',
]);

/**
 * Rôles autorisés à lever le cloisonnement des données très sensibles.
 * Volontairement restreint : une infirmière de service de chirurgie n'a pas
 * à voir une prise en charge psychiatrique sans lien avec le soin en cours.
 */
const RESTRICTED_ROLES: ReadonlySet<Role> = new Set<Role>(['physician', 'midwife']);

export interface AccessRequest {
  readonly subject: Subject;
  readonly action: Action;
  readonly resource: ResourceContext;
  readonly care: CareContext;
  readonly breakGlass?: BreakGlass;
}

/**
 * Évalue une demande d'accès. Fonction pure : aucune E/S, donc entièrement
 * testable et rejouable a posteriori sur les journaux d'audit — on peut
 * reconstituer pourquoi un accès a été accordé il y a deux ans.
 */
export function evaluate(req: AccessRequest): Decision {
  const { subject, action, resource, care, breakGlass } = req;

  // --- 1. Habilitation ---------------------------------------------------
  const hasClinicalRole = subject.roles.some((r) => CLINICAL_ROLES.has(r));
  if (!hasClinicalRole) {
    // L'agent d'accueil gère l'identité et l'administratif, jamais le clinique.
    if (subject.roles.includes('admin-clerk') && action === 'read') {
      return resource.confidentiality === 'normal'
        ? { effect: 'permit', reason: 'Accès administratif à une donnée non sensible' }
        : { effect: 'deny', reason: 'Rôle administratif : donnée clinique sensible hors périmètre' };
    }
    return { effect: 'deny', reason: 'Aucun rôle clinique habilitant' };
  }

  if ((action === 'write' || action === 'export') && !subject.roles.some((r) => WRITE_ROLES.has(r))) {
    return { effect: 'deny', reason: `Rôle non habilité à l'action « ${action} »` };
  }

  // --- 2. Opposition du patient -----------------------------------------
  // Évaluée avant la relation de soin : une opposition explicite prime sur
  // une prise en charge en cours. Seul le bris de glace peut la surmonter.
  if (care.patientObjected && !breakGlass?.invoked) {
    return { effect: 'deny', reason: 'Opposition du patient au partage de son dossier' };
  }

  // --- 3. Relation de soin ----------------------------------------------
  const hasCareRelationship =
    care.hasActiveEncounter || care.designatedByPatient || care.recentlyDischarged === true;

  if (!hasCareRelationship && !breakGlass?.invoked) {
    return {
      effect: 'deny',
      reason: 'Aucune prise en charge en cours ni désignation par le patient',
    };
  }

  // --- 4. Cloisonnement des données sensibles ---------------------------
  if (resource.confidentiality === 'very-restricted') {
    const mayLift = subject.roles.some((r) => RESTRICTED_ROLES.has(r));
    if (!mayLift && !breakGlass?.invoked) {
      return {
        effect: 'deny',
        reason: 'Donnée à cloisonnement renforcé : rôle insuffisant',
      };
    }
  }

  // --- 5. Bris de glace -------------------------------------------------
  if (breakGlass?.invoked) {
    // Une justification vide vide le dispositif de son sens : elle rend la
    // revue a posteriori impossible et transforme le bris de glace en
    // contournement de routine.
    if (breakGlass.reason.trim().length < 10) {
      return { effect: 'deny', reason: 'Bris de glace : justification absente ou insuffisante' };
    }
    return {
      effect: 'permit-break-glass',
      reason: `Bris de glace invoqué : ${breakGlass.reason.trim()}`,
    };
  }

  // Le motif est ordonné du plus fort au plus faible : une prise en charge en
  // cours prime sur une désignation, qui prime sur une sortie récente.
  const reason = care.hasActiveEncounter
    ? 'Prise en charge en cours'
    : care.designatedByPatient
      ? 'Praticien désigné par le patient'
      : 'Suites d’une prise en charge récemment close';

  return { effect: 'permit', reason };
}

/**
 * Un accès inter-établissement ajoute une contrainte : l'établissement
 * demandeur doit être distinct du détenteur, et la traçabilité est doublée
 * (journalisée chez le demandeur ET chez le détenteur).
 */
export function isCrossOrganization(req: AccessRequest): boolean {
  return req.subject.organizationId !== req.resource.ownerOrg;
}
