import { Injectable, Inject, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { VerifiedIdentity } from '@dmpn/security';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { ClinicalAccessService } from '../access/clinical-access.service.js';

/**
 * Le CÔTÉ QUI DEMANDE : aller chercher, chez un confrère, le document que le
 * registre national a désigné.
 *
 * ════════════════════════════════════════════════════════════════════════
 * CE SERVICE PORTE L'INTÉGRITÉ DE TOUT LE MODÈLE
 * ════════════════════════════════════════════════════════════════════════
 * L'établissement d'en face ne peut pas vérifier que notre praticien soigne
 * vraiment ce patient : la venue est ICI, et l'architecture fédérée garantit
 * qu'il ne la verra jamais. Il nous croit.
 *
 * Donc **ce nœud n'affirme que ce qu'il a lui-même constaté.** Avant tout
 * appel sortant, la relation de soin est évaluée LOCALEMENT, par le même
 * `ClinicalAccessService` qui garde `/fhir`. Si le praticien n'a pas le droit
 * de lire le dossier de ce patient ici, rien ne part.
 *
 * C'est la contrepartie exacte de la confiance qu'on demande aux autres. Un
 * nœud qui relaierait sans vérifier transformerait la fédération en passoire,
 * et le ferait sans qu'aucun contrôle national puisse s'en apercevoir —
 * puisque le national ne voit ni les venues, ni les demandes de contenu.
 *
 * ════════════════════════════════════════════════════════════════════════
 * ON NE VA PAS CHERCHER PLUS QUE CE QUI A ÉTÉ DÉSIGNÉ
 * ════════════════════════════════════════════════════════════════════════
 * La demande porte sur UN document, par son identifiant — celui-là même que
 * le pointeur national a publié. Pas de recherche libre chez le confrère :
 * cela ouvrirait l'exploration de tout son dossier bien au-delà de ce que le
 * registre a signalé.
 */

/** Durée au-delà de laquelle on renonce. Un confrère lent ne bloque pas un soin. */
const DELAI_MS = 20_000;

export interface Pointeur extends Record<string, unknown> {
  ownerOrg: string;
  resourceId: string;
  resourceType: string;
  fhirEndpoint: string | null;
  detenteurActif: boolean | null;
}

export type Recuperation =
  | { readonly type: 'refuse-localement'; readonly motif: string }
  | { readonly type: 'injoignable'; readonly motif: string }
  | { readonly type: 'refuse-par-le-detenteur'; readonly detenteur: string; readonly motif: string }
  | {
      readonly type: 'obtenu';
      readonly detenteur: string;
      readonly resource: Record<string, unknown>;
      readonly brisDeGlace: boolean;
    };

@Injectable()
export class RecuperationService {
  private readonly log = new Logger('Recuperation');

  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly acces: ClinicalAccessService,
  ) {}

  /** Le registre national : où sont les dossiers de ce patient ? */
  async pointeurs(npi: string): Promise<{ total: number; documents: Pointeur[] } | null> {
    const base = process.env['DMPN_NATIONAL_URL'];
    const jeton = process.env['DMPN_NODE_TOKEN'];
    if (!base || !jeton) return null;

    try {
      const r = await fetch(`${base}/registre/patients/${encodeURIComponent(npi)}/documents`, {
        headers: { Authorization: `Bearer ${jeton}` },
        signal: AbortSignal.timeout(DELAI_MS),
      });
      if (!r.ok) return null;
      const j = (await r.json()) as { total?: number; documents?: Pointeur[] };
      return { total: j.total ?? 0, documents: j.documents ?? [] };
    } catch (err) {
      // Le national injoignable n'est PAS une erreur : en connectivité
      // intermittente c'est l'état normal. Le praticien soigne avec ce qu'il a.
      this.log.warn(`Registre national injoignable : ${String(err)}`);
      return null;
    }
  }

  async recuperer(
    identity: VerifiedIdentity,
    npi: string,
    pointeur: Pointeur,
    motif: string,
    brisDeGlace?: string,
  ): Promise<Recuperation> {
    // ── 1. LE CONTRÔLE LOCAL, QUI EST LE VRAI ──────────────────────────────
    const patientRef = await this.patientRefLocal(npi);
    if (!patientRef) {
      return {
        type: 'refuse-localement',
        motif:
          `Le patient « ${npi} » n'est pas connu de cet établissement. On ne va pas ` +
          "chercher ailleurs le dossier de quelqu'un qu'on ne soigne pas : c'est " +
          "l'admission qui ouvre ce droit, et elle laisse une trace ici.",
      };
    }

    const local = await this.acces.authorize({
      identity,
      patientRef,
      action: 'read',
      auditAction: 'read',
      // Le contrôle local porte sur le DROIT DE DEMANDER, pas sur la nature du
      // document distant : nous ne la connaissons pas — c'est précisément ce
      // que le masquage garantit. Le cloisonnement du document, lui, sera
      // appliqué par le détenteur, qui seul sait de quoi il s'agit.
      confidentiality: 'normal',
      resourceId: pointeur.resourceId,
      ...(brisDeGlace ? { breakGlassReason: brisDeGlace } : {}),
    });

    if (local.decision.effect === 'deny') {
      // Le refus vient d'ICI, et le message le dit. Renvoyer un message qui
      // laisserait croire que le confrère a refusé enverrait le praticien
      // réclamer au mauvais endroit.
      return {
        type: 'refuse-localement',
        motif: `Refus de cet établissement, avant tout envoi : ${local.decision.reason}`,
      };
    }

    // ── 2. L'APPEL SORTANT ─────────────────────────────────────────────────
    /*
     * L'ADRESSE VIENT DE L'ANNUAIRE, JAMAIS DE L'APPELANT.
     *
     * Défaut corrigé avant sa première exécution : la version précédente
     * utilisait le `fhirEndpoint` présent dans le CORPS de la requête, parce
     * que le client le recopiait tel quel depuis /partage/dossier.
     *
     * C'était une falsification de requête côté serveur. Il suffisait de
     * poster un pointeur portant une adresse choisie pour faire émettre par ce
     * nœud, avec son jeton, l'identité du praticien, le NPI du patient et le
     * motif clinique — vers n'importe quel serveur. Le journal d'audit aurait
     * montré une consultation parfaitement régulière.
     *
     * L'annuaire national est la SEULE source de l'adresse d'un confrère. Un
     * pointeur présenté par l'appelant n'est qu'une désignation : il dit QUOI
     * on demande, jamais À QUI on le demande.
     *
     * Même famille que §5.9 et §5.15 : une valeur qui décide d'une action
     * SORTANTE ne se prend jamais dans l'entrée.
     */
    const officiel = await this.pointeurOfficiel(npi, pointeur);
    if (!officiel) {
      return {
        type: 'refuse-localement',
        motif:
          "Ce document n’est pas (ou n’est plus) désigné par le registre national " +
          "pour ce patient. On ne demande que ce que le registre a signalé.",
      };
    }

    const adresse = officiel.fhirEndpoint;
    if (!adresse || officiel.detenteurActif === false) {
      return {
        type: 'injoignable',
        motif:
          `L'annuaire national ne donne pas d'adresse joignable pour ` +
          `« ${officiel.ownerOrg} ». Le document existe ; il faut le demander ` +
          'par la voie administrative.',
      };
    }

    const jeton = process.env['DMPN_REQUESTER_TOKEN'];
    if (!jeton) {
      return {
        type: 'injoignable',
        motif:
          "Ce nœud n'est pas habilité à demander des documents à ses confrères " +
          '(DMPN_REQUESTER_TOKEN absent). Le registre reste consultable.',
      };
    }

    let reponse: { status: number; json: Record<string, unknown> | null };
    try {
      const r = await fetch(
        `${this.racine(adresse)}/partage/documents/` +
          `${encodeURIComponent(officiel.resourceType)}/${encodeURIComponent(officiel.resourceId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jeton}` },
          body: JSON.stringify({
            npi,
            // Ce que nous AFFIRMONS, et que nous venons de vérifier ci-dessus.
            practitionerId: identity.practitionerId,
            roles: identity.roles,
            motif,
            ...(brisDeGlace ? { brisDeGlace } : {}),
          }),
          signal: AbortSignal.timeout(DELAI_MS),
        },
      );
      reponse = { status: r.status, json: (await r.json().catch(() => null)) as Record<string, unknown> | null };
    } catch (err) {
      return {
        type: 'injoignable',
        motif: `« ${officiel.ownerOrg} » est injoignable : ${String(err)}`,
      };
    }

    if (reponse.status !== 200) {
      return {
        type: 'refuse-par-le-detenteur',
        detenteur: officiel.ownerOrg,
        motif:
          (reponse.json?.['message'] as string | undefined) ??
          `Refus du détenteur (HTTP ${reponse.status}).`,
      };
    }

    return {
      type: 'obtenu',
      detenteur: officiel.ownerOrg,
      resource: (reponse.json?.['resource'] as Record<string, unknown>) ?? {},
      brisDeGlace: reponse.json?.['brisDeGlace'] === true,
    };
  }

  // -----------------------------------------------------------------------

  /**
   * L'annuaire publie l'adresse de la base FHIR (`.../fhir`). La voie de
   * partage est un préfixe frère, pas un sous-chemin : on remonte d'un cran.
   *
   * Cette gymnastique est le signe qu'une seule adresse ne suffira pas
   * longtemps — un nœud a plusieurs points d'entrée. Quand l'annuaire en
   * publiera plusieurs, ce code disparaîtra ; en attendant il est ici, isolé
   * et nommé, plutôt que dispersé dans la construction de l'URL.
   */
  private racine(fhirEndpoint: string): string {
    return fhirEndpoint.replace(/\/fhir\/?$/, '').replace(/\/$/, '');
  }

  /**
   * Retrouve, DANS LE REGISTRE NATIONAL, le pointeur que l'appelant désigne.
   *
   * L'appelant fournit une désignation — établissement et identifiant de
   * ressource. C'est le registre qui fournit tout le reste, à commencer par
   * l'adresse. Si le pointeur n'y figure pas (révoqué, remplacé, jamais
   * publié), la demande s'arrête ici.
   */
  private async pointeurOfficiel(npi: string, demande: Pointeur): Promise<Pointeur | null> {
    const r = await this.pointeurs(npi);
    if (!r) return null;
    return (
      r.documents.find(
        (d) => d.resourceId === demande.resourceId && d.ownerOrg === demande.ownerOrg,
      ) ?? null
    );
  }

  private async patientRefLocal(npi: string): Promise<string | null> {
    const r = await this.db.execute<{ ref: string }>(sql`
      SELECT 'Patient/' || patient_resource_id::text AS ref
      FROM local_patient
      WHERE npi = ${npi} AND patient_resource_id IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1
    `);
    return r.rows[0]?.ref ?? null;
  }
}
