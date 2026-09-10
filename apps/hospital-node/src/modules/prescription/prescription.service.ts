import { Injectable, Inject } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import {
  checkAllergies,
  type CrossReactivityRule,
  type PatientAllergy,
  type PrescribedMedication,
  type SafetyCheck,
} from '@dmpn/clinical-safety';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import {
  fhirResource,
  medication as medicationTable,
  allergyCrossReactivity,
  prescriptionOverride,
} from '../../db/schema.js';
import { FhirRepository, type WriteContext } from '../fhir/fhir.repository.js';

/**
 * Prescription médicamenteuse, avec contrôle d'allergie.
 *
 * Le contrôle lui-même est une fonction pure vivant dans
 * `@dmpn/clinical-safety` : ce service ne fait que rassembler les données et
 * appliquer la décision. Cette séparation n'est pas cosmétique — elle permet
 * de rejouer le contrôle a posteriori sur un dossier contesté et de
 * reconstituer exactement ce que le système avait affiché au prescripteur.
 */

/** Système de codage ATC dans les ressources FHIR. */
const ATC_SYSTEM = 'http://www.whocc.no/atc';

export interface PrescriptionRequest {
  readonly patientRef: string;
  readonly medicationCode: string;
  readonly dosage: string;
  readonly encounterRef?: string | undefined;
  /**
   * Justification du passage outre. Requise dès qu'une alerte bloquante
   * est présente — et substantielle, comme pour le bris de glace : une
   * justification vide vide le dispositif de son sens.
   */
  readonly overrideJustification?: string | undefined;
}

export type PrescriptionOutcome =
  | { readonly kind: 'created'; readonly resourceId: string; readonly safety: SafetyCheck }
  /** Alerte bloquante non levée : rien n'est écrit tant que le prescripteur n'a pas tranché. */
  | { readonly kind: 'blocked'; readonly safety: SafetyCheck }
  | { readonly kind: 'unknown-medication' };

@Injectable()
export class PrescriptionService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly fhir: FhirRepository,
  ) {}

  /**
   * Contrôle sans prescrire.
   *
   * Permet à l'interface d'afficher l'alerte AVANT que le prescripteur ait
   * fini de saisir la posologie. Une alerte qui n'arrive qu'à la validation
   * finale arrive trop tard : la décision est déjà prise dans la tête du
   * médecin, et l'alerte ne fait plus que l'agacer.
   */
  async check(patientRef: string, medicationCode: string): Promise<SafetyCheck | null> {
    const med = await this.findMedication(medicationCode);
    if (!med) return null;

    const [allergies, rules] = await Promise.all([
      this.patientAllergies(patientRef),
      this.crossReactivityFor(med.atcCode),
    ]);

    return checkAllergies(med, allergies, rules);
  }

  async prescribe(
    request: PrescriptionRequest,
    ctx: WriteContext,
  ): Promise<PrescriptionOutcome> {
    const med = await this.findMedication(request.medicationCode);
    if (!med) return { kind: 'unknown-medication' };

    const [allergies, rules] = await Promise.all([
      this.patientAllergies(request.patientRef),
      this.crossReactivityFor(med.atcCode),
    ]);

    const safety = checkAllergies(med, allergies, rules);

    // Rien n'est écrit tant que le prescripteur n'a pas levé l'alerte.
    // Créer d'abord puis annuler laisserait une prescription dangereuse
    // exister, ne serait-ce qu'un instant — et l'historique en garderait
    // trace comme d'un acte réel.
    const justification = request.overrideJustification?.trim() ?? '';
    if (safety.blocked && justification.length < 10) {
      return { kind: 'blocked', safety };
    }

    const resource = this.toMedicationRequest(med, request, ctx);
    const created = await this.fhir.create('MedicationRequest', resource, ctx);

    // On journalise dès qu'une alerte a été PRÉSENTÉE, pas seulement quand
    // elle bloquait : c'est ce qui permet de mesurer la fatigue d'alerte.
    // Un fort taux de passage outre sur des alertes non bloquantes accuse
    // les règles, pas les prescripteurs.
    if (safety.alerts.length > 0) {
      await this.db.insert(prescriptionOverride).values({
        prescriber: ctx.actor,
        prescriberOrg: ctx.organizationId,
        patientNpi: ctx.patientNpi ?? null,
        resourceId: created.id,
        medicationCode: med.code,
        alerts: safety.alerts,
        // La contrainte en base exige 10 caractères. Quand l'alerte
        // n'était pas bloquante, aucune justification n'est demandée au
        // prescripteur : on consigne le fait, pas une phrase inventée.
        justification:
          justification.length >= 10
            ? justification
            : 'Alerte non bloquante, présentée au prescripteur sans demande de justification.',
      });
    }

    return { kind: 'created', resourceId: created.id, safety };
  }

  // -----------------------------------------------------------------------

  private async findMedication(code: string): Promise<PrescribedMedication | null> {
    const rows = await this.db
      .select({
        code: medicationTable.code,
        label: medicationTable.label,
        atcCode: medicationTable.atcCode,
      })
      .from(medicationTable)
      .where(and(eq(medicationTable.code, code), eq(medicationTable.active, true)))
      .limit(1);

    return rows[0] ?? null;
  }

  /**
   * Allergies du patient, lues depuis ses ressources FHIR.
   *
   * Une allergie sans code ATC est IGNORÉE et non traitée comme une
   * correspondance : un allergène sans code ne peut être rapproché
   * d'aucun médicament, et le laisser passer comme préfixe vide ferait
   * correspondre tout le formulaire (cf. test dédié dans clinical-safety).
   */
  private async patientAllergies(patientRef: string): Promise<PatientAllergy[]> {
    const rows = await this.db
      .select({ content: fhirResource.content })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.resourceType, 'AllergyIntolerance'),
          eq(fhirResource.patientRef, patientRef),
          eq(fhirResource.deleted, false),
        ),
      );

    const allergies: PatientAllergy[] = [];

    for (const row of rows) {
      const c = row.content;
      const codings = readArray(c, ['code', 'coding']);
      const atc = codings.find((x) => x?.system === ATC_SYSTEM)?.code;
      if (typeof atc !== 'string' || atc.length === 0) continue;

      allergies.push({
        atcCode: atc,
        label:
          readString(c, ['code', 'text']) ??
          (codings.find((x) => x?.system === ATC_SYSTEM)?.display as string | undefined) ??
          atc,
        criticality: normalizeCriticality(readString(c, ['criticality'])),
        verificationStatus: normalizeStatus(
          readArray(c, ['verificationStatus', 'coding'])[0]?.code as string | undefined,
        ),
      });
    }

    return allergies;
  }

  /**
   * Règles de croisement susceptibles de concerner ce médicament.
   *
   * On filtre en base sur le préfixe réactif plutôt que de tout charger :
   * la table grandira avec le temps, et ce contrôle est sur le chemin de
   * chaque prescription.
   */
  private async crossReactivityFor(atcCode: string): Promise<CrossReactivityRule[]> {
    const rows = await this.db
      .select({
        allergenAtc: allergyCrossReactivity.allergenAtc,
        reactiveAtc: allergyCrossReactivity.reactiveAtc,
        likelihood: allergyCrossReactivity.likelihood,
        rationale: allergyCrossReactivity.rationale,
        validatedBy: allergyCrossReactivity.validatedBy,
      })
      .from(allergyCrossReactivity)
      // Le code du médicament DOIT commencer par le préfixe réactif de la
      // règle. La comparaison est faite dans ce sens — et non l'inverse —
      // parce que la règle porte un préfixe de classe (`J01D`) et le
      // médicament un code complet (`J01DD04`).
      .where(sql`${atcCode} LIKE ${allergyCrossReactivity.reactiveAtc} || '%'`);

    return rows.map((r) => ({
      allergenAtc: r.allergenAtc,
      reactiveAtc: r.reactiveAtc,
      likelihood: r.likelihood as CrossReactivityRule['likelihood'],
      rationale: r.rationale,
      validated: r.validatedBy !== null,
    }));
  }

  private toMedicationRequest(
    med: PrescribedMedication,
    request: PrescriptionRequest,
    ctx: WriteContext,
  ): Record<string, unknown> {
    return {
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      subject: { reference: request.patientRef },
      ...(request.encounterRef ? { encounter: { reference: request.encounterRef } } : {}),
      authoredOn: new Date().toISOString(),
      // Imputabilité : sans prescripteur nommé, une ordonnance n'a aucune
      // valeur probante.
      requester: { reference: `Practitioner/${ctx.actor}` },
      medicationCodeableConcept: {
        coding: [
          { system: ATC_SYSTEM, code: med.atcCode, display: med.label },
          { system: 'urn:dmpn:formulaire', code: med.code, display: med.label },
        ],
        text: med.label,
      },
      dosageInstruction: [{ text: request.dosage }],
    };
  }
}

// ---------------------------------------------------------------------------

function readString(obj: unknown, path: readonly string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === 'string' ? cur : undefined;
}

function readArray(
  obj: unknown,
  path: readonly string[],
): Array<Record<string, unknown> | undefined> {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return [];
    cur = (cur as Record<string, unknown>)[key];
  }
  return Array.isArray(cur) ? (cur as Array<Record<string, unknown>>) : [];
}

/**
 * Une criticité absente ou inconnue devient `unable-to-assess`, jamais
 * `low` : « on ne sait pas » n'est pas « ce n'est pas grave ».
 */
function normalizeCriticality(value: string | undefined): PatientAllergy['criticality'] {
  return value === 'high' || value === 'low' ? value : 'unable-to-assess';
}

/**
 * Un statut absent devient `unconfirmed`, jamais `refuted` : en cas de doute
 * l'allergie doit alerter, pas disparaître.
 */
function normalizeStatus(value: string | undefined): PatientAllergy['verificationStatus'] {
  switch (value) {
    case 'confirmed':
    case 'presumed':
    case 'refuted':
    case 'entered-in-error':
    case 'unconfirmed':
      return value;
    default:
      return 'unconfirmed';
  }
}
