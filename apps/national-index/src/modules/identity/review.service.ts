import { Injectable, Inject } from '@nestjs/common';
import { and, eq, sql, asc } from 'drizzle-orm';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import {
  patientIdentity,
  identityTraits,
  identityReview,
  identityLink,
  identityNotDuplicate,
} from '../../db/schema.js';
import { NationalAuditService } from '../audit/audit.service.js';

/**
 * Identitovigilance : résolution des doublons suspectés.
 *
 * ════════════════════════════════════════════════════════════════════════
 * UNE FUSION EST UN LIEN, JAMAIS UNE SUPPRESSION
 * ════════════════════════════════════════════════════════════════════════
 * Fusionner A dans B n'efface pas A. Cela pose un lien actif de A vers B et
 * marque A comme `merged`. Toute résolution de A suit ce lien et rend B —
 * c'est le rôle de la vue récursive `patient_effective_npi`.
 *
 * La conséquence, voulue : défusionner est possible, et se réduit à
 * désactiver le lien. Aucune donnée n'a été détruite entre-temps, donc rien
 * n'a à être reconstruit. C'est le principe 3 du projet, et il n'est pas
 * négociable : une erreur d'identitovigilance sur une population dont l'état
 * civil est incomplet est une certitude statistique, pas une hypothèse.
 */

export type ResolutionOutcome =
  | { readonly kind: 'merged'; readonly survivant: string; readonly absorbe: string }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'introuvable' }
  | { readonly kind: 'deja-resolue'; readonly status: string }
  /** Le NPI visé a lui-même été fusionné depuis l'ouverture de la revue. */
  | { readonly kind: 'cible-fusionnee'; readonly effectif: string };

export interface RevueResumee {
  readonly id: string;
  readonly candidateNpi: string;
  readonly priority: number;
  readonly createdAt: Date;
  readonly raisedBy: string;
  readonly suggestions: unknown[];
}

@Injectable()
export class ReviewService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly audit: NationalAuditService,
  ) {}

  /**
   * File d'attente, les plus urgentes d'abord.
   *
   * Triée par priorité puis par ancienneté. L'ancienneté compte autant que la
   * priorité : une revue de priorité 5 vieille de six mois signale un problème
   * d'organisation qu'un tri purement par score masquerait indéfiniment.
   */
  async enAttente(limite = 50): Promise<RevueResumee[]> {
    const rows = await this.db
      .select({
        id: identityReview.id,
        candidateNpi: identityReview.candidateNpi,
        priority: identityReview.priority,
        createdAt: identityReview.createdAt,
        raisedBy: identityReview.raisedBy,
        suggestions: identityReview.suggestions,
      })
      .from(identityReview)
      .where(eq(identityReview.status, 'pending'))
      .orderBy(asc(identityReview.priority), asc(identityReview.createdAt))
      .limit(limite);

    return rows.map((r) => ({ ...r, suggestions: r.suggestions ?? [] }));
  }

  /**
   * Fusionne le candidat dans une identité existante.
   *
   * `survivant` est choisi EXPLICITEMENT par l'agent, jamais déduit. La
   * tentation serait de garder « le plus ancien » automatiquement, mais
   * l'ancienneté ne dit pas quelle identité est la mieux documentée — et
   * c'est ce qui compte pour la suite des soins.
   */
  async fusionner(
    reviewId: string,
    survivant: string,
    agent: string,
    org: string,
    justification: string,
  ): Promise<ResolutionOutcome> {
    return this.db.transaction(async (tx) => {
      const revue = await this.charger(tx, reviewId);
      if (!revue) return { kind: 'introuvable' };
      if (revue.status !== 'pending') return { kind: 'deja-resolue', status: revue.status };

      // Le survivant a pu être fusionné ailleurs depuis l'ouverture de la
      // revue : deux agents peuvent travailler la file en même temps.
      // Fusionner vers un NPI mort enchaînerait les liens et rendrait la
      // défusion illisible.
      const effectif = await this.effectif(tx, survivant);
      if (effectif !== survivant) return { kind: 'cible-fusionnee', effectif };

      const absorbe = revue.candidateNpi;
      if (absorbe === survivant) return { kind: 'introuvable' };

      await tx.insert(identityLink).values({
        sourceNpi: absorbe,
        targetNpi: survivant,
        linkType: 'merged',
        decidedBy: agent,
        justification,
        active: true,
      });

      // `merged_into` et `status` vont ensemble : une contrainte de la base
      // impose que l'un ne puisse exister sans l'autre.
      await tx
        .update(patientIdentity)
        .set({ status: 'merged', mergedInto: survivant })
        .where(eq(patientIdentity.npi, absorbe));

      await tx
        .update(identityReview)
        .set({
          status: 'merged',
          resolvedAt: new Date(),
          resolvedBy: agent,
          resolutionNote: justification,
        })
        .where(eq(identityReview.id, reviewId));

      await this.audit.recordIn(tx, {
        requesterOrg: org,
        action: 'update',
        outcome: 'success',
        patientNpi: absorbe,
        details: { acte: 'fusion', survivant, agent, justification },
      });

      return { kind: 'merged', survivant, absorbe };
    });
  }

  /**
   * Conclut que les identités sont DISTINCTES.
   *
   * Le point essentiel est ce que cela laisse derrière : une paire enregistrée
   * comme non-doublon. Sans cette trace, la prochaine admission de l'une des
   * deux personnes rouvrirait une revue identique, puis une troisième — et
   * l'agent finirait par valider sans lire.
   *
   * C'est la fatigue d'alerte, la même que celle qui gouverne le contrôle
   * d'allergie. Un dispositif qui redemande ce qui a déjà été tranché cesse
   * d'être lu, et c'est alors qu'il laisse passer le cas qui comptait.
   */
  async rejeter(
    reviewId: string,
    agent: string,
    org: string,
    justification: string,
  ): Promise<ResolutionOutcome> {
    return this.db.transaction(async (tx) => {
      const revue = await this.charger(tx, reviewId);
      if (!revue) return { kind: 'introuvable' };
      if (revue.status !== 'pending') return { kind: 'deja-resolue', status: revue.status };

      // Chaque candidat présenté est marqué distinct du candidat retenu :
      // c'est l'ensemble de la revue qui a été examiné, pas une seule paire.
      const suggestions = Array.isArray(revue.suggestions) ? revue.suggestions : [];
      for (const s of suggestions) {
        const autre = (s as { npi?: string })?.npi;
        if (typeof autre !== 'string' || autre === revue.candidateNpi) continue;

        // Paire ordonnée : « A n'est pas B » et « B n'est pas A » sont le même
        // fait. La contrainte de la base impose cet ordre.
        const [a, b] =
          revue.candidateNpi < autre ? [revue.candidateNpi, autre] : [autre, revue.candidateNpi];

        await tx
          .insert(identityNotDuplicate)
          .values({ npiA: a, npiB: b, decidedBy: agent, justification })
          .onConflictDoNothing();
      }

      await tx
        .update(identityReview)
        .set({
          status: 'rejected',
          resolvedAt: new Date(),
          resolvedBy: agent,
          resolutionNote: justification,
        })
        .where(eq(identityReview.id, reviewId));

      await this.audit.recordIn(tx, {
        requesterOrg: org,
        action: 'update',
        outcome: 'success',
        patientNpi: revue.candidateNpi,
        details: { acte: 'rejet', paires: suggestions.length, agent, justification },
      });

      return { kind: 'rejected' };
    });
  }

  /**
   * Défusionne : désactive le lien, l'identité absorbée redevient autonome.
   *
   * Aucune donnée n'a été détruite par la fusion, donc il n'y a rien à
   * reconstruire — c'est tout l'intérêt d'avoir fusionné par un lien.
   *
   * La trace de la fusion initiale est CONSERVÉE, inactive. L'effacer
   * rendrait incompréhensibles les accès journalisés pendant la période où
   * les deux dossiers n'en faisaient qu'un.
   */
  async defusionner(
    sourceNpi: string,
    agent: string,
    org: string,
    motif: string,
  ): Promise<ResolutionOutcome> {
    return this.db.transaction(async (tx) => {
      const liens = await tx
        .select({ id: identityLink.id, target: identityLink.targetNpi })
        .from(identityLink)
        .where(
          and(
            eq(identityLink.sourceNpi, sourceNpi),
            eq(identityLink.linkType, 'merged'),
            eq(identityLink.active, true),
          ),
        )
        .limit(1);

      const lien = liens[0];
      if (!lien) return { kind: 'introuvable' };

      // La contrainte de la base exige `undone_by` ET `undo_reason` dès que
      // `active` passe à faux : on ne défait pas une fusion anonymement.
      await tx
        .update(identityLink)
        .set({ active: false, undoneBy: agent, undoneAt: new Date(), undoReason: motif })
        .where(eq(identityLink.id, lien.id));

      await tx
        .update(patientIdentity)
        .set({ status: 'provisional', mergedInto: null })
        .where(eq(patientIdentity.npi, sourceNpi));

      await this.audit.recordIn(tx, {
        requesterOrg: org,
        action: 'update',
        outcome: 'success',
        patientNpi: sourceNpi,
        details: { acte: 'defusion', ancienSurvivant: lien.target, agent, motif },
      });

      return { kind: 'merged', survivant: sourceNpi, absorbe: sourceNpi };
    });
  }

  // -----------------------------------------------------------------------

  private async charger(tx: Db, id: string) {
    const rows = await tx
      .select({
        candidateNpi: identityReview.candidateNpi,
        status: identityReview.status,
        suggestions: identityReview.suggestions,
      })
      .from(identityReview)
      .where(eq(identityReview.id, id))
      .limit(1);
    return rows[0] ?? null;
  }

  private async effectif(tx: Db, npi: string): Promise<string> {
    const r = await tx.execute<{ effective_npi: string }>(
      sql`select effective_npi from patient_effective_npi where npi = ${npi}`,
    );
    return r.rows[0]?.effective_npi ?? npi;
  }

  /**
   * Traits courants, pour présenter une revue à un agent.
   *
   * ⚠ CETTE LISTE DOIT COUVRIR TOUS LES TRAITS QUE LA CONSOLE COMPARE.
   *
   * Une version antérieure en omettait deux — lieu de naissance et téléphone.
   * La console les affichait alors « non comparable », alors qu'ils étaient
   * renseignés des deux côtés et qu'ils DIFFÉRAIENT : « Abidjan » d'un côté,
   * « Bouaké » de l'autre.
   *
   * Sur un écran dont le rôle est de décider si deux dossiers désignent la même
   * personne, masquer un trait qui diffère pousse exactement à l'erreur qu'on
   * cherche à éviter — et l'agent n'avait aucun moyen de s'en apercevoir.
   */
  async traits(npi: string): Promise<Record<string, unknown> | null> {
    const rows = await this.db
      .select({
        familyName: identityTraits.familyName,
        givenName: identityTraits.givenName,
        birthDate: identityTraits.birthDate,
        gender: identityTraits.gender,
        birthPlace: identityTraits.birthPlace,
        motherName: identityTraits.motherName,
        phone: identityTraits.phone,
      })
      .from(identityTraits)
      .where(and(eq(identityTraits.npi, npi), eq(identityTraits.isCurrent, true)))
      .limit(1);
    return rows[0] ?? null;
  }
}
