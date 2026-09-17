import { Injectable, Inject, Logger, type OnModuleInit, type OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';

/**
 * Publieur : vide `sync_outbox` vers l'index national.
 *
 * ════════════════════════════════════════════════════════════════════════
 * IL NE DOIT JAMAIS BLOQUER UN SOIN
 * ════════════════════════════════════════════════════════════════════════
 * Cette boucle vit à côté du chemin de la requête clinique, jamais dedans.
 * Si l'index national est injoignable — ce qui, en connectivité intermittente,
 * est l'état NORMAL et non l'exception — l'outbox grossit et le nœud continue
 * de soigner. C'est précisément ce pour quoi le motif outbox existe.
 *
 * ════════════════════════════════════════════════════════════════════════
 * LE MASQUAGE SE FAIT ICI, AVANT ÉMISSION
 * ════════════════════════════════════════════════════════════════════════
 * Un document à confidentialité renforcée — sérologie VIH, psychiatrie, IVG,
 * addictologie, génétique — part SANS son type. Le national apprend qu'un
 * document existe, jamais lequel.
 *
 * Masquer côté national à l'affichage aurait été plus simple, et faux : le
 * type y serait STOCKÉ. Il fuiterait au premier bug d'affichage, à la
 * première requête d'un administrateur de base, à la première sauvegarde
 * exportée. Ce que le national ne doit pas savoir ne doit jamais lui parvenir.
 */

/** Intervalle entre deux passes. */
const PERIODE_MS = Number(process.env['DMPN_SYNC_PERIODE_MS'] ?? 30_000);

/** Taille d'un lot. Bornée côté national aussi, à la même valeur. */
const TAILLE_LOT = 200;

/**
 * Au-delà, une ligne est mise de côté — jamais supprimée.
 *
 * Un message empoisonné (ressource malformée, NPI définitivement inconnu) ne
 * doit pas bloquer indéfiniment la file derrière lui. Mais le supprimer ferait
 * disparaître un pointeur sans que personne ne le sache : le document
 * existerait à l'hôpital et serait introuvable au national, pour toujours.
 * On le laisse donc en base, visible, pour qu'un humain s'en occupe.
 */
const TENTATIVES_MAX = 10;

interface LigneOutbox extends Record<string, unknown> {
  seq: number;
  resource_id: string;
  resource_type: string;
  npi: string | null;
  payload: {
    ownerOrg?: string;
    typeCode?: string | null;
    typeSystem?: string | null;
    typeDisplay?: string | null;
    confidentiality?: string;
    clinicalDate?: string;
  };
}

@Injectable()
export class SyncPublisher implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SyncPublisher');
  private minuteur: NodeJS.Timeout | null = null;
  private enCours = false;

  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  onModuleInit(): void {
    if (!process.env['DMPN_NATIONAL_URL'] || !process.env['DMPN_NODE_TOKEN']) {
      // Démarrage NORMAL sans synchronisation : un nœud doit pouvoir tourner
      // isolé, et c'est la promesse de l'architecture fédérée. On le dit une
      // fois, clairement, plutôt que d'échouer ou de se taire.
      this.log.warn(
        'Synchronisation nationale désactivée : DMPN_NATIONAL_URL ou DMPN_NODE_TOKEN absent. ' +
          "Le nœud fonctionne normalement ; l'outbox s'accumule sans être publiée.",
      );
      return;
    }
    this.minuteur = setInterval(() => void this.passe(), PERIODE_MS);
    // `unref` : ce minuteur ne doit pas empêcher le processus de s'arrêter.
    this.minuteur.unref?.();
    this.log.log(`Synchronisation activée vers ${process.env['DMPN_NATIONAL_URL']}`);
  }

  onModuleDestroy(): void {
    if (this.minuteur) clearInterval(this.minuteur);
  }

  /**
   * Une passe : lit un lot, publie, marque.
   *
   * `enCours` empêche deux passes simultanées si l'une dépasse la période —
   * sans quoi un national lent ferait republier les mêmes lignes en parallèle.
   * L'idempotence côté national l'absorberait, mais on doublerait le trafic
   * exactement quand la liaison est déjà mauvaise.
   */
  async passe(): Promise<{ publies: number; rejetes: number }> {
    if (this.enCours) return { publies: 0, rejetes: 0 };
    this.enCours = true;
    try {
      return await this.publierUnLot();
    } catch (err) {
      this.log.error(`Passe de synchronisation échouée : ${String(err)}`);
      return { publies: 0, rejetes: 0 };
    } finally {
      this.enCours = false;
    }
  }

  private async publierUnLot(): Promise<{ publies: number; rejetes: number }> {
    /*
     * Le NPI est résolu MAINTENANT, pas au moment de l'écriture.
     *
     * Une admission hors ligne n'a pas de NPI : il est attribué plus tard,
     * quand le national redevient joignable. Si l'on se fiait au NPI figé dans
     * la ligne d'outbox, tous les documents créés avant l'attribution ne
     * partiraient JAMAIS — sans erreur, sans alerte. La résolution tardive est
     * ce qui rend le mode hors ligne réellement rattrapable.
     */
    const lignes = await this.db.execute<LigneOutbox>(sql`
      SELECT o.seq, o.resource_id, o.resource_type, o.payload,
             COALESCE(o.patient_npi, lp.npi) AS npi
      FROM sync_outbox o
      LEFT JOIN fhir_resource fr ON fr.id = o.resource_id
      LEFT JOIN local_patient lp
             ON 'Patient/' || lp.patient_resource_id::text = fr.patient_ref
      WHERE o.published_at IS NULL
        AND o.attempts < ${TENTATIVES_MAX}
      ORDER BY o.seq
      LIMIT ${TAILLE_LOT}
    `);

    const aPublier = lignes.rows.filter((l) => l.npi);
    if (aPublier.length === 0) return { publies: 0, rejetes: 0 };

    // Un lot par patient : l'API nationale indexe sous un NPI donné.
    const parNpi = new Map<string, LigneOutbox[]>();
    for (const l of aPublier) {
      const liste = parNpi.get(l.npi!) ?? [];
      liste.push(l);
      parNpi.set(l.npi!, liste);
    }

    let publies = 0;
    let rejetes = 0;

    for (const [npi, groupe] of parNpi) {
      const resultat = await this.envoyer(npi, groupe);
      publies += resultat.publies;
      rejetes += resultat.rejetes;
    }

    return { publies, rejetes };
  }

  private async envoyer(
    npi: string,
    groupe: LigneOutbox[],
  ): Promise<{ publies: number; rejetes: number }> {
    const pointeurs = groupe.map((l) => this.versPointeur(l));

    let reponse: { status: number; json: { rejetes?: { resourceId: string; motif: string }[] } | null };
    try {
      const r = await fetch(`${process.env['DMPN_NATIONAL_URL']}/registre/documents`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env['DMPN_NODE_TOKEN']}`,
        },
        body: JSON.stringify({ npi, pointeurs }),
        signal: AbortSignal.timeout(20_000),
      });
      reponse = {
        status: r.status,
        json: (await r.json().catch(() => null)) as typeof reponse.json,
      };
    } catch (err) {
      // Réseau indisponible : ce n'est PAS une erreur du pointeur. On compte
      // la tentative et on réessaiera — la ligne reste en file.
      await this.marquerEchec(groupe.map((l) => l.seq), `réseau : ${String(err)}`);
      return { publies: 0, rejetes: 0 };
    }

    if (reponse.status !== 200 && reponse.status !== 207) {
      await this.marquerEchec(groupe.map((l) => l.seq), `national : HTTP ${reponse.status}`);
      return { publies: 0, rejetes: 0 };
    }

    // 207 : une partie seulement est passée. Seules les lignes acceptées sont
    // marquées publiées — marquer tout le lot ferait disparaître les rejets de
    // la file, c'est-à-dire perdre des pointeurs en croyant les avoir envoyés.
    const refuses = new Map(
      (reponse.json?.rejetes ?? []).map((x) => [x.resourceId, x.motif] as const),
    );

    const ok = groupe.filter((l) => !refuses.has(l.resource_id)).map((l) => l.seq);
    if (ok.length > 0) await this.marquerPublies(ok);

    for (const l of groupe) {
      const motif = refuses.get(l.resource_id);
      if (motif) await this.marquerEchec([l.seq], motif);
    }

    return { publies: ok.length, rejetes: refuses.size };
  }

  /**
   * Traduit une ligne d'outbox en pointeur, EN MASQUANT ce qui doit l'être.
   *
   * C'est le seul endroit où le masquage a lieu, et il a lieu avant tout
   * départ sur le réseau.
   */
  private versPointeur(l: LigneOutbox): Record<string, unknown> {
    const confidentialite = l.payload.confidentiality ?? 'normal';
    const sensible = confidentialite !== 'normal';

    return {
      resourceId: l.resource_id,
      resourceType: l.resource_type,
      // Le TYPE part uniquement pour un document ordinaire. Pour les autres,
      // le national apprend qu'un document existe, jamais lequel.
      typeCode: sensible ? null : (l.payload.typeCode ?? null),
      typeSystem: sensible ? null : (l.payload.typeSystem ?? null),
      typeDisplay: sensible ? null : (l.payload.typeDisplay ?? null),
      clinicalDate: l.payload.clinicalDate ?? new Date().toISOString(),
      confidentiality: confidentialite,
    };
  }

  private async marquerPublies(seqs: number[]): Promise<void> {
    if (seqs.length === 0) return;
    await this.db.execute(
      sql`UPDATE sync_outbox SET published_at = now(), last_error = NULL
          WHERE seq IN (${this.liste(seqs)})`,
    );
  }

  private async marquerEchec(seqs: number[], motif: string): Promise<void> {
    if (seqs.length === 0) return;
    await this.db.execute(
      sql`UPDATE sync_outbox SET attempts = attempts + 1, last_error = ${motif.slice(0, 500)}
          WHERE seq IN (${this.liste(seqs)})`,
    );
  }

  /**
   * Liste de numéros de séquence, PARAMÉTRÉE.
   *
   * Une version antérieure construisait `ARRAY[1,2,3]` par concaténation de
   * chaînes. Ces valeurs viennent de nos propres requêtes, donc le risque était
   * nul aujourd'hui — mais une construction SQL par concaténation reste une
   * construction SQL par concaténation, et c'est celle-là qui se retrouve
   * copiée un jour dans un contexte où l'entrée n'est plus la nôtre.
   */
  private liste(seqs: readonly number[]) {
    return sql.join(
      seqs.map((n) => sql`${n}`),
      sql`, `,
    );
  }
}
