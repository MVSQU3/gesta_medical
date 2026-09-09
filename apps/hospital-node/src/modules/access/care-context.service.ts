import { Injectable, Inject } from '@nestjs/common';
import { and, eq, isNull, or, lte, gt, sql } from 'drizzle-orm';
import type { CareContext } from '@dmpn/security';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { fhirResource, consentCache, consentSyncState, accessPolicySetting } from '../../db/schema.js';

/**
 * Établit le contexte de soin : ce médecin a-t-il affaire à ce patient,
 * et ce patient s'y oppose-t-il ?
 *
 * C'est la donnée d'entrée de la politique ABAC. Sans elle, un rôle
 * « médecin » suffirait à ouvrir n'importe quel dossier du pays.
 */

export interface ResolvedContext extends CareContext {
  /** NPI du patient, si le rapprochement national a déjà eu lieu. */
  readonly patientNpi?: string | undefined;
  /**
   * La décision a été prise sur une information de consentement absente ou
   * périmée. L'accès n'est pas bloqué pour autant, mais il est marqué comme
   * tel dans l'audit (cf. 003_consent_cache.sql).
   */
  /** Venue close dans la fenêtre post-sortie. Voir access-policy.ts. */
  readonly recentlyDischarged: boolean;
  readonly consentDegraded: boolean;
  /** Pourquoi la décision est dégradée — pour l'audit et la revue. */
  readonly degradedReason?: string | undefined;
}

/**
 * Au-delà de ce délai, la copie locale du consentement est jugée périmée.
 *
 * Sept jours : assez long pour couvrir une coupure réseau prolongée sans
 * dégrader tous les accès, assez court pour qu'une opposition récemment
 * exprimée finisse par être connue. Ce n'est pas un seuil technique mais un
 * arbitrage de politique de santé — il devrait être validé par la tutelle.
 */
const CONSENT_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class CareContextService {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  async resolve(
    practitionerId: string,
    organizationId: string,
    patientRef: string,
  ): Promise<ResolvedContext> {
    const npi = await this.findNpi(patientRef);

    const [encounterLink, consent] = await Promise.all([
      this.encounterLink(practitionerId, patientRef),
      npi ? this.readConsent(npi, practitionerId, organizationId) : null,
    ]);

    const { hasActiveEncounter, recentlyDischarged } = encounterLink;

    // Patient jamais rapproché au national : on ne PEUT pas connaître son
    // consentement. Ce n'est pas « aucune opposition », c'est « on ne sait
    // pas » — et la différence doit apparaître dans l'audit.
    if (!npi) {
      return {
        hasActiveEncounter,
        recentlyDischarged,
        patientObjected: false,
        designatedByPatient: false,
        consentDegraded: true,
        degradedReason: 'Patient non rapproché au NPI national : consentement inconnu.',
      };
    }

    return {
      hasActiveEncounter,
      recentlyDischarged,
      patientObjected: consent!.objected,
      designatedByPatient: consent!.designated,
      patientNpi: npi,
      consentDegraded: consent!.degraded,
      degradedReason: consent!.degradedReason,
    };
  }

  /**
   * Lien de soin entre ce praticien et ce patient, par les venues.
   *
   * Une seule requête répond aux deux questions — venue ouverte, ou venue
   * close récemment — parce qu'elle est sur le chemin critique de CHAQUE
   * lecture clinique. Deux allers-retours doubleraient la latence perçue, et
   * des équipes qui trouvent le système lent finissent par réclamer qu'on
   * désactive le contrôle d'accès.
   *
   * Le containment JSONB est couvert par l'index GIN.
   */
  private async encounterLink(
    practitionerId: string,
    patientRef: string,
  ): Promise<{ hasActiveEncounter: boolean; recentlyDischarged: boolean }> {
    const windowDays = await this.postDischargeWindowDays();

    const probe = {
      participant: [{ individual: { reference: `Practitioner/${practitionerId}` } }],
    };

    const rows = await this.db
      .select({
        open: sql<boolean>`bool_or(${fhirResource.periodEnd} IS NULL AND ${fhirResource.status} IN ('in-progress', 'arrived', 'triaged'))`,
        recent: sql<boolean>`bool_or(${fhirResource.periodEnd} IS NOT NULL AND ${fhirResource.periodEnd} > now() - make_interval(days => ${windowDays}))`,
      })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.resourceType, 'Encounter'),
          eq(fhirResource.patientRef, patientRef),
          eq(fhirResource.deleted, false),
          sql`${fhirResource.content} @> ${JSON.stringify(probe)}::jsonb`,
        ),
      );

    return {
      hasActiveEncounter: rows[0]?.open === true,
      recentlyDischarged: rows[0]?.recent === true,
    };
  }

  /**
   * Durée de la fenêtre d'accès post-sortie, lue en base.
   *
   * C'est un arbitrage clinique, pas un réglage technique : la tutelle doit
   * pouvoir l'ajuster sans livrer une nouvelle version de l'application.
   * Mise en cache en mémoire — elle change au plus quelques fois par an, et
   * la relire à chaque requête clinique serait un aller-retour gratuit.
   */
  private async postDischargeWindowDays(): Promise<number> {
    if (this.cachedWindowDays !== undefined) return this.cachedWindowDays;

    const rows = await this.db
      .select({ days: accessPolicySetting.valueDays })
      .from(accessPolicySetting)
      .where(eq(accessPolicySetting.key, 'post_discharge_access_days'))
      .limit(1);

    // Défaut prudent si le paramètre a été supprimé : zéro jour, donc aucun
    // accès post-sortie. Mieux vaut un refus explicable qu'une fenêtre
    // ouverte par accident.
    this.cachedWindowDays = rows[0]?.days ?? 0;
    return this.cachedWindowDays;
  }

  private cachedWindowDays: number | undefined;

  /** Récupère le NPI depuis les identifiants de la ressource Patient. */
  private async findNpi(patientRef: string): Promise<string | undefined> {
    const id = patientRef.startsWith('Patient/') ? patientRef.slice('Patient/'.length) : patientRef;
    if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;

    const rows = await this.db
      .select({ identifiers: sql<unknown>`${fhirResource.content} -> 'identifier'` })
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.id, id),
          eq(fhirResource.resourceType, 'Patient'),
          eq(fhirResource.deleted, false),
        ),
      )
      .limit(1);

    const identifiers = rows[0]?.identifiers;
    if (!Array.isArray(identifiers)) return undefined;

    const npiEntry = identifiers.find(
      (i: { system?: unknown; value?: unknown }) =>
        i?.system === 'https://sante.gouv.ci/npi' && typeof i?.value === 'string',
    );
    return npiEntry?.value as string | undefined;
  }

  private async readConsent(
    npi: string,
    practitionerId: string,
    organizationId: string,
  ): Promise<{
    objected: boolean;
    designated: boolean;
    degraded: boolean;
    degradedReason?: string | undefined;
  }> {
    const [state, rules] = await Promise.all([
      this.db
        .select({ lastSyncAt: consentSyncState.lastSyncAt })
        .from(consentSyncState)
        .where(eq(consentSyncState.npi, npi))
        .limit(1),
      this.db
        .select({
          kind: consentCache.kind,
          targetOrg: consentCache.targetOrg,
          targetPractitioner: consentCache.targetPractitioner,
        })
        .from(consentCache)
        .where(
          and(
            eq(consentCache.npi, npi),
            lte(consentCache.validFrom, new Date()),
            or(isNull(consentCache.validUntil), gt(consentCache.validUntil, new Date())),
          ),
        ),
    ]);

    const lastSync: Date | undefined = state[0]?.lastSyncAt;
    let degraded = false;
    let degradedReason: string | undefined;

    if (!lastSync) {
      degraded = true;
      degradedReason = 'Consentement jamais synchronisé depuis l’index national.';
    } else if (Date.now() - lastSync.getTime() > CONSENT_STALE_AFTER_MS) {
      degraded = true;
      const jours = Math.floor((Date.now() - lastSync.getTime()) / 86_400_000);
      degradedReason = `Copie locale du consentement vieille de ${jours} jours.`;
    }

    // Une opposition s'applique si elle vise tout le réseau (cible nulle) ou
    // précisément cet établissement.
    const objected = rules.some(
      (r) => r.kind === 'objection' && (r.targetOrg === null || r.targetOrg === organizationId),
    );
    const designated = rules.some(
      (r) => r.kind === 'designation' && r.targetPractitioner === practitionerId,
    );

    return { objected, designated, degraded, degradedReason };
  }
}
