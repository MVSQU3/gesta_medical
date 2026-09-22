import { Injectable, Inject } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Role, VerifiedIdentity } from '@dmpn/security';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { ClinicalAccessService } from '../access/clinical-access.service.js';
import { orgLocale } from './org-locale.js';

/**
 * Le CÔTÉ QUI DONNE : servir à un établissement tiers un document qu'il a
 * repéré dans le registre national.
 *
 * ════════════════════════════════════════════════════════════════════════
 * LA MÊME PORTE QUE POUR LES MÉDECINS DE LA MAISON
 * ════════════════════════════════════════════════════════════════════════
 * La décision passe par `ClinicalAccessService`, celui-là même qui protège
 * `/fhir` et `/parcours`. Il n'existe pas de « canal inter-établissement »
 * avec ses propres règles : ce serait une porte dérobée, qu'on appellerait
 * fédération.
 *
 * Conséquence directe, et voulue : un document à cloisonnement renforcé
 * (`very-restricted`) continue d'exiger un bris de glace justifié, exactement
 * comme localement. Aucune ligne n'a été écrite pour cela — c'est la
 * politique existante qui s'applique, et c'est la preuve que la porte est
 * bien la même.
 */

/** Affirmation du nœud demandeur sur le praticien pour qui il agit. */
export interface AssertionDemandeur {
  readonly practitionerId?: string;
  readonly roles?: string[];
  readonly motif?: string;
  readonly brisDeGlace?: string;
}

export type Issue =
  | { readonly type: 'introuvable' }
  | { readonly type: 'refuse'; readonly motif: string }
  | {
      readonly type: 'communique';
      readonly resource: Record<string, unknown>;
      readonly brisDeGlace: boolean;
    };

const ROLES_CONNUS: ReadonlySet<string> = new Set<Role>([
  'physician', 'nurse', 'midwife', 'pharmacist', 'lab-technician',
]);

@Injectable()
export class PartageService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly acces: ClinicalAccessService,
  ) {}

  async servir(
    demandeurOrg: string,
    npi: string,
    resourceType: string,
    resourceId: string,
    assertion: AssertionDemandeur,
  ): Promise<Issue> {
    const acteur = (assertion.practitionerId ?? '').trim();

    /*
     * Les rôles sont AFFIRMÉS, mais ils ne sont pas libres : un rôle inconnu
     * de la politique ne doit pas traverser silencieusement jusqu'à
     * `evaluate`, où il serait simplement « non habilitant ». On le refuse
     * ici, avec un message qui le nomme — un nœud mal configuré doit
     * l'apprendre, pas recevoir un 403 générique.
     */
    const roles = (assertion.roles ?? []).filter((r) => ROLES_CONNUS.has(r)) as Role[];

    if (!acteur || roles.length === 0) {
      return this.consigner(demandeurOrg, acteur || '(non affirmé)', resourceType, resourceId, null, {
        type: 'refuse',
        motif:
          "Le nœud demandeur doit affirmer QUI demande et à quel titre : " +
          "« practitionerId » et au moins un rôle clinique connu. Sans nom, " +
          "la trace ne vaut rien, et c'est elle qui tient lieu de garantie ici.",
      }, assertion.motif);
    }

    // -- Le patient est-il connu ici, et cette ressource est-elle la sienne ?
    const cible = await this.localiser(npi, resourceType, resourceId);

    /*
     * MÊME RÉPONSE POUR TROIS SITUATIONS DIFFÉRENTES.
     *
     * « patient inconnu ici », « ressource inexistante » et « ressource qui
     * appartient à quelqu'un d'autre » renvoient un 404 identique.
     *
     * Les distinguer serait plus aimable et ferait de cette route un oracle :
     * en variant le NPI, un nœud apprendrait qui est passé par cet hôpital —
     * c'est-à-dire reconstituerait le registre national à l'envers, sans
     * jamais accéder à un seul document. Et l'appariement libre d'un NPI
     * autorisé avec un identifiant de ressource arbitraire permettrait de
     * confirmer l'existence de dossiers tiers.
     *
     * Le silence est ici la réponse motivée : le demandeur ne peut réclamer
     * QUE ce que le registre national lui a déjà désigné.
     */
    if (!cible) return { type: 'introuvable' };

    // -- La décision, par la porte commune ---------------------------------
    const identiteAffirmee: VerifiedIdentity = {
      subjectId: `${demandeurOrg}:${acteur}`,
      practitionerId: acteur,
      organizationId: demandeurOrg,
      roles,
      expiresAt: new Date(),
    };

    const r = await this.acces.authorize({
      identity: identiteAffirmee,
      patientRef: cible.patientRef,
      action: 'read',
      auditAction: 'export',
      confidentiality: cible.confidentiality,
      // Le détenteur, c'est nous. La politique compare `ownerOrg` à
      // l'établissement du demandeur : le renseigner à tort avec l'organisation
      // du demandeur effacerait le fait que la donnée sort de la maison.
      ownerOrg: orgLocale(),
      resourceId,
      assertedByOrg: demandeurOrg,
      ...(assertion.brisDeGlace ? { breakGlassReason: assertion.brisDeGlace } : {}),
    });

    if (r.decision.effect === 'deny') {
      return this.consigner(demandeurOrg, acteur, resourceType, resourceId, cible.npi, {
        type: 'refuse',
        motif: r.decision.reason,
      }, assertion.motif);
    }

    return this.consigner(demandeurOrg, acteur, resourceType, resourceId, cible.npi, {
      type: 'communique',
      resource: cible.content,
      brisDeGlace: r.decision.effect === 'permit-break-glass',
    }, assertion.motif);
  }

  // -----------------------------------------------------------------------

  /**
   * Retrouve la ressource ET vérifie qu'elle appartient bien au patient dont
   * le NPI est présenté.
   *
   * Les deux conditions sont dans la MÊME requête, à dessein : les séparer
   * laisserait une fenêtre où l'on répond sur la ressource avant d'avoir
   * confirmé le patient, et c'est exactement le genre d'écart qui finit par
   * être réordonné par un refactoring.
   */
  private async localiser(
    npi: string,
    resourceType: string,
    resourceId: string,
  ): Promise<{
    patientRef: string;
    npi: string;
    content: Record<string, unknown>;
    confidentiality: 'normal' | 'restricted' | 'very-restricted';
  } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(resourceId)) return null;

    const rows = await this.db.execute<{
      patient_ref: string;
      npi: string;
      content: Record<string, unknown>;
      confidentiality: string;
    }>(sql`
      SELECT fr.patient_ref,
             lp.npi,
             fr.content,
             COALESCE(fr.content #>> '{meta,security,0,code}', 'normal') AS confidentiality
      FROM fhir_resource fr
      JOIN local_patient lp
        ON 'Patient/' || lp.patient_resource_id::text = fr.patient_ref
      WHERE fr.id = ${resourceId}::uuid
        AND fr.resource_type = ${resourceType}
        AND fr.deleted = false
        AND lp.npi = ${npi}
      LIMIT 1
    `);

    const row = rows.rows[0];
    if (!row) return null;

    const conf = ['normal', 'restricted', 'very-restricted'].includes(row.confidentiality)
      ? (row.confidentiality as 'normal' | 'restricted' | 'very-restricted')
      : 'normal';

    return { patientRef: row.patient_ref, npi: row.npi, content: row.content, confidentiality: conf };
  }

  /**
   * Inscrit la communication — ou son refus — au registre des sorties.
   *
   * Écrit APRÈS la décision et AVANT la réponse. Un refus se consigne autant
   * qu'un accord : sans lui, on ne voit ni les tentatives répétées, ni un
   * nœud qui sonde le réseau pour cartographier les dossiers.
   */
  private async consigner(
    org: string,
    acteur: string,
    resourceType: string,
    resourceId: string,
    npi: string | null,
    issue: Issue,
    motif: string | undefined,
  ): Promise<Issue> {
    const outcome = issue.type === 'communique' ? 'disclosed' : 'denied';
    const raison = issue.type === 'communique' ? 'Document communiqué' : (issue as { motif: string }).motif;

    await this.db.execute(sql`
      INSERT INTO external_disclosure
        (requester_org, requester_actor, resource_id, resource_type,
         patient_npi, outcome, reason, stated_purpose, care_asserted)
      VALUES (${org}, ${acteur}, ${resourceId}::uuid, ${resourceType},
              ${npi}, ${outcome}, ${raison.slice(0, 500)},
              ${motif?.slice(0, 500) ?? null}, true)
    `);

    return issue;
  }
}
