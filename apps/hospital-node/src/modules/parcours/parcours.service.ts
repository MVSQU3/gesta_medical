import { Injectable, Inject } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql, desc } from 'drizzle-orm';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { fhirResource, bed, ward, bedAssignment, dischargeDisposition } from '../../db/schema.js';

/**
 * Parcours de soin : venue, lit, sortie, frise.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE QUE CE MODULE APPORTE PAR RAPPORT À L'API FHIR BRUTE
 * ────────────────────────────────────────────────────────────────────────
 * Ouvrir une venue était déjà possible via `POST /fhir/Encounter`, mais il
 * fallait fabriquer la ressource à la main ET penser à s'y désigner comme
 * participant — sans quoi l'accès restait refusé. Ici, l'intention métier
 * (« j'admets ce patient en chirurgie, lit 4 ») produit la ressource correcte.
 *
 * Surtout, la sortie fait DEUX choses que le FHIR brut ne relie pas :
 * clore la venue et libérer le lit. Les découpler garantit qu'un lit finira
 * occupé par un patient sorti depuis trois semaines.
 */

export type EncounterClass = 'IMP' | 'AMB' | 'EMER' | 'OBSENC';

export interface OuvertureVenue {
  readonly patientResourceId: string;
  /** IMP hospitalisation · AMB consultation externe · EMER urgences */
  readonly classe: EncounterClass;
  readonly motif?: string | undefined;
  /** Attribution d'un lit à l'admission. Facultative (consultation externe). */
  readonly wardCode?: string | undefined;
  readonly bedLabel?: string | undefined;
}

export interface VenueOuverte {
  readonly encounterId: string;
  readonly patientRef: string;
  readonly classe: EncounterClass;
  readonly debut: string;
  readonly lit?: { readonly ward: string; readonly label: string } | undefined;
}

export type OuvertureResultat =
  | { readonly kind: 'ouverte'; readonly venue: VenueOuverte }
  | { readonly kind: 'lit-occupe'; readonly message: string }
  | { readonly kind: 'lit-introuvable'; readonly message: string };

export type SortieResultat =
  | { readonly kind: 'close'; readonly encounterId: string; readonly fin: string; readonly litLibere: boolean }
  | { readonly kind: 'introuvable' }
  | { readonly kind: 'deja-close'; readonly fin: string }
  | { readonly kind: 'motif-inconnu'; readonly motifs: string[] };

@Injectable()
export class ParcoursService {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  /**
   * Ouvre une venue, et attribue un lit si demandé — en une transaction.
   *
   * Les deux ensemble ou aucun : une venue ouverte sans son lit laisserait le
   * service croire qu'il reste de la place, et un lit réservé sans venue
   * bloquerait une place pour personne.
   */
  async ouvrir(
    req: OuvertureVenue,
    actor: string,
    organizationId: string,
  ): Promise<OuvertureResultat> {
    let litVise: { id: string; ward: string; label: string } | undefined;

    if (req.wardCode && req.bedLabel) {
      const rows = await this.db
        .select({ id: bed.id, wardCode: ward.code, label: bed.label, status: bed.status })
        .from(bed)
        .innerJoin(ward, eq(bed.wardId, ward.id))
        .where(and(eq(ward.code, req.wardCode), eq(bed.label, req.bedLabel)))
        .limit(1);

      const trouve = rows[0];
      if (!trouve) {
        return {
          kind: 'lit-introuvable',
          message: `Lit « ${req.bedLabel} » introuvable dans le service « ${req.wardCode} ».`,
        };
      }
      if (trouve.status === 'out-of-service') {
        return { kind: 'lit-introuvable', message: `Le lit « ${req.bedLabel} » est hors service.` };
      }
      litVise = { id: trouve.id, ward: trouve.wardCode, label: trouve.label };
    }

    const encounterId = randomUUID();
    const debut = new Date().toISOString();
    const patientRef = `Patient/${req.patientResourceId}`;

    try {
      await this.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('dmpn.actor', ${actor}, true)`);

        const encounter = {
          resourceType: 'Encounter',
          id: encounterId,
          status: 'in-progress',
          class: { code: req.classe },
          subject: { reference: patientRef },
          period: { start: debut },
          // Le praticien qui ouvre la venue en est participant : c'est ce qui
          // matérialise la relation de soin, et ce que le contrôle d'accès lit.
          participant: [{ individual: { reference: `Practitioner/${actor}` } }],
          ...(req.motif ? { reasonCode: [{ text: req.motif }] } : {}),
        };

        await tx.insert(fhirResource).values({
          id: encounterId,
          resourceType: 'Encounter',
          ownerOrg: organizationId,
          content: encounter,
        });

        if (litVise) {
          // La contrainte EXCLUDE de bed_assignment refuse physiquement une
          // seconde affectation chevauchante : inutile de vérifier avant, la
          // base tranche sans condition de course.
          await tx.insert(bedAssignment).values({ encounterId, bedId: litVise.id });
          await tx.update(bed).set({ status: 'occupied' }).where(eq(bed.id, litVise.id));
        }
      });
    } catch (err) {
      // 23P01 = exclusion_violation : le lit est déjà occupé.
      //
      // PIÈGE : Drizzle enveloppe les erreurs du pilote dans un
      // `DrizzleQueryError`. Le SQLSTATE n'est donc PAS sur l'erreur reçue
      // mais sur sa `cause`. Tester seulement `err.code` laisse passer un
      // conflit de lit en 500 — une erreur métier déguisée en panne serveur.
      if (sqlState(err) === '23P01') {
        return {
          kind: 'lit-occupe',
          message: `Le lit « ${req.bedLabel} » est déjà occupé par un autre patient.`,
        };
      }
      throw err;
    }

    return {
      kind: 'ouverte',
      venue: {
        encounterId,
        patientRef,
        classe: req.classe,
        debut,
        ...(litVise ? { lit: { ward: litVise.ward, label: litVise.label } } : {}),
      },
    };
  }

  /**
   * Clôt une venue et libère le lit.
   *
   * ⚠ Clore RÉDUIT l'accès du praticien : il bascule de « prise en charge en
   * cours » vers la fenêtre post-sortie (30 jours par défaut, paramétrée en
   * base). C'est voulu — mais c'est aussi pourquoi cette fenêtre existe :
   * sans elle, personne ne clôturerait jamais une venue.
   */
  async clore(
    encounterId: string,
    motifSortie: string,
    actor: string,
  ): Promise<SortieResultat> {
    const motifs = await this.db
      .select({ code: dischargeDisposition.code })
      .from(dischargeDisposition)
      .where(eq(dischargeDisposition.active, true));

    if (!motifs.some((m) => m.code === motifSortie)) {
      return { kind: 'motif-inconnu', motifs: motifs.map((m) => m.code) };
    }

    const existant = await this.db
      .select({ content: fhirResource.content, periodEnd: fhirResource.periodEnd })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.id, encounterId),
          eq(fhirResource.resourceType, 'Encounter'),
          eq(fhirResource.deleted, false),
        ),
      )
      .limit(1);

    const venue = existant[0];
    if (!venue) return { kind: 'introuvable' };

    // Reclore une venue déjà close écraserait la date de sortie réelle — une
    // information médico-légale. On refuse plutôt que d'accepter en silence.
    if (venue.periodEnd) {
      return { kind: 'deja-close', fin: venue.periodEnd.toISOString() };
    }

    const fin = new Date().toISOString();

    const litLibere = await this.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('dmpn.actor', ${actor}, true)`);

      const contenu = venue.content as Record<string, unknown>;
      const periode = (contenu['period'] as Record<string, unknown> | undefined) ?? {};

      await tx
        .update(fhirResource)
        .set({
          content: {
            ...contenu,
            status: 'finished',
            period: { ...periode, end: fin },
            hospitalization: { dischargeDisposition: { coding: [{ code: motifSortie }] } },
          },
        })
        .where(eq(fhirResource.id, encounterId));

      // Libérer le lit dans la MÊME transaction : découpler garantirait qu'un
      // lit reste occupé par un patient sorti.
      const affectations = await tx
        .update(bedAssignment)
        .set({ endedAt: new Date() })
        .where(and(eq(bedAssignment.encounterId, encounterId), isNull(bedAssignment.endedAt)))
        .returning({ bedId: bedAssignment.bedId });

      for (const a of affectations) {
        await tx.update(bed).set({ status: 'cleaning' }).where(eq(bed.id, a.bedId));
      }
      return affectations.length > 0;
    });

    return { kind: 'close', encounterId, fin, litLibere };
  }

  /**
   * Vue « service » : qui est actuellement pris en charge, et où.
   *
   * Ne renvoie QUE de l'identité et de la logistique — nom, numéro de dossier,
   * lit. Aucun diagnostic : un tableau de service affiché dans un couloir ne
   * doit pas exposer les pathologies.
   */
  async venuesActives(organizationId: string): Promise<
    Array<{
      encounterId: string;
      patientRef: string;
      classe: string;
      debut: string | null;
      lit: string | null;
    }>
  > {
    const rows = await this.db
      .select({
        id: fhirResource.id,
        patientRef: fhirResource.patientRef,
        classe: sql<string>`${fhirResource.content} #>> '{class,code}'`,
        debut: fhirResource.clinicalDate,
        litWard: ward.code,
        litLabel: bed.label,
      })
      .from(fhirResource)
      .leftJoin(
        bedAssignment,
        and(eq(bedAssignment.encounterId, fhirResource.id), isNull(bedAssignment.endedAt)),
      )
      .leftJoin(bed, eq(bedAssignment.bedId, bed.id))
      .leftJoin(ward, eq(bed.wardId, ward.id))
      .where(
        and(
          eq(fhirResource.resourceType, 'Encounter'),
          eq(fhirResource.ownerOrg, organizationId),
          eq(fhirResource.deleted, false),
          isNull(fhirResource.periodEnd),
        ),
      )
      .orderBy(desc(fhirResource.clinicalDate))
      .limit(200);

    return rows.map((r) => ({
      encounterId: r.id,
      patientRef: r.patientRef ?? '',
      classe: r.classe ?? 'inconnu',
      debut: r.debut ? r.debut.toISOString() : null,
      lit: r.litWard && r.litLabel ? `${r.litWard} / ${r.litLabel}` : null,
    }));
  }

  /** Patient concerné par une venue. Nécessaire avant toute décision d accès. */
  async patientRefDe(encounterId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ patientRef: fhirResource.patientRef })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.id, encounterId),
          eq(fhirResource.resourceType, 'Encounter'),
          eq(fhirResource.deleted, false),
        ),
      )
      .limit(1);
    return rows[0]?.patientRef ?? undefined;
  }

  /**
   * Frise chronologique du dossier : toutes les ressources d'un patient,
   * tous types confondus, de la plus récente à la plus ancienne.
   *
   * C'est la vue qu'un praticien ouvre en premier. Elle s'appuie sur l'index
   * `(patient_ref, clinical_date DESC)` créé pour elle dans 001_fhir_core.sql.
   */
  async frise(
    patientResourceId: string,
    limit = 100,
  ): Promise<Array<{ type: string; id: string; date: string | null; resume: string }>> {
    const rows = await this.db
      .select({
        id: fhirResource.id,
        type: fhirResource.resourceType,
        date: fhirResource.clinicalDate,
        content: fhirResource.content,
      })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.patientRef, `Patient/${patientResourceId}`),
          eq(fhirResource.deleted, false),
        ),
      )
      .orderBy(desc(fhirResource.clinicalDate))
      .limit(limit);

    return rows.map((r) => ({
      type: r.type,
      id: r.id,
      date: r.date ? r.date.toISOString() : null,
      resume: resumer(r.type, r.content),
    }));
  }
}

/**
 * Extrait le code SQLSTATE d'une erreur, qu'elle vienne du pilote ou de la
 * couche Drizzle qui l'enveloppe.
 */
function sqlState(err: unknown): string | undefined {
  const direct = (err as { code?: unknown })?.code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } })?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

/**
 * Résumé lisible d'une ressource, pour la frise.
 *
 * Volontairement défensif : le contenu vient du JSONB et n'est pas garanti
 * conforme. Une frise qui plante sur une ressource mal formée cacherait tout
 * le reste du dossier — le défaut le plus dangereux possible ici.
 */
function resumer(type: string, content: Record<string, unknown>): string {
  const texte = (chemin: string[]): string | undefined => {
    let cur: unknown = content;
    for (const k of chemin) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[k];
    }
    return typeof cur === 'string' ? cur : undefined;
  };

  switch (type) {
    case 'Encounter':
      return `Venue ${texte(['class', 'code']) ?? ''}`.trim();
    case 'Observation': {
      const code = texte(['code', 'coding', '0', 'display']) ?? texte(['code', 'coding', '0', 'code']);
      const valeur = (content['valueQuantity'] as { value?: unknown; unit?: unknown } | undefined);
      return valeur?.value != null ? `${code ?? 'Mesure'} : ${valeur.value} ${valeur.unit ?? ''}`.trim() : (code ?? 'Observation');
    }
    case 'Condition':
      return texte(['code', 'coding', '0', 'display']) ?? texte(['code', 'coding', '0', 'code']) ?? 'Diagnostic';
    case 'MedicationRequest':
      return texte(['medicationCodeableConcept', 'text']) ?? 'Prescription';
    case 'DocumentReference':
      return texte(['type', 'coding', '0', 'display']) ?? 'Document';
    default:
      return type;
  }
}
