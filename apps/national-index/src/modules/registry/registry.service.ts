import { Injectable, Inject } from '@nestjs/common';
import { and, eq, desc, sql } from 'drizzle-orm';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { documentIndex, patientIdentity, organization } from '../../db/schema.js';
import { NationalAuditService } from '../audit/audit.service.js';

/**
 * Registre national de POINTEURS.
 *
 * ════════════════════════════════════════════════════════════════════════
 * CE QUI EST STOCKÉ ICI, ET CE QUI NE LE SERA JAMAIS
 * ════════════════════════════════════════════════════════════════════════
 * Une ligne dit : « l'établissement X détient, pour le patient N, un document
 * de tel type, daté de tel jour ». Elle ne contient AUCUN résultat, AUCUN
 * diagnostic, AUCUN texte clinique. Le contenu reste dans l'établissement
 * producteur, et n'en sort que par une demande explicite soumise à son ABAC.
 *
 * C'est le principe 1 du projet, et c'est ce qui rend l'architecture fédérée
 * défendable : une fuite de cette base révèle qui a été soigné où, ce qui est
 * déjà grave — mais pas de quoi.
 */

export interface PointeurEntrant {
  readonly resourceId: string;
  readonly resourceType: string;
  readonly typeCode: string | null;
  readonly typeSystem: string | null;
  readonly typeDisplay: string | null;
  readonly clinicalDate: string;
  readonly confidentiality: string;
  readonly status?: string | undefined;
}

export interface ResultatPublication {
  readonly acceptes: number;
  readonly rejetes: { readonly resourceId: string; readonly motif: string }[];
}

/**
 * Valeur inscrite à la place du type d'un document sensible.
 *
 * Le masquage est fait par le NŒUD, avant émission (cf. sync.publisher.ts).
 * Cette constante sert uniquement à reconnaître et valider ce qui arrive :
 * l'index n'a pas à masquer lui-même, car ce qu'il masquerait, il l'aurait
 * d'abord stocké.
 */
const TYPE_MASQUE = 'masque';

@Injectable()
export class RegistryService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly audit: NationalAuditService,
  ) {}

  /**
   * Enregistre un lot de pointeurs.
   *
   * Traité en UNE transaction par lot : un nœud qui reprend après une coupure
   * envoie souvent des centaines de pointeurs, et une transaction par ligne
   * multiplierait les allers-retours sur une liaison déjà mauvaise.
   *
   * Les rejets sont rendus ligne par ligne plutôt que de faire échouer le lot
   * entier. Un seul pointeur mal formé ne doit pas empêcher les autres de
   * passer — sinon un nœud reste bloqué indéfiniment sur le même message.
   */
  async publier(
    npi: string,
    ownerOrg: string,
    pointeurs: readonly PointeurEntrant[],
  ): Promise<ResultatPublication> {
    return this.db.transaction(async (tx) => {
      // Le NPI doit exister ET être vivant. Indexer sous un NPI fusionné
      // rendrait le document invisible : seul le NPI survivant est consulté.
      const effectif = await this.effectif(tx, npi);
      const existe = await tx
        .select({ npi: patientIdentity.npi })
        .from(patientIdentity)
        .where(eq(patientIdentity.npi, effectif))
        .limit(1);

      if (!existe[0]) {
        return {
          acceptes: 0,
          rejetes: pointeurs.map((p) => ({
            resourceId: p.resourceId,
            motif: `NPI « ${npi} » inconnu du registre national.`,
          })),
        };
      }

      const rejetes: { resourceId: string; motif: string }[] = [];
      let acceptes = 0;

      for (const p of pointeurs) {
        const motif = this.valider(p);
        if (motif) {
          rejetes.push({ resourceId: p.resourceId, motif });
          continue;
        }

        // `onConflictDoUpdate` sur (owner_org, resource_id) : rejouer un
        // pointeur est SANS EFFET, et c'est indispensable — la connexion peut
        // couper entre l'écriture nationale et l'accusé de réception, auquel
        // cas le nœud renverra exactement le même lot.
        await tx
          .insert(documentIndex)
          .values({
            npi: effectif,
            ownerOrg,
            resourceId: p.resourceId,
            resourceType: p.resourceType,
            typeCode: p.typeCode ?? TYPE_MASQUE,
            typeSystem: p.typeSystem ?? 'urn:dmpn:masque',
            typeDisplay: p.typeDisplay ?? null,
            clinicalDate: new Date(p.clinicalDate),
            confidentiality: p.confidentiality,
            status: p.status ?? 'current',
          })
          .onConflictDoUpdate({
            target: [documentIndex.ownerOrg, documentIndex.resourceId],
            set: {
              // Une ressource amendée localement change de date et peut changer
              // de statut ; le pointeur doit suivre. Le NPI aussi : une fusion
              // d'identité déplace le document vers le survivant.
              npi: effectif,
              clinicalDate: new Date(p.clinicalDate),
              status: p.status ?? 'current',
              confidentiality: p.confidentiality,
            },
          });

        acceptes++;
      }

      await this.audit.recordIn(tx, {
        requesterOrg: ownerOrg,
        ownerOrg,
        action: 'create',
        outcome: rejetes.length === 0 ? 'success' : 'error',
        patientNpi: effectif,
        details: { acte: 'publication-pointeurs', acceptes, rejetes: rejetes.length },
      });

      return { acceptes, rejetes };
    });
  }

  /**
   * Liste les pointeurs connus pour un patient.
   *
   * Ne rend que des références : où chercher, de quand, et si le type est
   * masqué. Aller chercher le contenu est une autre démarche, auprès de
   * l'établissement détenteur, soumise à SON contrôle d'accès.
   */
  async pointeurs(npi: string): Promise<unknown[]> {
    const effectif = await this.effectif(this.db, npi);

    const rows = await this.db
      .select({
        ownerOrg: documentIndex.ownerOrg,
        resourceId: documentIndex.resourceId,
        resourceType: documentIndex.resourceType,
        typeCode: documentIndex.typeCode,
        typeDisplay: documentIndex.typeDisplay,
        clinicalDate: documentIndex.clinicalDate,
        confidentiality: documentIndex.confidentiality,
        status: documentIndex.status,
        /*
         * L'ADRESSE DU DÉTENTEUR, jointe depuis l'annuaire.
         *
         * Sans elle, le registre dit « CHU-COCODY détient ce document » et le
         * demandeur doit savoir de lui-même où joindre Cocody — c'est-à-dire
         * tenir sa propre copie de l'annuaire national, sur deux cents nœuds,
         * qu'aucun mécanisme ne garantirait à jour. L'annuaire est ici ; il
         * répond ici.
         *
         * Ce n'est pas une donnée clinique : c'est une adresse de serveur,
         * déjà publique par nature dans un réseau de santé.
         */
        fhirEndpoint: organization.fhirEndpoint,
        detenteurActif: organization.active,
      })
      .from(documentIndex)
      .leftJoin(organization, eq(organization.id, documentIndex.ownerOrg))
      .where(and(eq(documentIndex.npi, effectif), eq(documentIndex.status, 'current')))
      .orderBy(desc(documentIndex.clinicalDate))
      .limit(500);

    return rows.map((r) => ({
      ...r,
      // Dire explicitement qu'un type est masqué, plutôt que de laisser
      // l'appelant interpréter une valeur technique. Un praticien doit savoir
      // qu'il y a quelque chose ET qu'on ne lui dit pas quoi — c'est ce qui le
      // pousse à demander l'accès plutôt qu'à conclure qu'il n'y a rien.
      typeMasque: r.typeCode === TYPE_MASQUE,
      ...(r.typeCode === TYPE_MASQUE
        ? {
            note:
              "Document à confidentialité renforcée. Son existence est signalée, " +
              "pas sa nature. Demander l'accès à l'établissement détenteur.",
          }
        : {}),
    }));
  }

  // -----------------------------------------------------------------------

  private valider(p: PointeurEntrant): string | null {
    if (!p.resourceId || !p.resourceType) return 'resourceId et resourceType requis.';
    if (!p.clinicalDate || Number.isNaN(Date.parse(p.clinicalDate))) {
      return 'clinicalDate absente ou invalide.';
    }
    if (!['normal', 'restricted', 'very-restricted'].includes(p.confidentiality)) {
      return `Confidentialité « ${p.confidentiality} » inconnue.`;
    }
    // Filet de sécurité : un pointeur sensible qui arriverait avec son type en
    // clair signale que le masquage du nœud est défaillant. On le refuse
    // plutôt que de le stocker — ce qui est stocké ne se dé-stocke pas.
    if (p.confidentiality !== 'normal' && p.typeCode && p.typeCode !== TYPE_MASQUE) {
      return (
        'Un document à confidentialité renforcée ne doit pas transmettre son type. ' +
        'Le masquage incombe au nœud émetteur, avant émission.'
      );
    }
    return null;
  }

  private async effectif(tx: Db, npi: string): Promise<string> {
    const r = await tx.execute<{ effective_npi: string }>(
      sql`select effective_npi from patient_effective_npi where npi = ${npi}`,
    );
    return r.rows[0]?.effective_npi ?? npi;
  }
}
