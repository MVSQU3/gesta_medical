import { Injectable, Inject } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, desc, sql } from 'drizzle-orm';
import { buildSearchQuery, type BuildResult } from '@dmpn/fhir-domain';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { toConditions, toOrderBy, RESOURCE_COLUMNS } from './search-plan.js';
import { fhirResource, fhirResourceHistory, syncOutbox } from '../../db/schema.js';

/**
 * Accès aux ressources FHIR.
 *
 * ────────────────────────────────────────────────────────────────────────
 * DÉCISION : Drizzle, pas un ORM, pas du SQL brut non plus.
 * ────────────────────────────────────────────────────────────────────────
 * Drizzle est un constructeur de requêtes typé : on écrit toujours du SQL,
 * mais le compilateur le vérifie. Renommer une colonne dans `schema.ts` casse
 * la compilation ici — alors qu'en SQL brut, l'erreur n'apparaissait qu'à
 * l'exécution, en production, sur une requête clinique.
 *
 * Ce que ça change concrètement :
 *   - les lignes retournées sont typées, plus de `row: any` ;
 *   - le paramétrage est assuré par la bibliothèque, plus par la vigilance
 *     du relecteur : l'injection SQL devient structurellement impossible ;
 *   - `sql\`...\`` reste disponible pour ce que Drizzle n'exprime pas
 *     (containment JSONB, `jsonb_set`, verrous consultatifs), et ces
 *     échappatoires restent paramétrées.
 *
 * Ce que ça ne change PAS : le schéma reste défini en SQL (voir `schema.ts`).
 * Drizzle décrit la base, il ne la crée pas.
 */

export interface StoredResource {
  readonly id: string;
  readonly resourceType: string;
  readonly versionId: number;
  readonly lastUpdated: Date;
  readonly content: Record<string, unknown>;
}

export interface SearchOutcome {
  readonly total: number;
  readonly resources: StoredResource[];
  readonly limit: number;
  readonly offset: number;
}

/**
 * Types de ressources publiés vers l'index national.
 *
 * ⚠ POINT DE CONFIDENTIALITÉ CRITIQUE
 *
 * On n'indexe QUE des ressources de niveau document, et on ne publie que leur
 * TYPE, jamais leur contenu clinique.
 *
 * La tentation est forte d'indexer aussi `Condition` : « le national saurait
 * tout de suite qui est diabétique ». Ce serait catastrophique — le code
 * CIM-10 d'une Condition EST une donnée clinique, et l'index national
 * deviendrait un registre national des maladies, consultable hors de toute
 * relation de soin. C'est précisément ce que la topologie fédérée existe pour
 * empêcher.
 *
 * `Encounter` est publié parce qu'il répond à « où cette personne a-t-elle été
 * soignée ? » — une information de parcours, pas de diagnostic.
 */
const NATIONALLY_INDEXED: ReadonlySet<string> = new Set([
  'DocumentReference',
  'DiagnosticReport',
  'Encounter',
]);

export interface WriteContext {
  readonly actor: string;
  readonly organizationId: string;
  readonly patientNpi?: string | undefined;
}

@Injectable()
export class FhirRepository {
  constructor(@Inject(DRIZZLE) private readonly db: Db) {}

  async read(resourceType: string, id: string): Promise<StoredResource | null> {
    // Un identifiant malformé n'est pas une erreur serveur : c'est une
    // ressource qui n'existe pas. Sans ce garde, PostgreSQL rejette le cast
    // en uuid et l'exception remonte en 500.
    if (!isUuid(id)) return null;

    const rows = await this.db
      .select(RESOURCE_COLUMNS)
      .from(fhirResource)
      .where(
        and(
          eq(fhirResource.id, id),
          eq(fhirResource.resourceType, resourceType),
          eq(fhirResource.deleted, false),
        ),
      )
      .limit(1);

    return rows[0] ? toResource(rows[0]) : null;
  }

  /** Historique complet, version courante incluse, plus récente d'abord. */
  async history(resourceType: string, id: string): Promise<StoredResource[]> {
    if (!isUuid(id)) return [];

    const current = this.db
      .select(RESOURCE_COLUMNS)
      .from(fhirResource)
      .where(and(eq(fhirResource.id, id), eq(fhirResource.resourceType, resourceType)));

    const past = this.db
      .select({
        id: fhirResourceHistory.id,
        resourceType: fhirResourceHistory.resourceType,
        versionId: fhirResourceHistory.versionId,
        lastUpdated: fhirResourceHistory.recordedAt,
        content: fhirResourceHistory.content,
      })
      .from(fhirResourceHistory)
      .where(
        and(eq(fhirResourceHistory.id, id), eq(fhirResourceHistory.resourceType, resourceType)),
      );

    const rows = await current.unionAll(past).orderBy(desc(sql`version_id`));
    return rows.map(toResource);
  }

  async search(
    resourceType: string,
    params: Readonly<Record<string, string[]>>,
  ): Promise<SearchOutcome | BuildResult> {
    const built = buildSearchQuery(resourceType, params);
    if (!built.ok) return built;

    const where = toConditions(built.plan);

    // Le total accompagne toujours la page : sans lui, un client ne peut pas
    // savoir s'il voit tout le dossier ou seulement le début — et croire
    // qu'on a tout vu est un risque clinique.
    const [page, counted] = await Promise.all([
      this.db
        .select(RESOURCE_COLUMNS)
        .from(fhirResource)
        .where(where)
        .orderBy(toOrderBy(built.plan.sort))
        .limit(built.plan.limit)
        .offset(built.plan.offset),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(fhirResource)
        .where(where),
    ]);

    return {
      total: counted[0]?.total ?? 0,
      resources: page.map(toResource),
      limit: built.plan.limit,
      offset: built.plan.offset,
    };
  }

  /**
   * Crée une ressource, et publie son pointeur dans la MÊME transaction.
   *
   * C'est le pattern Outbox : la donnée clinique et l'intention de la publier
   * sont commises ensemble. Aucun message ne peut être perdu, aucun message
   * ne peut décrire une donnée inexistante — sans commit distribué.
   */
  async create(
    resourceType: string,
    content: Record<string, unknown>,
    ctx: WriteContext,
  ): Promise<StoredResource> {
    // L'identifiant est généré ici pour pouvoir l'injecter DANS la ressource
    // au moment de l'insertion. FHIR exige que `Resource.id` figure dans le
    // corps : sans lui, aucune autre ressource ne peut la référencer, ce qui
    // casse tout le graphe clinique.
    const id = randomUUID();

    return this.db.transaction(async (tx) => {
      await setActor(tx, ctx.actor);

      const rows = await tx
        .insert(fhirResource)
        .values({
          id,
          resourceType,
          ownerOrg: ctx.organizationId,
          // `jsonb_set` plutôt qu'une fusion en JavaScript : la base reste seule
          // responsable de la cohérence entre la colonne `id` et le JSON.
          content: sql`jsonb_set(${JSON.stringify(content)}::jsonb, '{id}', to_jsonb(${id}::text))`,
        })
        .returning(RESOURCE_COLUMNS);

      const created = toResource(rows[0]!);
      await this.enqueueIfIndexable(tx, created, ctx);
      return created;
    });
  }

  /**
   * Remplace le contenu d'une ressource. Le trigger de la base archive
   * automatiquement la version précédente et incrémente `version_id` — d'où
   * le `set_config`, que ce trigger lit pour tracer l'auteur.
   */
  async update(
    resourceType: string,
    id: string,
    content: Record<string, unknown>,
    ctx: WriteContext,
  ): Promise<StoredResource | null> {
    if (!isUuid(id)) return null;

    return this.db.transaction(async (tx) => {
      await setActor(tx, ctx.actor);

      const rows = await tx
        .update(fhirResource)
        .set({
          // Force `content.id` à correspondre à l'URL : un client qui envoie un
          // corps portant un autre `id` ne doit pas pouvoir renommer la
          // ressource au passage.
          content: sql`jsonb_set(${JSON.stringify(content)}::jsonb, '{id}', to_jsonb(${id}::text))`,
        })
        .where(
          and(
            eq(fhirResource.id, id),
            eq(fhirResource.resourceType, resourceType),
            eq(fhirResource.deleted, false),
          ),
        )
        .returning(RESOURCE_COLUMNS);

      if (!rows[0]) return null;
      const updated = toResource(rows[0]);
      await this.enqueueIfIndexable(tx, updated, ctx);
      return updated;
    });
  }

  // -----------------------------------------------------------------------

  private async enqueueIfIndexable(
    tx: Db,
    resource: StoredResource,
    ctx: WriteContext,
  ): Promise<void> {
    if (!NATIONALLY_INDEXED.has(resource.resourceType)) return;

    const patientRef = readPath(resource.content, ['subject', 'reference']);
    // Sans patient identifiable, rien à publier : un pointeur national qui ne
    // désigne personne est inutilisable et pollue le registre.
    if (!patientRef) return;

    await tx.insert(syncOutbox).values({
      resourceId: resource.id,
      resourceType: resource.resourceType,
      patientNpi: ctx.patientNpi ?? null,
      payload: {
        ownerOrg: ctx.organizationId,
        resourceId: resource.id,
        resourceType: resource.resourceType,
        // Type de document, PAS de contenu clinique (cf. NATIONALLY_INDEXED).
        typeCode: documentTypeCode(resource),
        confidentiality: readPath(resource.content, ['meta', 'security', '0', 'code']) ?? 'normal',
        clinicalDate: resource.lastUpdated.toISOString(),
      },
    });
  }
}

// ---------------------------------------------------------------------------

/**
 * Renseigne l'auteur pour le trigger d'historisation.
 *
 * `set_config(..., true)` limite la portée à la transaction : sans ce `true`,
 * la valeur fuiterait vers la requête suivante servie par la même connexion
 * du pool, et attribuerait une écriture au mauvais praticien.
 */
async function setActor(tx: Db, actor: string): Promise<void> {
  await tx.execute(sql`select set_config('dmpn.actor', ${actor}, true)`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

interface ResourceRow {
  id: string;
  resourceType: string;
  versionId: number;
  lastUpdated: Date;
  content: Record<string, unknown>;
}

/**
 * Projette une ligne en ressource FHIR.
 *
 * RÈGLE : on stocke ce qui est stable, on projette ce qui change.
 *
 * `id` est écrit dans le JSON (il ne bougera jamais). En revanche
 * `meta.versionId` et `meta.lastUpdated` sont recalculés ici à partir des
 * colonnes, jamais stockés : les dupliquer dans le JSON créerait deux sources
 * de vérité pour la même information, qui finiraient par diverger.
 */
function toResource(row: ResourceRow): StoredResource {
  const existingMeta = (row.content['meta'] as Record<string, unknown> | undefined) ?? {};

  return {
    id: row.id,
    resourceType: row.resourceType,
    versionId: row.versionId,
    lastUpdated: row.lastUpdated,
    content: {
      ...row.content,
      meta: {
        ...existingMeta,
        versionId: String(row.versionId),
        lastUpdated:
          row.lastUpdated instanceof Date ? row.lastUpdated.toISOString() : row.lastUpdated,
      },
    },
  };
}

/** Lecture défensive d'un chemin dans un JSON de forme non garantie. */
function readPath(obj: unknown, path: readonly string[]): string | undefined {
  let cur: unknown = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === 'string' ? cur : undefined;
}

/**
 * Code de type publié au registre national.
 *
 * Pour un document, c'est son type LOINC. Pour un Encounter, sa classe de
 * venue — une information de parcours, jamais un diagnostic.
 */
function documentTypeCode(resource: StoredResource): string {
  if (resource.resourceType === 'Encounter') {
    return readPath(resource.content, ['class', 'code']) ?? 'unknown';
  }
  return readPath(resource.content, ['type', 'coding', '0', 'code']) ?? 'unknown';
}
