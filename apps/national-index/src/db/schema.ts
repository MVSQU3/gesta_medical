/**
 * Description typée du schéma NATIONAL, pour Drizzle.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE FICHIER NE CRÉE RIEN. Il DÉCRIT ce que les migrations SQL ont créé.
 * ────────────────────────────────────────────────────────────────────────
 *
 * Source de vérité : `infra/migrations/national/*.sql`. Même règle que côté
 * hospitalier (cf. CLAUDE.md §5.3) : drizzle-kit ne doit jamais générer ce
 * DDL, parce qu'il ne sait pas exprimer ce dont ce schéma dépend —
 *
 *   - la vue récursive `patient_effective_npi`, qui suit les chaînes de
 *     fusion jusqu'au NPI courant ;
 *   - les `RULE` qui neutralisent UPDATE et DELETE sur `national_audit` ;
 *   - les index uniques PARTIELS : un seul jeu de traits courant par NPI,
 *     une seule fusion active par NPI source.
 *
 * Ces index partiels ne sont pas décoratifs : ce sont eux qui rendent
 * impossible, au niveau de la base, qu'un patient ait deux identités
 * « courantes » ou parte simultanément dans deux fusions.
 */

import {
  pgTable,
  uuid,
  text,
  boolean,
  smallint,
  numeric,
  date,
  timestamp,
  jsonb,
  bigserial,
  customType,
} from 'drizzle-orm/pg-core';

/** `bytea` n'a pas de type natif dans drizzle-orm : on le déclare une fois. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

// ---------------------------------------------------------------------------
// Annuaire
// ---------------------------------------------------------------------------

/**
 * Annuaire des établissements accrédités.
 *
 * Cette table est un CONTRÔLE D'ACCÈS, pas un référentiel de confort :
 * `national_audit.requester_org` porte une clé étrangère vers elle, et aucune
 * opération n'est possible sans trace. Un établissement absent de l'annuaire
 * ne peut donc rien faire du registre d'identité.
 *
 * `active = false` signifie RADIÉ, pas supprimé. On ne retire jamais une ligne :
 * des années de journal d'audit y renvoient, et l'effacer les rendrait
 * illisibles.
 *
 * `kind` suit la pyramide sanitaire ivoirienne — `chu`, `hopital-regional`,
 * `centre-medical`, `dispensaire`, `laboratoire`, `pharmacie` — et non une
 * traduction de termes anglais. La contrainte en base fait foi.
 */
export const organization = pgTable('organization', {
  /** Le code de l'établissement EST la clé : `CHU-COCODY`. Pas un uuid. */
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  region: text('region'),
  active: boolean('active').notNull().default(true),
  /** Point d'entrée FHIR du nœud, pour la future résolution de pointeurs. */
  fhirEndpoint: text('fhir_endpoint'),
  certThumbprint: text('cert_thumbprint'),
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Identité
// ---------------------------------------------------------------------------

/**
 * L'identité nationale elle-même. Une ligne = une personne.
 *
 * Volontairement squelettique : le NPI, son état, et rien d'autre. Les traits
 * sont historisés à part, et AUCUNE donnée clinique n'existe dans cette base.
 *
 * `status` vaut `provisional` tant qu'aucune pièce d'identité officielle n'a
 * été présentée — l'état normal d'une grande partie de la population, pas une
 * anomalie à corriger.
 */
export const patientIdentity = pgTable('patient_identity', {
  npi: text('npi').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Établissement qui a déclenché la création. Imputabilité. */
  createdBy: text('created_by').notNull(),
  status: text('status').notNull().default('provisional'),
  /** Renseigné uniquement si `status = 'merged'` : le NPI survivant. */
  mergedInto: text('merged_into'),
  deceasedDate: date('deceased_date'),
});

/**
 * Traits d'identité, HISTORISÉS.
 *
 * On ne met jamais à jour une ligne : on en insère une nouvelle et on bascule
 * `is_current`. Un nom qui change (mariage, correction d'orthographe) ne doit
 * pas effacer celui sous lequel le patient a été soigné pendant dix ans —
 * sinon plus personne ne retrouve son dossier, et l'historique du
 * rapprochement devient inexplicable.
 *
 * `family_norm` et `given_norm` sont les formes normalisées (sans accent, sans
 * casse) calculées en base, utilisées pour le pré-filtrage des candidats.
 */
export const identityTraits = pgTable('identity_traits', {
  id: uuid('id').primaryKey().defaultRandom(),
  npi: text('npi').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  recordedBy: text('recorded_by').notNull(),
  isCurrent: boolean('is_current').notNull().default(true),
  familyName: text('family_name').notNull(),
  givenName: text('given_name'),
  birthDate: text('birth_date'),
  gender: text('gender'),
  birthPlace: text('birth_place'),
  motherName: text('mother_name'),
  phone: text('phone'),
  familyNorm: text('family_norm'),
  givenNorm: text('given_norm'),
});

/**
 * Identifiants rattachés à un NPI : numéro de dossier local, CNI, passeport.
 *
 * L'index unique sur `(system, value)` est la CLÉ D'IDEMPOTENCE du service.
 * Un nœud hospitalier en connectivité intermittente réessaie ; sans cette
 * contrainte, chaque tentative créerait un NPI de plus.
 */
export const patientIdentifier = pgTable('patient_identifier', {
  id: uuid('id').primaryKey().defaultRandom(),
  npi: text('npi').notNull(),
  /** `CHU-COCODY` pour un dossier local, `CNI` pour une pièce d'identité. */
  system: text('system').notNull(),
  value: text('value').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  /** Vrai pour une pièce d'état civil, faux pour un numéro de dossier. */
  isOfficial: boolean('is_official').notNull().default(false),
});

/**
 * Liens entre identités — fusions et doublons suspectés.
 *
 * Une fusion est un LIEN, jamais une suppression. `active` peut repasser à
 * faux : c'est ce qui rend toute fusion réversible, principe non négociable
 * du projet. Défaire exige `undone_by` ET `undo_reason` — la contrainte est
 * en base, pas seulement dans le code.
 */
export const identityLink = pgTable('identity_link', {
  id: uuid('id').primaryKey().defaultRandom(),
  sourceNpi: text('source_npi').notNull(),
  targetNpi: text('target_npi').notNull(),
  /** `merged` · `possible-duplicate` · `replaced-by`. */
  linkType: text('link_type').notNull(),
  score: numeric('score'),
  decidedBy: text('decided_by').notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
  justification: text('justification'),
  active: boolean('active').notNull().default(true),
  undoneBy: text('undone_by'),
  undoneAt: timestamp('undone_at', { withTimezone: true }),
  undoReason: text('undo_reason'),
});

/**
 * File d'identitovigilance : les cas que la machine refuse de trancher.
 *
 * Cette table est la conséquence directe du principe central du module : en
 * cas de doute, on ne fusionne pas, on demande à un humain. Une file qui se
 * remplit sans être traitée est un problème d'organisation, pas un bug — et
 * c'est pourquoi `priority` existe.
 */
export const identityReview = pgTable('identity_review', {
  id: uuid('id').primaryKey().defaultRandom(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** NPI fraîchement créé, dont on soupçonne qu'il double un existant. */
  candidateNpi: text('candidate_npi').notNull(),
  /** Les candidats et leur score, tels que présentés à l'agent. */
  suggestions: jsonb('suggestions').notNull().$type<unknown[]>(),
  raisedBy: text('raised_by').notNull(),
  /** `pending` · `merged` · `rejected` · `escalated`. */
  status: text('status').notNull().default('pending'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: text('resolved_by'),
  resolutionNote: text('resolution_note'),
  priority: smallint('priority').notNull().default(5),
});

/**
 * Paires examinées et jugées DISTINCTES par un agent.
 *
 * Existe pour une seule raison : la FATIGUE D'ALERTE. Sans cette table, la
 * prochaine admission de l'une des deux personnes rouvrirait exactement la
 * même revue, puis une troisième — et l'agent finirait par valider sans lire.
 * C'est le mode de défaillance documenté du contrôle d'allergie, transposé à
 * l'identité.
 *
 * La paire est ORDONNÉE (`npi_a < npi_b`, contrainte en base) : « A n'est pas
 * B » et « B n'est pas A » sont le même fait, et le stocker deux fois
 * laisserait exister un état où l'un des deux sens manque.
 */
export const identityNotDuplicate = pgTable('identity_not_duplicate', {
  npiA: text('npi_a').notNull(),
  npiB: text('npi_b').notNull(),
  decidedBy: text('decided_by').notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
  justification: text('justification').notNull(),
});

// ---------------------------------------------------------------------------
// Registre de pointeurs
// ---------------------------------------------------------------------------

/**
 * Où trouver quoi, pour qui — et RIEN D'AUTRE.
 *
 * Une ligne dit : « l'établissement X détient, pour le patient N, un document
 * de tel type daté de tel jour ». Aucun résultat, aucun diagnostic, aucun
 * texte clinique. C'est le principe 1 du projet.
 *
 * L'index unique `(owner_org, resource_id)` est la clé d'idempotence : un nœud
 * qui reprend après une coupure renvoie le même lot, et rejouer doit être sans
 * effet.
 *
 * `type_code` vaut `masque` pour les documents à confidentialité renforcée.
 * Le masquage est fait par le NŒUD avant émission : ce que le national ne doit
 * pas savoir ne doit jamais lui parvenir. Masquer à la lecture reviendrait à
 * stocker d'abord, et ce qui est stocké finit par fuir.
 */
export const documentIndex = pgTable('document_index', {
  id: uuid('id').primaryKey().defaultRandom(),
  npi: text('npi').notNull(),
  ownerOrg: text('owner_org').notNull(),
  resourceId: uuid('resource_id').notNull(),
  resourceType: text('resource_type').notNull(),
  typeCode: text('type_code').notNull(),
  typeSystem: text('type_system').notNull(),
  typeDisplay: text('type_display'),
  clinicalDate: timestamp('clinical_date', { withTimezone: true }).notNull(),
  indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
  confidentiality: text('confidentiality').notNull().default('normal'),
  status: text('status').notNull().default('current'),
});

// ---------------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------------

/**
 * Journal national, chaîné par hachage — même dispositif que l'hôpital.
 *
 * Il trace les accès à l'INDEX, pas aux soins : qui a demandé la résolution
 * de quelle identité, depuis quel établissement. C'est le seul endroit d'où
 * l'on pourrait déduire qu'une personne a consulté quelque part, ce qui en
 * fait une donnée sensible à part entière.
 */
export const nationalAudit = pgTable('national_audit', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  npi: text('npi'),
  requesterOrg: text('requester_org').notNull(),
  requesterId: uuid('requester_id'),
  ownerOrg: text('owner_org'),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  breakGlassReason: text('break_glass_reason'),
  details: jsonb('details').notNull().$type<Record<string, unknown>>().default({}),
  prevHash: bytea('prev_hash'),
  hash: bytea('hash').notNull(),
});
