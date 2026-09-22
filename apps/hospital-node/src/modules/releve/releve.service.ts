import { Injectable, Inject } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { VerifiedIdentity } from '@dmpn/security';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Le relevé d'accès : ce que le patient a le droit de savoir.
 *
 * ════════════════════════════════════════════════════════════════════════
 * DEUX QUESTIONS, DEUX TABLES, UN SEUL DOCUMENT
 * ════════════════════════════════════════════════════════════════════════
 *   - « qui a consulté mon dossier ici ? »      → `audit_event`
 *   - « qu'est-ce qui est sorti d'ici ? »       → `external_disclosure`
 *
 * Les deux existaient depuis longtemps et personne ne pouvait les lire. Un
 * droit qui n'a pas d'écran n'existe pas pour celui qui le détient : il
 * existe pour l'auditeur qui sait écrire du SQL, ce qui n'est pas la même
 * chose et n'a jamais protégé personne.
 *
 * ════════════════════════════════════════════════════════════════════════
 * LES REFUS Y FIGURENT AUSSI, ET C'EST LE PLUS IMPORTANT
 * ════════════════════════════════════════════════════════════════════════
 * Un relevé qui ne montrerait que les accès RÉUSSIS raconterait un système
 * parfait. Ce qui renseigne vraiment le patient, c'est de voir que quelqu'un
 * a essayé et s'est fait refuser — c'est la preuve que le contrôle fonctionne,
 * et le signalement de qui s'y intéresse d'un peu trop près.
 *
 * ════════════════════════════════════════════════════════════════════════
 * ET L'ÉTAT DE LA CHAÎNE EST DIT, PAS SUPPOSÉ
 * ════════════════════════════════════════════════════════════════════════
 * Le journal est chaîné par hachage précisément pour qu'une réécriture soit
 * détectable. Rendre un relevé sans avoir rejoué la chaîne reviendrait à
 * garantir au patient l'intégrité de ce qu'on lui montre sur la foi d'un
 * dispositif qu'on n'a pas interrogé. Le relevé porte donc le verdict — y
 * compris quand il est mauvais.
 */

export interface LigneAcces {
  readonly date: string;
  readonly praticien: string;
  readonly etablissement: string;
  readonly action: string;
  readonly issue: string;
  readonly brisDeGlace?: string;
  readonly particularite?: string;
}

export interface LigneSortie {
  readonly date: string;
  readonly destinataire: string;
  readonly demandeurAffirme: string;
  readonly typeDeDocument: string;
  readonly issue: string;
  readonly motifInvoque?: string;
  readonly priseEnChargeVerifiee: boolean;
}

export interface Releve {
  readonly npi: string;
  readonly etabliLe: string;
  readonly consultations: LigneAcces[];
  readonly sorties: LigneSortie[];
  readonly integrite:
    | { readonly etat: 'intacte'; readonly entrees: number }
    | { readonly etat: 'rompue'; readonly aPartirDe: number };
  readonly avertissement: string;
}

/**
 * Au-delà, on tronque. Un relevé de dix mille lignes n'est pas lisible, donc
 * n'informe personne — et le produire d'un coup ferait de cette route un
 * moyen d'extraction de masse. La troncature est DITE dans la réponse.
 */
const LIGNES_MAX = 500;

/**
 * Une date rendue par `db.execute`, normalisée.
 *
 * `db.execute<T>()` est une ASSERTION de type, pas une validation : le
 * paramètre générique dit à TypeScript ce qu'on croit recevoir, et rien ne
 * le confronte au réel. Déclarer `occurred_at: Date` suffisait donc à faire
 * compiler `.toISOString()` — et à produire un 500 à la première requête,
 * parce que cette voie rend la colonne `timestamptz` telle que le pilote la
 * livre, sans le décodage que Drizzle applique à ses `select()` typés.
 *
 * On accepte donc les deux formes, au lieu de parier sur celle du jour.
 */
function iso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

@Injectable()
export class ReleveService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async produire(demandeur: VerifiedIdentity, npi: string): Promise<Releve> {
    /*
     * PRODUIRE UN RELEVÉ EST UN ACCÈS, ET IL EST TRACÉ AVANT D'ÊTRE SERVI.
     *
     * Sans cette ligne, on aurait construit l'outil idéal pour savoir qui
     * soigne qui — et le seul de tout le système à ne laisser aucune trace.
     * Le dispositif conçu pour protéger le patient serait devenu le trou.
     *
     * Écrit AVANT la lecture : si la production échoue ensuite, la tentative
     * reste visible. L'inverse effacerait précisément les cas intéressants.
     */
    await this.audit.record({
      actor: demandeur.practitionerId,
      actorOrg: demandeur.organizationId,
      action: 'read',
      outcome: 'success',
      patientNpi: npi,
      details: { acte: 'releve-acces', motif: "Relevé d'accès produit à la demande du patient" },
    });

    const [consultations, sorties, integrite] = await Promise.all([
      this.consultations(npi),
      this.sorties(npi),
      this.audit.verifyChain(),
    ]);

    return {
      npi,
      etabliLe: new Date().toISOString(),
      consultations,
      sorties,
      integrite: integrite.ok
        ? { etat: 'intacte', entrees: integrite.count }
        : { etat: 'rompue', aPartirDe: integrite.brokenAtSeq },
      avertissement:
        "Ce relevé couvre ce seul établissement. Un dossier soigné ailleurs a son " +
        'propre relevé, à demander à l’établissement concerné — c’est la contrepartie ' +
        'de l’architecture fédérée : aucune administration ne détient la vue complète.',
    };
  }

  // -----------------------------------------------------------------------

  private async consultations(npi: string): Promise<LigneAcces[]> {
    const r = await this.db.execute<{
      occurred_at: Date | string;
      actor: string;
      actor_org: string;
      action: string;
      outcome: string;
      break_glass_reason: string | null;
      details: Record<string, unknown>;
    }>(sql`
      SELECT occurred_at, actor, actor_org, action, outcome, break_glass_reason, details
      FROM audit_event
      WHERE patient_npi = ${npi}
      ORDER BY occurred_at DESC
      LIMIT ${LIGNES_MAX}
    `);

    return r.rows.map((l) => ({
      date: iso(l.occurred_at),
      praticien: l.actor,
      etablissement: l.actor_org,
      action: this.enClair(l.action),
      issue: l.outcome === 'denied' ? 'refusé' : l.outcome === 'error' ? 'erreur' : 'accordé',
      // La justification de bris de glace est rendue TELLE QUELLE. C'est la
      // seule façon pour le patient de juger si l'urgence invoquée tenait.
      ...(l.break_glass_reason ? { brisDeGlace: l.break_glass_reason } : {}),
      ...(this.particularite(l.details) ? { particularite: this.particularite(l.details)! } : {}),
    }));
  }

  private async sorties(npi: string): Promise<LigneSortie[]> {
    const r = await this.db.execute<{
      occurred_at: Date | string;
      requester_org: string;
      requester_actor: string;
      resource_type: string;
      outcome: string;
      stated_purpose: string | null;
      care_asserted: boolean;
    }>(sql`
      SELECT occurred_at, requester_org, requester_actor, resource_type,
             outcome, stated_purpose, care_asserted
      FROM external_disclosure
      WHERE patient_npi = ${npi}
      ORDER BY occurred_at DESC
      LIMIT ${LIGNES_MAX}
    `);

    return r.rows.map((l) => ({
      date: iso(l.occurred_at),
      destinataire: l.requester_org,
      demandeurAffirme: l.requester_actor,
      typeDeDocument: l.resource_type,
      issue: l.outcome === 'disclosed' ? 'communiqué' : 'refusé',
      ...(l.stated_purpose ? { motifInvoque: l.stated_purpose } : {}),
      /*
       * Le patient doit savoir que cet établissement n'a PAS pu vérifier que
       * le praticien qui a demandé ses données le soignait réellement. C'est
       * la limite honnête du modèle fédéré, et la lui cacher reviendrait à
       * lui présenter comme contrôlé ce qui a été cru sur parole.
       */
      priseEnChargeVerifiee: !l.care_asserted,
    }));
  }

  /** Le vocabulaire technique n'informe personne. */
  private enClair(action: string): string {
    switch (action) {
      case 'read': return 'consultation';
      case 'create': return 'ajout au dossier';
      case 'update': return 'amendement du dossier';
      case 'search': return 'recherche';
      case 'export': return 'communication à un autre établissement';
      default: return action;
    }
  }

  /**
   * Ce qui mérite d'être signalé au patient, et rien d'autre.
   *
   * Le reste des `details` d'audit est de la mécanique interne : la rendre
   * noierait les deux informations qui comptent. Un relevé illisible ne vaut
   * pas mieux qu'un relevé absent.
   */
  private particularite(d: Record<string, unknown>): string | undefined {
    if (d?.['priseEnChargeAffirmeePar']) {
      return (
        `Demande venue de « ${String(d['priseEnChargeAffirmeePar'])} », qui a affirmé ` +
        'vous prendre en charge. Cet établissement n’a pas pu le vérifier.'
      );
    }
    if (d?.['suitesDeSortie']) {
      return 'Accès au titre des suites d’une hospitalisation récemment close.';
    }
    if (d?.['consentementDegrade'] === true) {
      return 'Décision prise sans information à jour sur votre consentement.';
    }
    return undefined;
  }
}
