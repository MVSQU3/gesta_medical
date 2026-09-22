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
  | 'node-publisher'
  /**
   * Le NŒUD d'un AUTRE établissement, quand il vient chercher un document
   * que le registre national lui a désigné.
   *
   * Ce rôle n'ouvre rien par lui-même. Il atteste seulement que l'appelant
   * est un nœud accrédité ; la décision d'accès se prend ensuite sur les
   * qualités AFFIRMÉES du praticien pour qui il agit.
   *
   * Distinct de `node-publisher` parce que les deux jetons n'exposent pas au
   * même risque : le publieur ne peut que DÉPOSER des pointeurs, celui-ci
   * peut RAMENER du contenu clinique. Un seul rôle pour les deux ferait
   * qu'un jeton de synchronisation volé ouvre les dossiers.
   */
  | 'node-requester'
  /**
   * Le délégué à la protection des données.
   *
   * Il produit, à la demande d'un patient, le relevé de ce qui a été consulté
   * et communiqué le concernant. Ce rôle ne donne accès à AUCUN contenu
   * clinique — seulement aux traces.
   *
   * Séparé des rôles de soin, et c'est le point : un relevé d'accès révèle
   * QUI soigne une personne, donc de l'information clinique par déduction.
   * Le laisser à `admin-clerk` ou à un rôle soignant ferait de ce dispositif
   * — dont l'objet est de protéger le patient — le moyen le plus commode de
   * surveiller ses confrères et de savoir qui consulte en psychiatrie.
   *
   * Séparé d'`identity-officer` aussi : l'identitovigilance et la protection
   * des données sont deux métiers, rarement la même personne.
   */
  | 'privacy-officer';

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
  /**
   * La relation de soin n'est pas CONSTATÉE ici : elle est AFFIRMÉE par un
   * autre établissement, qui demande un document à celui-ci.
   *
   * Le détenteur ne peut pas la vérifier — la venue est chez le demandeur, et
   * l'architecture fédérée garantit qu'il ne la verra jamais. Il l'accepte
   * donc, mais elle ne vaut pas la même chose qu'une venue observable dans sa
   * propre base, et la politique doit le dire.
   */
  readonly asserted?: boolean | undefined;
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
    /*
     * UNE RELATION DE SOIN AFFIRMÉE NE LÈVE JAMAIS LE CLOISONNEMENT.
     *
     * Le rôle `physician` suffit à lever ce cloisonnement quand la prise en
     * charge est CONSTATÉE dans cette base : la relation de soin est le vrai
     * contrôle, le rôle n'en est que la qualification.
     *
     * Quand elle est seulement affirmée par un autre établissement, ce
     * contrôle n'existe plus. Le laisser passer viderait de son sens le
     * masquage national (§5.16) : l'index refuse de nommer un document
     * sensible, et il suffirait d'une déclaration non vérifiable pour
     * l'obtenir en entier. On exige donc un bris de glace — c'est-à-dire un
     * motif substantiel, nominatif, journalisé des deux côtés et revu.
     *
     * Ce n'est pas un refus : c'est l'obligation de dire pourquoi.
     */
    if (care.asserted && !breakGlass?.invoked) {
      return {
        effect: 'deny',
        reason:
          'Donnée à cloisonnement renforcé : une prise en charge affirmée par un ' +
          'autre établissement ne suffit pas. Un bris de glace motivé est requis.',
      };
    }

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
