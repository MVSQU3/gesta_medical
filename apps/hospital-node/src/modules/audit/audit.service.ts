import { Injectable, Inject } from '@nestjs/common';
import { desc, sql } from 'drizzle-orm';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { auditEvent } from '../../db/schema.js';
import { chainHash, type AuditEntry, type AuditAction, type AuditOutcome } from './chain.js';
export * from './chain.js';

/**
 * Journal d'audit à chaîne de hachage.
 *
 * Chaque entrée intègre le hachage de la précédente. Supprimer ou réécrire
 * une entrée a posteriori rompt la chaîne, et la rupture est détectable en
 * la rejouant. Combiné aux RULE qui bloquent UPDATE et DELETE, cela rend la
 * falsification du journal détectable même par un administrateur de la base.
 *
 * ────────────────────────────────────────────────────────────────────────
 * PIÈGE : une chaîne de hachage naïve se scinde en silence sous concurrence.
 * ────────────────────────────────────────────────────────────────────────
 * Deux requêtes simultanées lisent le même « dernier hachage », calculent
 * chacune leur entrée à partir de lui, et l'insèrent. La chaîne devient un
 * arbre : deux entrées revendiquent le même prédécesseur. Rien ne plante,
 * rien n'alerte — et la vérification d'intégrité échouera des mois plus tard
 * sans qu'on sache si c'est une falsification ou ce bug.
 *
 * Un `SELECT ... FOR UPDATE` sur la dernière ligne ne suffit pas : il
 * verrouille une ligne existante, il n'empêche pas une transaction
 * concurrente d'en insérer une nouvelle (lecture fantôme).
 *
 * On sérialise donc par verrou consultatif transactionnel. Le coût est réel
 * — les écritures d'audit sont sérialisées — mais l'audit est en écriture
 * peu fréquente comparé au clinique, et une chaîne d'intégrité qui n'est pas
 * garantie ne sert à rien.
 */

/** Identifiant arbitraire mais stable du verrou de la chaîne d'audit. */
const AUDIT_CHAIN_LOCK = 4_812_337;

@Injectable()
export class AuditService {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  /**
   * Écrit une entrée d'audit.
   *
   * Volontairement dans sa PROPRE transaction, pas dans celle de l'écriture
   * clinique : un accès refusé doit être tracé alors qu'aucune donnée n'a été
   * écrite, et un échec d'écriture clinique ne doit pas effacer la trace de
   * la tentative.
   */
  async record(entry: AuditEntry): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Verrou tenu jusqu'au COMMIT : toute autre écriture d'audit attend.
      await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK})`);

      const last = await tx
        .select({ hash: auditEvent.hash })
        .from(auditEvent)
        .orderBy(desc(auditEvent.seq))
        .limit(1);

      const prevHash = last[0]?.hash ?? null;

      await tx.insert(auditEvent).values({
        actor: entry.actor,
        actorOrg: entry.actorOrg,
        action: entry.action,
        patientNpi: entry.patientNpi ?? null,
        resourceId: entry.resourceId ?? null,
        outcome: entry.outcome,
        breakGlassReason: entry.breakGlassReason ?? null,
        details: entry.details ?? {},
        prevHash,
        hash: chainHash(prevHash, entry),
      });
    });
  }

  /**
   * Rejoue la chaîne et signale la première rupture.
   *
   * Destiné au contrôle périodique d'intégrité — c'est ce qui donne sa
   * valeur au dispositif : une chaîne qu'on ne vérifie jamais ne prouve rien.
   */
  async verifyChain(): Promise<{ ok: true; count: number } | { ok: false; brokenAtSeq: number }> {
    const rows = await this.db
      .select({
        seq: auditEvent.seq,
        actor: auditEvent.actor,
        actorOrg: auditEvent.actorOrg,
        action: auditEvent.action,
        patientNpi: auditEvent.patientNpi,
        resourceId: auditEvent.resourceId,
        outcome: auditEvent.outcome,
        breakGlassReason: auditEvent.breakGlassReason,
        prevHash: auditEvent.prevHash,
        hash: auditEvent.hash,
      })
      .from(auditEvent)
      .orderBy(auditEvent.seq);

    let expectedPrev: Buffer | null = null;
    for (const row of rows) {
      const linkOk =
        expectedPrev === null
          ? row.prevHash === null
          : row.prevHash !== null && row.prevHash.equals(expectedPrev);
      if (!linkOk) return { ok: false, brokenAtSeq: row.seq };

      const recomputed = chainHash(row.prevHash, {
        actor: row.actor,
        actorOrg: row.actorOrg,
        action: row.action as AuditAction,
        outcome: row.outcome as AuditOutcome,
        patientNpi: row.patientNpi ?? undefined,
        resourceId: row.resourceId ?? undefined,
        breakGlassReason: row.breakGlassReason ?? undefined,
      });
      if (!recomputed.equals(row.hash)) return { ok: false, brokenAtSeq: row.seq };

      expectedPrev = row.hash;
    }
    return { ok: true, count: rows.length };
  }
}
