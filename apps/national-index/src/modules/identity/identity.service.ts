import { Injectable, Inject } from '@nestjs/common';
import { and, or, eq, sql, desc } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { IdentityTraits, MatchCandidate } from '@dmpn/contracts';
import { scoreTraits, rankCandidates, classify, MATCH_THRESHOLDS } from '@dmpn/mpi-matching';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import {
  patientIdentity,
  identityTraits,
  patientIdentifier,
  identityReview,
  identityNotDuplicate,
} from '../../db/schema.js';
import { NationalAuditService } from '../audit/audit.service.js';

/**
 * Attribution du NPI et rapprochement d'identité.
 *
 * ════════════════════════════════════════════════════════════════════════
 * LE PRINCIPE DE CE MODULE : LES DEUX ERREURS NE SE VALENT PAS
 * ════════════════════════════════════════════════════════════════════════
 *
 * Un DOUBLON — une personne, deux NPI — éclate un dossier. C'est gênant, et
 * c'est RÉPARABLE : on fusionne plus tard, et la fusion reste réversible.
 *
 * Une FAUSSE FUSION — deux personnes, un NPI — fait apparaître dans le
 * dossier de A les allergies, le groupe sanguin et les diagnostics de B. On
 * peut défaire la fusion en base, mais on ne défait pas la divulgation, et on
 * ne défait pas une transfusion décidée sur le mauvais groupe sanguin.
 *
 * Le doute ne se résout donc JAMAIS vers la fusion. En zone grise : nouveau
 * NPI, et une entrée dans la file d'identitovigilance. On penche du côté où
 * l'erreur se rattrape — exactement comme le contrôle d'allergie penche vers
 * « statut inconnu » plutôt que vers « pas d'allergie ».
 */

export type ResolveOutcome =
  /** Identité déjà connue sous cet identifiant local : rien n'a été créé. */
  | { readonly kind: 'existing'; readonly npi: string }
  /** Rapprochement automatique : score au-dessus du seuil haut. */
  | { readonly kind: 'matched'; readonly npi: string; readonly score: number }
  /** Nouveau NPI créé, SANS suspicion de doublon. */
  | { readonly kind: 'created'; readonly npi: string }
  /**
   * Nouveau NPI créé ET file d'identitovigilance saisie.
   *
   * Noter que le NPI est créé malgré le doute : le patient est devant le
   * guichet, il doit pouvoir être soigné maintenant. Faire attendre une revue
   * humaine bloquerait l'admission — et on sait ce que les équipes font d'une
   * règle qui les bloque : elles la contournent.
   */
  | {
      readonly kind: 'review';
      readonly npi: string;
      readonly reviewId: string;
      readonly candidates: readonly MatchCandidate[];
    };

export interface ResolveRequest {
  readonly traits: IdentityTraits;
  /** Établissement demandeur — sert d'imputabilité ET de clé d'idempotence. */
  readonly requesterOrg: string;
  /** Numéro de dossier local. Absent : pas d'idempotence possible. */
  readonly localNumber?: string | undefined;
}

/** Pays cible : Côte d'Ivoire. Le préfixe n'encode rien d'autre. */
const NPI_PREFIX = 'CI-';

/**
 * Nombre maximal de candidats soumis au pré-filtrage.
 *
 * Le rapprochement probabiliste est trop coûteux pour être appliqué à toute
 * la population. On pré-filtre en base sur le nom normalisé, puis on score
 * finement ce petit ensemble. La borne protège d'un patronyme très répandu
 * qui ramènerait des milliers de lignes — `Koné` en est un.
 */
const MAX_CANDIDATS = 200;

@Injectable()
export class IdentityService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly audit: NationalAuditService,
  ) {}

  /**
   * Point d'entrée unique des nœuds hospitaliers.
   *
   * Tout se joue dans UNE transaction : sans cela, deux admissions simultanées
   * de la même personne dans deux établissements créeraient deux NPI, et le
   * MPI fabriquerait précisément le doublon qu'il existe pour empêcher.
   */
  async resolve(req: ResolveRequest): Promise<ResolveOutcome> {
    return this.db.transaction(async (tx) => {
      // --- 1. Idempotence ----------------------------------------------
      // Le nœud a peut-être déjà obtenu un NPI et perdu la réponse. On le
      // vérifie AVANT tout calcul : rejouer doit être gratuit et sans effet.
      if (req.localNumber) {
        const connu = await tx
          .select({ npi: patientIdentifier.npi })
          .from(patientIdentifier)
          .where(
            and(
              eq(patientIdentifier.system, req.requesterOrg),
              eq(patientIdentifier.value, req.localNumber),
            ),
          )
          .limit(1);

        if (connu[0]) {
          // Suivre les fusions : le NPI enregistré jadis a pu être fusionné
          // depuis. Rendre l'ancien renverrait le nœud vers un dossier mort.
          const npi = await this.effectiveNpi(tx, connu[0].npi);
          await this.tracer(tx, req, 'read', npi, { decision: 'existing' });
          return { kind: 'existing', npi };
        }
      }

      // --- 2. Pré-filtrage, puis scoring fin -----------------------------
      // Le pré-filtrage SQL réduit la population à quelques dizaines de
      // lignes ; le scoring probabiliste ne s'applique qu'à celles-là.
      // `rankCandidates` écarte ensuite tout ce qui reste sous le seuil de
      // revue : ce qui survit mérite au minimum un regard humain.
      const candidats = await this.candidats(tx, req.traits);
      const classes = rankCandidates(
        candidats.map((c) => {
          const { score, breakdown } = scoreTraits(req.traits, c.traits);
          return { npi: c.npi as MatchCandidate['npi'], score, traits: c.traits, breakdown };
        }),
      );
      const meilleur = classes[0];

      // --- 3. Décision ---------------------------------------------------
      const decision = meilleur ? classify(meilleur.score) : 'new';

      if (decision === 'auto' && meilleur) {
        // Le score dépasse le seuil haut. On rattache l'identifiant local à
        // l'identité existante, sans créer de NPI.
        await this.rattacherIdentifiant(tx, meilleur.npi, req);
        const npi = await this.effectiveNpi(tx, meilleur.npi);
        await this.tracer(tx, req, 'update', npi, {
          decision: 'matched',
          score: meilleur.score,
        });
        return { kind: 'matched', npi, score: meilleur.score };
      }

      // Zone grise ET absence de candidat mènent au MÊME acte : créer un NPI.
      // Seule diffère la trace laissée derrière.
      const npi = await this.creerIdentite(tx, req);

      if (decision === 'review') {
        // Les paires qu'un agent a déjà jugées DISTINCTES sont écartées.
        //
        // Motivation : la fatigue d'alerte, la même qui gouverne le contrôle
        // d'allergie. Un dispositif qui redemande ce qu'un humain a déjà
        // tranché cesse d'être lu — et c'est alors qu'il laisse passer le cas
        // qui comptait.
        //
        // ⚠ PORTÉE RÉELLE, à ne pas surestimer. Le NPI comparé ici VIENT
        // d'être créé : il ne peut figurer dans aucune paire antérieure. Ce
        // filtre ne mord donc PAS sur une première admission. Il protège le
        // cas où une identité DÉJÀ CONNUE est réévaluée — mise à jour de
        // traits, reprise de dossier, futur travail de dédoublonnage par lot.
        //
        // Le cas « la même personne revient et déclenche une revue de plus »
        // est traité ailleurs, par la clé d'idempotence (établissement, n° de
        // dossier). Tant qu'un établissement rejoue le même numéro, aucune
        // revue ne se rouvre.
        const restants = await this.ecarterNonDoublons(tx, npi, classes);

        if (restants.length === 0) {
          // Tous les candidats avaient déjà été écartés par un humain : il
          // n'y a rien de nouveau à lui soumettre.
          await this.tracer(tx, req, 'create', npi, {
            decision: 'created',
            ecartes: classes.length,
          });
          return { kind: 'created', npi };
        }

        const revue = await tx
          .insert(identityReview)
          .values({
            candidateNpi: npi,
            // On enregistre les candidats TELS QUE PRÉSENTÉS, score compris.
            // Un agent qui tranche dans six mois doit voir ce que la machine
            // lui montrait, pas ce qu'elle calculerait aujourd'hui avec des
            // seuils ou une base modifiés.
            suggestions: restants.slice(0, 5),
            raisedBy: req.requesterOrg,
            // Plus le score est haut, plus le doublon est probable, plus la
            // revue est urgente. 1 est la priorité la plus forte.
            priority: prioriteDepuisScore(restants[0]?.score ?? 0),
          })
          .returning({ id: identityReview.id });

        await this.tracer(tx, req, 'create', npi, {
          decision: 'review',
          reviewId: revue[0]!.id,
          candidats: restants.length,
        });

        return {
          kind: 'review',
          npi,
          reviewId: revue[0]!.id,
          candidates: restants.slice(0, 5),
        };
      }

      await this.tracer(tx, req, 'create', npi, { decision: 'created' });
      return { kind: 'created', npi };
    });
  }

  // -----------------------------------------------------------------------

  /**
   * Écarte les candidats qu'un agent a déjà jugés distincts du patient.
   *
   * La paire est stockée ordonnée en base ; on interroge donc dans les deux
   * sens. Un seul sens laisserait passer la moitié des cas selon l'ordre
   * alphabétique des identifiants — une erreur qui ne se manifesterait qu'une
   * fois sur deux, donc particulièrement pénible à diagnostiquer.
   */
  private async ecarterNonDoublons<T extends { npi: string }>(
    tx: Db,
    npi: string,
    candidats: readonly T[],
  ): Promise<T[]> {
    if (candidats.length === 0) return [];

    const connus = await tx
      .select({ a: identityNotDuplicate.npiA, b: identityNotDuplicate.npiB })
      .from(identityNotDuplicate)
      .where(
        or(eq(identityNotDuplicate.npiA, npi), eq(identityNotDuplicate.npiB, npi)),
      );

    const exclus = new Set(connus.map((r) => (r.a === npi ? r.b : r.a)));
    return candidats.filter((c) => !exclus.has(c.npi));
  }

  /**
   * Journalise DANS la transaction en cours.
   *
   * Conséquence voulue : si la trace ne peut pas être écrite, l'identité n'est
   * pas créée non plus. Au national, une écriture non tracée sur le fichier de
   * population est pire qu'une écriture qui échoue — le nœud, lui, sait
   * admettre sans NPI et rejouer plus tard.
   */
  private async tracer(
    tx: Db,
    req: ResolveRequest,
    action: 'read' | 'create' | 'update',
    npi: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.recordIn(tx, {
      requesterOrg: req.requesterOrg,
      action,
      outcome: 'success',
      patientNpi: npi,
      details,
    });
  }

  /**
   * Candidats plausibles, pré-filtrés en base sur le nom normalisé.
   *
   * On compare sur `family_norm`, la forme sans accent ni casse calculée par
   * PostgreSQL. « N'Guessan », « Nguessan » et « NGUESSAN » désignent la même
   * personne pour un agent d'accueil : ils doivent se rapprocher ici aussi.
   *
   * Les identités déjà fusionnées sont exclues : proposer comme candidat un
   * NPI mort conduirait à y rattacher de nouvelles données.
   */
  private async candidats(
    tx: Db,
    traits: IdentityTraits,
  ): Promise<readonly { npi: string; traits: IdentityTraits }[]> {
    const rows = await tx
      .select({
        npi: identityTraits.npi,
        familyName: identityTraits.familyName,
        givenName: identityTraits.givenName,
        birthDate: identityTraits.birthDate,
        gender: identityTraits.gender,
        birthPlace: identityTraits.birthPlace,
        motherName: identityTraits.motherName,
        phone: identityTraits.phone,
      })
      .from(identityTraits)
      .innerJoin(patientIdentity, eq(patientIdentity.npi, identityTraits.npi))
      .where(
        and(
          eq(identityTraits.isCurrent, true),
          sql`${patientIdentity.status} <> 'merged'`,
          // Le premier caractère du nom normalisé suffit à écarter l'essentiel
          // de la base sans écarter les fautes de frappe internes au nom, que
          // Jaro-Winkler rattrapera ensuite.
          //
          // ⚠ L'EXPRESSION DOIT REPRODUIRE EXACTEMENT CELLE DE LA COLONNE
          // GÉNÉRÉE : `upper(unaccent_immutable(family_name))`. Une version
          // antérieure comparait contre `lower(...)` ; `'N' <> 'n'`, donc le
          // filtre ne remontait JAMAIS aucun candidat. Le service répondait
          // 201 avec un NPI tout neuf à chaque appel et fabriquait des
          // doublons à l'échelle nationale — sans une erreur, sans une alerte.
          // C'est le mode de défaillance le plus dangereux de ce module :
          // silencieux, et du côté qui crée.
          sql`left(${identityTraits.familyNorm}, 1) = left(upper(unaccent_immutable(${traits.familyName})), 1)`,
        ),
      )
      .limit(MAX_CANDIDATS);

    return rows.map((r) => ({
      npi: r.npi,
      traits: traitsDepuisLigne(r),
    }));
  }

  /** Crée une identité, ses traits courants, et rattache l'identifiant local. */
  private async creerIdentite(tx: Db, req: ResolveRequest): Promise<string> {
    const npi = NPI_PREFIX + randomUUID();

    await tx.insert(patientIdentity).values({
      npi,
      createdBy: req.requesterOrg,
      // `provisional` tant qu'aucune pièce officielle n'a été vue. C'est
      // l'état NORMAL d'une grande partie de la population, pas une anomalie.
      status: 'provisional',
    });

    await tx.insert(identityTraits).values({
      npi,
      recordedBy: req.requesterOrg,
      isCurrent: true,
      familyName: req.traits.familyName,
      givenName: req.traits.givenName ?? null,
      birthDate: req.traits.birthDate ?? null,
      gender: req.traits.gender ?? null,
      birthPlace: req.traits.birthPlace ?? null,
      motherName: req.traits.motherName ?? null,
      phone: req.traits.phone ?? null,
    });

    await this.rattacherIdentifiant(tx, npi, req);
    return npi;
  }

  /**
   * Rattache le numéro de dossier local au NPI.
   *
   * `onConflictDoNothing` plutôt qu'une erreur : deux requêtes concurrentes du
   * même établissement pour le même dossier ne sont pas une faute, c'est le
   * comportement normal d'un client qui réessaie.
   */
  private async rattacherIdentifiant(tx: Db, npi: string, req: ResolveRequest): Promise<void> {
    if (!req.localNumber) return;
    await tx
      .insert(patientIdentifier)
      .values({
        npi,
        system: req.requesterOrg,
        value: req.localNumber,
        isOfficial: false,
      })
      .onConflictDoNothing();
  }

  /**
   * Suit les fusions jusqu'au NPI courant.
   *
   * Délègue à la vue récursive `patient_effective_npi` : la résolution des
   * chaînes de fusion est une propriété de la base, pas de l'application. Un
   * autre consommateur — un script, un rapport — obtiendra la même réponse.
   */
  private async effectiveNpi(tx: Db, npi: string): Promise<string> {
    const r = await tx.execute<{ effective_npi: string }>(
      sql`select effective_npi from patient_effective_npi where npi = ${npi}`,
    );
    return r.rows[0]?.effective_npi ?? npi;
  }

  /** Traits courants d'une identité, après résolution des fusions. */
  async lire(npi: string): Promise<{
    npi: string;
    effectiveNpi: string;
    status: string;
    traits: IdentityTraits;
  } | null> {
    const effectif = await this.effectiveNpi(this.db, npi);

    const rows = await this.db
      .select({
        status: patientIdentity.status,
        familyName: identityTraits.familyName,
        givenName: identityTraits.givenName,
        birthDate: identityTraits.birthDate,
        gender: identityTraits.gender,
        birthPlace: identityTraits.birthPlace,
        motherName: identityTraits.motherName,
        phone: identityTraits.phone,
      })
      .from(patientIdentity)
      .leftJoin(
        identityTraits,
        and(eq(identityTraits.npi, patientIdentity.npi), eq(identityTraits.isCurrent, true)),
      )
      .where(eq(patientIdentity.npi, effectif))
      .orderBy(desc(identityTraits.recordedAt))
      .limit(1);

    const r = rows[0];
    if (!r) return null;

    return {
      npi,
      effectiveNpi: effectif,
      status: r.status,
      traits: traitsDepuisLigne(r),
    };
  }
}

/**
 * Construit des traits à partir d'une ligne de base.
 *
 * Les clés absentes sont OMISES, jamais posées à `undefined`. Ce n'est pas
 * une coquetterie de typage : le moteur de rapprochement ignore un trait
 * absent des deux côtés, et pénaliserait une comparaison contre `undefined`.
 * Or pénaliser l'absence reviendrait à défavoriser exactement les patients
 * dont l'état civil est incomplet — ceux que ce système existe pour servir.
 */
function traitsDepuisLigne(r: {
  familyName: string | null;
  givenName: string | null;
  birthDate: string | null;
  gender: string | null;
  birthPlace: string | null;
  motherName: string | null;
  phone: string | null;
}): IdentityTraits {
  return {
    familyName: r.familyName ?? '',
    ...(r.givenName ? { givenName: r.givenName } : {}),
    ...(r.birthDate ? { birthDate: r.birthDate } : {}),
    ...(r.gender ? { gender: r.gender as NonNullable<IdentityTraits['gender']> } : {}),
    ...(r.birthPlace ? { birthPlace: r.birthPlace } : {}),
    ...(r.motherName ? { motherName: r.motherName } : {}),
    ...(r.phone ? { phone: r.phone } : {}),
  };
}

/**
 * Traduit un score de rapprochement en priorité de revue (1 = le plus urgent).
 *
 * Un score juste sous le seuil automatique désigne presque certainement un
 * doublon : il doit remonter en tête de file. Un score à peine au-dessus du
 * seuil de revue est probablement un homonyme, et peut attendre.
 */
function prioriteDepuisScore(score: number): number {
  const { auto, review } = MATCH_THRESHOLDS;
  if (score >= auto) return 1;
  const position = (score - review) / Math.max(auto - review, 1);
  return Math.min(9, Math.max(1, Math.round(5 - position * 3)));
}
