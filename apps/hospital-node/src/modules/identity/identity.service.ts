import { Injectable, Inject } from '@nestjs/common';
import { and, eq, isNull, sql, desc } from 'drizzle-orm';
import { scoreTraits, classify, MATCH_THRESHOLDS } from '@dmpn/mpi-matching';
import type { IdentityTraits } from '@dmpn/contracts';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { localPatient, fhirResource, admissionDuplicateReview } from '../../db/schema.js';

/**
 * Admission et identité locale.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CONTRAINTE FONDATRICE : l'admission ne dépend jamais du réseau.
 * ────────────────────────────────────────────────────────────────────────
 * Un dispensaire isolé doit pouvoir enregistrer un patient et le soigner.
 * Le NPI national sera attribué plus tard, quand la connectivité revient.
 * Toute la conception de ce module découle de là :
 *
 *   - `local_patient.npi` est nullable et le reste ;
 *   - le numéro de dossier vient d'une séquence locale ;
 *   - la détection de doublons tourne sur les données LOCALES, avec le même
 *     algorithme que le MPI national (`@dmpn/mpi-matching`) — deux moteurs
 *     différents produiraient des identités incohérentes entre le local et
 *     le national, ce qui est la façon classique de corrompre un MPI.
 */

export interface AdmissionRequest {
  readonly traits: IdentityTraits;
  /**
   * L'agent a vu les doublons proposés et confirme créer un nouveau dossier.
   * Sans ce drapeau, une ressemblance forte interrompt l'admission pour lui
   * montrer les candidats.
   */
  readonly confirmNew?: boolean | undefined;
}

export interface DuplicateCandidate {
  readonly localPatientId: string;
  readonly localNumber: string;
  readonly score: number;
  readonly traits: IdentityTraits;
  readonly breakdown: Readonly<Record<string, number>>;
}

export type AdmissionOutcome =
  | { readonly kind: 'created'; readonly patient: AdmittedPatient }
  /** Ressemblance forte : l'agent doit trancher avant qu'on crée quoi que ce soit. */
  | { readonly kind: 'duplicates'; readonly candidates: DuplicateCandidate[] };

export interface AdmittedPatient {
  readonly id: string;
  readonly localNumber: string;
  readonly patientResourceId: string;
  readonly npi: string | null;
  readonly npiStatus: string;
}

/**
 * Nombre de candidats pré-filtrés avant scoring.
 *
 * Le scoring est coûteux (Jaro-Winkler sur plusieurs traits) : on ne le lance
 * pas sur toute la base. L'index trigramme ramène les noms plausibles, le
 * scoring tranche parmi eux.
 */
const CANDIDATE_POOL = 40;

/**
 * Seuil de similarité trigramme pour le pré-filtrage.
 *
 * Volontairement bas : mieux vaut scorer quelques candidats de trop que rater
 * un doublon parce que le nom était mal orthographié à l'admission précédente.
 */
const TRIGRAM_THRESHOLD = 0.25;

@Injectable()
export class IdentityService {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  /**
   * Recherche au guichet.
   *
   * ⚠ Ne renvoie QUE des traits d'identité, jamais de donnée clinique.
   * C'est cette contrainte qui autorise cette route à échapper au contrôle
   * d'accès borné à un patient (cf. `DeskGuard`).
   */
  async deskSearch(query: string, limit = 20): Promise<DuplicateCandidate[]> {
    const q = query.trim();
    if (q.length < 2) return [];

    const rows = await this.db
      .select({
        id: localPatient.id,
        localNumber: localPatient.localNumber,
        familyName: localPatient.familyName,
        givenName: localPatient.givenName,
        birthDate: localPatient.birthDate,
        gender: localPatient.gender,
        motherName: localPatient.motherName,
        phone: localPatient.phone,
        similarity: sql<number>`GREATEST(
          similarity(${localPatient.familyName}, ${q}),
          similarity(COALESCE(${localPatient.givenName}, ''), ${q})
        )`,
      })
      .from(localPatient)
      .where(
        sql`GREATEST(
          similarity(${localPatient.familyName}, ${q}),
          similarity(COALESCE(${localPatient.givenName}, ''), ${q})
        ) > ${TRIGRAM_THRESHOLD}`,
      )
      .orderBy(
        desc(sql`GREATEST(
          similarity(${localPatient.familyName}, ${q}),
          similarity(COALESCE(${localPatient.givenName}, ''), ${q})
        )`),
      )
      .limit(limit);

    return rows.map((r) => ({
      localPatientId: r.id,
      localNumber: r.localNumber,
      score: Number(r.similarity),
      traits: toTraits(r),
      breakdown: {},
    }));
  }

  /**
   * Admet un patient.
   *
   * Deux temps : on cherche d'abord des doublons plausibles ; si l'agent n'a
   * pas encore tranché, on les lui renvoie SANS rien créer. Créer d'abord et
   * fusionner ensuite serait plus simple à coder et bien pire en pratique —
   * une fusion est une opération d'identitovigilance, pas un rattrapage.
   */
  async admit(request: AdmissionRequest, actor: string, organizationId: string): Promise<AdmissionOutcome> {
    const candidates = await this.findDuplicates(request.traits);

    if (!request.confirmNew && candidates.length > 0) {
      return { kind: 'duplicates', candidates };
    }

    const patient = await this.create(request.traits, actor, organizationId);

    // L'agent est passé outre des candidats : on garde la trace de ce qui lui
    // a été proposé, pour pouvoir expliquer un doublon découvert plus tard.
    if (candidates.length > 0) {
      await this.db.insert(admissionDuplicateReview).values({
        createdBy: actor,
        localPatientId: patient.id,
        candidates,
        decision: 'nouveau',
      });
    }

    return { kind: 'created', patient };
  }

  /**
   * Cherche les dossiers locaux ressemblant à ces traits.
   *
   * Deux étapes, pour la performance : pré-filtrage trigramme indexé, puis
   * scoring probabiliste sur le petit ensemble retenu.
   */
  async findDuplicates(traits: IdentityTraits): Promise<DuplicateCandidate[]> {
    const rows = await this.db
      .select({
        id: localPatient.id,
        localNumber: localPatient.localNumber,
        familyName: localPatient.familyName,
        givenName: localPatient.givenName,
        birthDate: localPatient.birthDate,
        gender: localPatient.gender,
        motherName: localPatient.motherName,
        phone: localPatient.phone,
      })
      .from(localPatient)
      .where(sql`similarity(${localPatient.familyName}, ${traits.familyName}) > ${TRIGRAM_THRESHOLD}`)
      .limit(CANDIDATE_POOL);

    const scored = rows
      .map((r) => {
        const other = toTraits(r);
        const { score, breakdown } = scoreTraits(traits, other);
        return { localPatientId: r.id, localNumber: r.localNumber, score, traits: other, breakdown };
      })
      // On ne remonte que ce qui mérite l'attention d'un humain. En dessous du
      // seuil de revue, afficher des candidats habituerait l'agent à cliquer
      // « nouveau » sans lire — et l'alerte perdrait tout effet.
      .filter((c) => c.score >= MATCH_THRESHOLDS.review)
      .sort((a, b) => b.score - a.score);

    return scored;
  }

  /**
   * Crée le dossier local ET la ressource FHIR Patient dans la MÊME transaction.
   *
   * Les deux doivent exister ensemble ou pas du tout : un dossier local sans
   * ressource FHIR ne peut porter aucun soin, une ressource FHIR sans dossier
   * local est introuvable au guichet.
   */
  private async create(
    traits: IdentityTraits,
    actor: string,
    organizationId: string,
  ): Promise<AdmittedPatient> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('dmpn.actor', ${actor}, true)`);

      const numbered = await tx.execute<{ n: string }>(
        sql`select next_local_number(${organizationId}) as n`,
      );
      const localNumber = (numbered.rows[0] as { n: string }).n;

      const patientResource = {
        resourceType: 'Patient',
        identifier: [{ system: `urn:dmpn:org:${organizationId}`, value: localNumber }],
        name: [{ family: traits.familyName, given: traits.givenName ? [traits.givenName] : [] }],
        ...(traits.birthDate ? { birthDate: traits.birthDate } : {}),
        ...(traits.gender ? { gender: traits.gender } : {}),
      };

      const inserted = await tx
        .insert(fhirResource)
        .values({
          resourceType: 'Patient',
          ownerOrg: organizationId,
          content: patientResource,
        })
        .returning({ id: fhirResource.id });

      const resourceId = inserted[0]!.id;

      // `jsonb_set` après coup : l'identifiant est généré par la base, donc
      // il ne peut être injecté dans le corps qu'une fois connu.
      await tx
        .update(fhirResource)
        .set({ content: sql`jsonb_set(${fhirResource.content}, '{id}', to_jsonb(${resourceId}::text))` })
        .where(eq(fhirResource.id, resourceId));

      const local = await tx
        .insert(localPatient)
        .values({
          localNumber,
          familyName: traits.familyName,
          givenName: traits.givenName ?? null,
          birthDate: traits.birthDate ?? null,
          gender: traits.gender ?? null,
          motherName: traits.motherName ?? null,
          phone: traits.phone ?? null,
          createdBy: actor,
          patientResourceId: resourceId,
          // Aucun NPI à ce stade : c'est le cas NORMAL, pas une anomalie.
          npi: null,
          npiStatus: 'pending',
        })
        .returning({
          id: localPatient.id,
          localNumber: localPatient.localNumber,
          npi: localPatient.npi,
          npiStatus: localPatient.npiStatus,
        });

      const row = local[0]!;
      return {
        id: row.id,
        localNumber: row.localNumber,
        patientResourceId: resourceId,
        npi: row.npi,
        npiStatus: row.npiStatus,
      };
    });
  }

  /**
   * File des dossiers en attente de rapprochement national.
   *
   * C'est la file que videra le module de synchronisation quand le réseau
   * reviendra. Elle est consultable pour que l'établissement sache combien de
   * dossiers ne sont pas encore rattachés — une file qui grossit indéfiniment
   * signale un problème de connectivité que personne ne verrait autrement.
   */
  async pendingNpiQueue(limit = 100): Promise<AdmittedPatient[]> {
    const rows = await this.db
      .select({
        id: localPatient.id,
        localNumber: localPatient.localNumber,
        patientResourceId: localPatient.patientResourceId,
        npi: localPatient.npi,
        npiStatus: localPatient.npiStatus,
      })
      .from(localPatient)
      .where(and(eq(localPatient.npiStatus, 'pending'), isNull(localPatient.npi)))
      .orderBy(localPatient.createdAt)
      .limit(limit);

    return rows.map((r) => ({
      id: r.id,
      localNumber: r.localNumber,
      patientResourceId: r.patientResourceId ?? '',
      npi: r.npi,
      npiStatus: r.npiStatus,
    }));
  }

  /**
   * Rattache un NPI à un dossier local, une fois le rapprochement national fait.
   *
   * Le NPI est aussi écrit dans les identifiants de la ressource FHIR Patient :
   * c'est là que le contrôle d'accès va le chercher pour évaluer le
   * consentement (cf. `CareContextService.findNpi`). Oublier cette écriture
   * laisserait le patient éternellement « consentement inconnu ».
   */
  async attachNpi(localPatientId: string, npi: string, actor: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('dmpn.actor', ${actor}, true)`);

      const updated = await tx
        .update(localPatient)
        .set({ npi, npiStatus: 'matched' })
        .where(eq(localPatient.id, localPatientId))
        .returning({ resourceId: localPatient.patientResourceId });

      const resourceId = updated[0]?.resourceId;
      if (!resourceId) return false;

      await tx
        .update(fhirResource)
        .set({
          content: sql`jsonb_set(
            ${fhirResource.content},
            '{identifier}',
            COALESCE(${fhirResource.content} -> 'identifier', '[]'::jsonb) ||
              jsonb_build_object('system', 'https://sante.gouv.ci/npi', 'value', ${npi}::text)
          )`,
        })
        .where(eq(fhirResource.id, resourceId));

      return true;
    });
  }
}

interface TraitRow {
  familyName: string;
  givenName: string | null;
  birthDate: string | null;
  gender: string | null;
  motherName: string | null;
  phone: string | null;
}

/**
 * Projette une ligne en traits d identite.
 *
 * Les champs absents sont OMIS, jamais mis a null ou chaine vide : le moteur
 * de rapprochement ignore un trait absent, mais comparerait deux chaines
 * vides comme une concordance. Un patient sans telephone deviendrait alors
 * similaire a tout autre patient sans telephone.
 */
function toTraits(row: TraitRow): IdentityTraits {
  const traits: { -readonly [K in keyof IdentityTraits]: IdentityTraits[K] } = {
    familyName: row.familyName,
  };
  if (row.givenName) traits.givenName = row.givenName;
  if (row.birthDate) traits.birthDate = row.birthDate;
  if (row.gender) traits.gender = row.gender as NonNullable<IdentityTraits['gender']>;
  if (row.motherName) traits.motherName = row.motherName;
  if (row.phone) traits.phone = row.phone;
  return traits;
}

export { classify, MATCH_THRESHOLDS };
