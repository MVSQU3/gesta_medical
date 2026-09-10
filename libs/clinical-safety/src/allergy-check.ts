/**
 * Contrôle d'allergie à la prescription.
 *
 * ────────────────────────────────────────────────────────────────────────
 * LA DÉCISION CENTRALE : GRADUER, PAS BLOQUER UNIFORMÉMENT
 * ────────────────────────────────────────────────────────────────────────
 * Deux échecs symétriques guettent ce genre de dispositif, et les deux tuent :
 *
 *   Bloquer tout. Les dossiers d'allergie sont souvent faux ou périmés —
 *   « éruption dans l'enfance » enregistrée comme allergie à la pénicilline
 *   à vie. Et il existe des situations où le médicament reste nécessaire
 *   malgré l'allergie. Un blocage qui se trompe souvent pousse à prescrire
 *   sur papier : on perd alors TOUTE la traçabilité, y compris celle des
 *   prescriptions sans danger.
 *
 *   Alerter sur tout. C'est la « fatigue d'alerte », le mode d'échec le
 *   mieux documenté des systèmes de prescription : au bout de quelques
 *   dizaines d'alertes anodines, le prescripteur clique sans lire — et la
 *   seule alerte qui comptait passe avec les autres.
 *
 * On gradue donc sur `AllergyIntolerance.criticality`, le champ FHIR qui
 * décrit le RISQUE FUTUR — et non `reaction.severity`, qui décrit la
 * gravité d'un épisode passé. Une réaction passée bénigne peut relever
 * d'une criticité haute, et l'inverse est vrai aussi.
 *
 * Fonction pure : aucune E/S, aucun décorateur. Elle est donc exécutable
 * directement par Node (cf. CLAUDE.md §5.1) et rejouable a posteriori sur
 * un dossier contesté — on peut reconstituer exactement ce que le système
 * avait affiché au prescripteur.
 */

/** Potentiel de nuisance FUTURE. Distinct de la gravité d'une réaction passée. */
export type Criticality = 'low' | 'high' | 'unable-to-assess';

export type VerificationStatus =
  | 'unconfirmed'
  | 'presumed'
  | 'confirmed'
  | 'refuted'
  | 'entered-in-error';

export interface PatientAllergy {
  /** Code ATC de l'allergène. Peut être une classe (`J01C`) ou une molécule (`J01CA04`). */
  readonly atcCode: string;
  readonly label: string;
  readonly criticality: Criticality;
  readonly verificationStatus: VerificationStatus;
}

export interface PrescribedMedication {
  readonly code: string;
  readonly label: string;
  /** Code ATC complet, niveau 5. */
  readonly atcCode: string;
}

export interface CrossReactivityRule {
  readonly allergenAtc: string;
  readonly reactiveAtc: string;
  readonly likelihood: 'high' | 'moderate' | 'low';
  readonly rationale: string;
  /** Une règle non relue par un pharmacien ne peut JAMAIS bloquer. Voir §block. */
  readonly validated: boolean;
}

export type AlertLevel = 'block' | 'warn';

/** Comment la correspondance a été établie — le prescripteur doit pouvoir juger. */
export type MatchKind = 'exact' | 'class' | 'cross-class';

export interface AllergyAlert {
  readonly level: AlertLevel;
  readonly allergyLabel: string;
  readonly allergyAtc: string;
  readonly medicationLabel: string;
  readonly medicationAtc: string;
  readonly match: MatchKind;
  readonly criticality: Criticality;
  readonly explanation: string;
}

export interface SafetyCheck {
  readonly alerts: AllergyAlert[];
  /** Au moins une alerte bloquante : la prescription exige un passage outre justifié. */
  readonly blocked: boolean;
  /**
   * Le patient n'a AUCUNE allergie enregistrée.
   *
   * ⚠ Cela ne signifie PAS « patient sans allergie ». Cela signifie « on n'a
   * jamais demandé ». Un patient admis inconscient a zéro enregistrement.
   * Présenter cette absence comme une garantie de sécurité serait un
   * mensonge dangereux — d'où ce drapeau distinct, que l'interface doit
   * afficher explicitement.
   */
  readonly allergyStatusUnknown: boolean;
}

/**
 * Statuts qui retirent une allergie du contrôle.
 *
 * `refuted` est une information POSITIVE : quelqu'un a explicitement écarté
 * cette allergie. La traiter comme un risque annulerait le travail
 * d'investigation et rajouterait du bruit. `entered-in-error` est une
 * saisie erronée, elle n'a jamais rien décrit.
 */
const IGNORED_STATUSES: ReadonlySet<VerificationStatus> = new Set<VerificationStatus>([
  'refuted',
  'entered-in-error',
]);

export function checkAllergies(
  medication: PrescribedMedication,
  allergies: readonly PatientAllergy[],
  crossRules: readonly CrossReactivityRule[] = [],
): SafetyCheck {
  const pertinentes = allergies.filter((a) => !IGNORED_STATUSES.has(a.verificationStatus));

  const alerts: AllergyAlert[] = [];

  for (const allergy of pertinentes) {
    const direct = directMatch(medication.atcCode, allergy.atcCode);
    if (direct) {
      alerts.push(buildAlert(medication, allergy, direct, blockingDirect(allergy)));
      continue;
    }

    // Croisement entre classes : invisible au préfixe ATC seul.
    const rule = crossRules.find(
      (r) =>
        startsWithAtc(allergy.atcCode, r.allergenAtc) &&
        startsWithAtc(medication.atcCode, r.reactiveAtc),
    );
    if (rule) {
      alerts.push(
        buildAlert(medication, allergy, 'cross-class', blockingCross(allergy, rule), rule),
      );
    }
  }

  // Les alertes bloquantes d'abord : dans une liste, ce qui est en haut est lu.
  alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === 'block' ? -1 : 1));

  return {
    alerts,
    blocked: alerts.some((a) => a.level === 'block'),
    allergyStatusUnknown: allergies.length === 0,
  };
}

/**
 * Correspondance directe entre le médicament et l'allergène.
 *
 * `exact` : même molécule. `class` : l'allergie est enregistrée au niveau
 * d'une classe (`J01C`, « pénicillines ») et le médicament en fait partie.
 * C'est le cas le PLUS fréquent en pratique — un patient dit « je suis
 * allergique à la pénicilline », pas « à l'amoxicilline ». Comparer les
 * codes à l'identique raterait donc la majorité des cas réels.
 */
function directMatch(medicationAtc: string, allergenAtc: string): MatchKind | null {
  if (medicationAtc === allergenAtc) return 'exact';
  if (startsWithAtc(medicationAtc, allergenAtc)) return 'class';
  return null;
}

/** Préfixe ATC, comparé en majuscules pour ne pas dépendre de la saisie. */
function startsWithAtc(code: string, prefix: string): boolean {
  if (prefix.length === 0) return false;
  return code.toUpperCase().startsWith(prefix.toUpperCase());
}

/**
 * Une correspondance directe bloque si — et seulement si — la criticité est
 * haute.
 *
 * `unable-to-assess` n'est PAS traité comme haut : c'est le statut d'une
 * allergie dont personne n'a pu évaluer le risque. Bloquer dessus
 * transformerait chaque dossier mal documenté en impasse, et c'est
 * précisément dans les dossiers mal documentés que les équipes ont le plus
 * besoin de pouvoir agir.
 */
function blockingDirect(allergy: PatientAllergy): AlertLevel {
  return allergy.criticality === 'high' ? 'block' : 'warn';
}

/**
 * Un croisement entre classes ne bloque que si la règle a été VALIDÉE par
 * un pharmacien, que le croisement est probable, et que la criticité est haute.
 *
 * ⚠ Aucune règle n'est validée aujourd'hui (`validated_by` est NULL partout
 * dans le seed). Donc aucun croisement ne bloque pour l'instant — il alerte.
 * C'est délibéré : bloquer une prescription sur une base de connaissance que
 * personne n'a relue reviendrait à faire porter à un médecin une décision
 * dont le système ne répond pas.
 */
function blockingCross(allergy: PatientAllergy, rule: CrossReactivityRule): AlertLevel {
  const bloquant =
    rule.validated && rule.likelihood === 'high' && allergy.criticality === 'high';
  return bloquant ? 'block' : 'warn';
}

function buildAlert(
  medication: PrescribedMedication,
  allergy: PatientAllergy,
  match: MatchKind,
  level: AlertLevel,
  rule?: CrossReactivityRule,
): AllergyAlert {
  return {
    level,
    allergyLabel: allergy.label,
    allergyAtc: allergy.atcCode,
    medicationLabel: medication.label,
    medicationAtc: medication.atcCode,
    match,
    criticality: allergy.criticality,
    explanation: explain(medication, allergy, match, rule),
  };
}

/**
 * Message destiné au prescripteur.
 *
 * Il doit dire POURQUOI l'alerte se déclenche, pas seulement qu'elle se
 * déclenche. Une alerte dont on ne comprend pas l'origine est une alerte
 * qu'on écarte sans réfléchir — et la fatigue d'alerte commence là.
 */
function explain(
  medication: PrescribedMedication,
  allergy: PatientAllergy,
  match: MatchKind,
  rule?: CrossReactivityRule,
): string {
  const suffixe =
    allergy.verificationStatus === 'unconfirmed' || allergy.verificationStatus === 'presumed'
      ? ` Allergie non confirmée (${allergy.verificationStatus}).`
      : '';

  switch (match) {
    case 'exact':
      return `Le patient est allergique à ${allergy.label} — c'est la molécule prescrite.${suffixe}`;
    case 'class':
      return `${medication.label} appartient à la classe ${allergy.atcCode}, à laquelle le patient est allergique (${allergy.label}).${suffixe}`;
    case 'cross-class':
      return `Réaction croisée possible entre ${allergy.label} et ${medication.label}. ${rule?.rationale ?? ''}${rule?.validated === false ? ' Règle non validée par un pharmacien.' : ''}${suffixe}`;
  }
}
