import { Injectable, Inject } from '@nestjs/common';
import { desc, sql } from 'drizzle-orm';
import {
  chainHash,
  type AuditEntry,
  type AuditAction,
  type AuditOutcome,
} from '@dmpn/audit-chain';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { nationalAudit } from '../../db/schema.js';

/**
 * Journal national, chaîné par hachage.
 *
 * Le calcul du chaînage vient de `@dmpn/audit-chain`, partagé avec le nœud
 * hospitalier : sérialisation préfixée par longueur, `details` hors hachage.
 * Recopier ce code aurait garanti qu'une faille corrigée d'un côté survive de
 * l'autre — et il y en a déjà eu une (cf. CLAUDE.md §5.7).
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE JOURNAL EST PLUS SENSIBLE QUE CELUI DE L'HÔPITAL
 * ────────────────────────────────────────────────────────────────────────
 * L'index national ne contient aucune donnée clinique. Mais ce journal-ci
 * enregistre QUEL ÉTABLISSEMENT a demandé QUELLE identité, et quand. Le
 * recouper suffirait à reconstituer le parcours de soin d'une personne —
 * qu'elle a consulté en psychiatrie tel jour, dans telle ville.
 *
 * Autrement dit : la base ne stocke pas de clinique, mais son journal
 * d'accès en laisse deviner. C'est une donnée sensible à part entière, et
 * c'est pourquoi il est inaltérable au même titre que le reste.
 */

/** Identifiant du verrou de chaîne. Différent de celui de l'hôpital : autre base. */
const NATIONAL_CHAIN_LOCK = 7_301_559;

/**
 * Entrée du journal national.
 *
 * Volontairement distincte de l'`AuditEntry` hospitalière : ici l'acteur est
 * un ÉTABLISSEMENT, pas un praticien nommé. Réutiliser le type de l'hôpital
 * aurait obligé chaque appelant à fournir un `actor` qui n'a pas de sens à ce
 * niveau — et la tentation aurait été d'y mettre le praticien, c'est-à-dire
 * de constituer au national un fichier des mouvements de personnel.
 */
export interface NationalAuditEntry {
  readonly requesterOrg: string;
  /** Établissement détenteur de la donnée visée, quand il est connu. */
  readonly ownerOrg?: string | undefined;
  readonly action: AuditAction;
  readonly outcome: AuditOutcome;
  readonly patientNpi?: string | undefined;
  readonly breakGlassReason?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}

@Injectable()
export class NationalAuditService {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  /**
   * Écrit une entrée dans sa PROPRE transaction.
   *
   * Réservé aux événements qui n'accompagnent aucune écriture : un refus, une
   * requête malformée. Pour tout ce qui crée ou modifie une identité, utiliser
   * `recordIn` — voir l'explication là-bas, elle vaut la lecture.
   */
  async record(entry: NationalAuditEntry): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.recordIn(tx, entry);
    });
  }

  /**
   * Écrit une entrée DANS la transaction de l'appelant.
   *
   * ────────────────────────────────────────────────────────────────────────
   * ICI, CONTRAIREMENT À L'HÔPITAL, L'AUDIT EST LIÉ À L'ÉCRITURE
   * ────────────────────────────────────────────────────────────────────────
   * Le nœud hospitalier journalise dans une transaction séparée, et c'est le
   * bon choix là-bas : refuser un soin parce que l'audit est indisponible
   * serait pire que de soigner sans trace.
   *
   * L'arbitrage s'inverse au national. Créer une identité nationale sans
   * trace est inacceptable — c'est le fichier de population — et rien
   * d'urgent n'en dépend : un nœud qui échoue ici peut admettre sans NPI et
   * régulariser plus tard, c'est précisément ce que prévoit le mode hors
   * ligne. Et il peut rejouer sans risque, la clé d'idempotence l'en protège.
   *
   * Ce défaut a été rencontré pour de vrai pendant le développement : l'audit
   * a échoué après la création, l'identité est restée en base SANS trace, et
   * l'appelant a reçu une erreur lui laissant croire que rien n'avait eu lieu.
   * Lier les deux rend cet état impossible.
   */
  async recordIn(tx: Db, entry: NationalAuditEntry): Promise<void> {
    {
      // Verrou tenu jusqu'au COMMIT. Sans lui, deux écritures concurrentes
      // lisent le même « dernier hachage » et la chaîne se scinde en arbre,
      // sans erreur ni alerte (cf. CLAUDE.md §5.7).
      await tx.execute(sql`select pg_advisory_xact_lock(${NATIONAL_CHAIN_LOCK})`);

      const dernier = await tx
        .select({ hash: nationalAudit.hash })
        .from(nationalAudit)
        .orderBy(desc(nationalAudit.seq))
        .limit(1);

      const prev = dernier[0]?.hash ?? null;

      await tx.insert(nationalAudit).values({
        npi: entry.patientNpi ?? null,
        requesterOrg: entry.requesterOrg,
        ownerOrg: entry.ownerOrg ?? null,
        action: entry.action,
        outcome: entry.outcome,
        breakGlassReason: entry.breakGlassReason ?? null,
        details: entry.details ?? {},
        prevHash: prev,
        hash: chainHash(prev, canonique(entry)),
      });
    }
  }

  /**
   * Rejoue la chaîne et signale la première rupture.
   *
   * Sert à la vérification d'intégrité : une entrée supprimée ou réécrite
   * casse le chaînage à partir d'elle. Retourne le numéro de séquence fautif,
   * ou `null` si la chaîne est intacte.
   */
  async verifierIntegrite(): Promise<number | null> {
    const entrees = await this.db
      .select()
      .from(nationalAudit)
      .orderBy(nationalAudit.seq);

    let prev: Buffer | null = null;
    for (const e of entrees) {
      // On rejoue EXACTEMENT ce que `record` a haché, via la même fonction.
      const attendu = chainHash(
        prev,
        canonique({
          requesterOrg: e.requesterOrg,
          action: e.action as AuditAction,
          outcome: e.outcome as AuditOutcome,
          patientNpi: e.npi ?? undefined,
          breakGlassReason: e.breakGlassReason ?? undefined,
        }),
      );
      if (!attendu.equals(e.hash)) return e.seq;
      prev = e.hash;
    }
    return null;
  }
}

/**
 * Forme canonique de l'entrée, seule à être hachée.
 *
 * Elle existe pour une raison précise : `record` hache ce qu'il reçoit,
 * `verifierIntegrite` hache ce qu'il relit en base. Si les deux composaient
 * l'entrée chacun de leur côté, la moindre divergence ferait échouer la
 * vérification sur une chaîne pourtant intacte — et le message dirait
 * « journal falsifié », ce qui enverrait chercher très loin d'ici.
 *
 * Elle n'inclut donc QUE des champs réellement stockés dans la table. À
 * l'échelle nationale, l'acteur est l'ÉTABLISSEMENT : les nœuds appellent cet
 * index, pas les praticiens. L'identité du soignant reste dans le journal de
 * son hôpital, où elle a un sens — la faire remonter ici reviendrait à
 * constituer au national un fichier des mouvements de personnel.
 */
function canonique(entry: NationalAuditEntry): AuditEntry {
  return {
    actor: entry.requesterOrg,
    actorOrg: entry.requesterOrg,
    action: entry.action,
    outcome: entry.outcome,
    patientNpi: entry.patientNpi,
    breakGlassReason: entry.breakGlassReason,
  };
}
