/**
 * Description typée du schéma hospitalier, pour Drizzle.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE FICHIER NE CRÉE RIEN. Il DÉCRIT ce que les migrations SQL ont créé.
 * ────────────────────────────────────────────────────────────────────────
 *
 * La source de vérité du schéma reste `infra/migrations/hospital/*.sql`.
 * `drizzle-kit` n'est volontairement PAS utilisé pour générer le DDL, parce
 * qu'il ne sait pas exprimer ce dont ce schéma dépend :
 *
 *   - les `RULE` qui neutralisent DELETE sur les données cliniques et
 *     UPDATE/DELETE sur l'audit ;
 *   - le trigger d'historisation des versions ;
 *   - la contrainte `EXCLUDE` qui rend le double-booking d'un lit impossible ;
 *   - la vue récursive `patient_effective_npi` ;
 *   - les index partiels et les index GIN `jsonb_path_ops`.
 *
 * Laisser drizzle-kit régénérer le DDL supprimerait ces objets sans un mot.
 * Ce sont exactement les garanties vérifiées par `npm run db:verify` — donc
 * les plus coûteuses à perdre en silence.
 *
 * En contrepartie, ce fichier peut diverger du SQL. `infra/verify/schema-drift.mjs`
 * compare les deux et échoue si une colonne manque d'un côté ou de l'autre.
 */

import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  bigserial,
  customType,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** `bytea` n'a pas de type natif dans drizzle-orm : on le déclare une fois. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

// ---------------------------------------------------------------------------
// Ressources cliniques
// ---------------------------------------------------------------------------

export const fhirResource = pgTable('fhir_resource', {
  id: uuid('id').primaryKey().defaultRandom(),
  resourceType: text('resource_type').notNull(),
  versionId: integer('version_id').notNull().default(1),
  lastUpdated: timestamp('last_updated', { withTimezone: true }).notNull().defaultNow(),
  deleted: boolean('deleted').notNull().default(false),
  content: jsonb('content').notNull().$type<Record<string, unknown>>(),
  ownerOrg: text('owner_org').notNull(),

  // Colonnes GÉNÉRÉES par PostgreSQL à partir de `content`. Déclarées ici en
  // lecture seule : les typer comme insérables inviterait à les écrire, ce que
  // la base refuserait à l'exécution.
  // L'expression est reproduite fidèlement depuis 001_fhir_core.sql : ce
  // fichier documente ce que la base calcule, il ne le redéfinit pas.
  patientRef: text('patient_ref').generatedAlwaysAs(
    sql`content #>> '{subject,reference}'`,
  ),
  encounterRef: text('encounter_ref').generatedAlwaysAs(
    sql`content #>> '{encounter,reference}'`,
  ),
  status: text('status').generatedAlwaysAs(sql`content ->> 'status'`),
  /** Fin de venue. NULL = venue toujours ouverte. Voir 005_parcours.sql. */
  periodEnd: timestamp('period_end', { withTimezone: true }).generatedAlwaysAs(
    sql`fhir_instant(content #>> '{period,end}')`,
  ),
  clinicalDate: timestamp('clinical_date', { withTimezone: true }).generatedAlwaysAs(
    sql`fhir_instant(COALESCE(
          content ->> 'effectiveDateTime',
          content #>> '{effectivePeriod,start}',
          content ->> 'authoredOn',
          content ->> 'date',
          content #>> '{period,start}'))`,
  ),
});

export const fhirResourceHistory = pgTable('fhir_resource_history', {
  id: uuid('id').notNull(),
  versionId: integer('version_id').notNull(),
  resourceType: text('resource_type').notNull(),
  content: jsonb('content').notNull().$type<Record<string, unknown>>(),
  deleted: boolean('deleted').notNull().default(false),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  recordedBy: text('recorded_by').notNull(),
});

// ---------------------------------------------------------------------------
// Synchronisation
// ---------------------------------------------------------------------------

export const syncOutbox = pgTable('sync_outbox', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  resourceId: uuid('resource_id').notNull(),
  resourceType: text('resource_type').notNull(),
  patientNpi: text('patient_npi'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  payload: jsonb('payload').notNull().$type<Record<string, unknown>>(),
});

/**
 * Registre des communications SORTANTES — ce qui est parti vers un autre
 * établissement, et vers qui.
 *
 * Distinct de `audit_event` à dessein : celui-ci répond à la question du
 * patient (« quelles de mes données ont quitté cet hôpital ? »), pas à celle
 * de l'exploitant. Voir 010_partage_inter_etablissement.sql.
 */
export const externalDisclosure = pgTable('external_disclosure', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  requesterOrg: text('requester_org').notNull(),
  requesterActor: text('requester_actor').notNull(),
  resourceId: uuid('resource_id').notNull(),
  resourceType: text('resource_type').notNull(),
  patientNpi: text('patient_npi'),
  outcome: text('outcome').notNull(),
  reason: text('reason').notNull(),
  statedPurpose: text('stated_purpose'),
  careAsserted: boolean('care_asserted').notNull().default(true),
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export const auditEvent = pgTable('audit_event', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  actor: text('actor').notNull(),
  actorOrg: text('actor_org').notNull(),
  action: text('action').notNull(),
  patientNpi: text('patient_npi'),
  resourceId: uuid('resource_id'),
  outcome: text('outcome').notNull(),
  breakGlassReason: text('break_glass_reason'),
  details: jsonb('details').notNull().$type<Record<string, unknown>>().default({}),
  prevHash: bytea('prev_hash'),
  hash: bytea('hash').notNull(),
});

// ---------------------------------------------------------------------------
// Identité locale
// ---------------------------------------------------------------------------

export const localPatient = pgTable('local_patient', {
  id: uuid('id').primaryKey().defaultRandom(),
  localNumber: text('local_number').notNull(),
  npi: text('npi'),
  npiStatus: text('npi_status').notNull().default('pending'),
  familyName: text('family_name').notNull(),
  givenName: text('given_name'),
  birthDate: text('birth_date'),
  gender: text('gender'),
  motherName: text('mother_name'),
  phone: text('phone'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  /** Ressource FHIR Patient correspondante. Voir 004_admission.sql. */
  patientResourceId: uuid('patient_resource_id'),
});

/**
 * Trace des propositions de doublons faites à l'agent d'accueil.
 *
 * Sans elle, un doublon découvert six mois plus tard est inexplicable : on ne
 * saurait pas si l'agent avait été alerté et a passé outre, ou si le moteur
 * n'avait rien proposé. Dans le premier cas c'est un problème de formation,
 * dans le second un problème de seuils — et les deux se corrigent différemment.
 */
export const admissionDuplicateReview = pgTable('admission_duplicate_review', {
  id: uuid('id').primaryKey().defaultRandom(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  localPatientId: uuid('local_patient_id').notNull(),
  candidates: jsonb('candidates').notNull().$type<unknown[]>(),
  decision: text('decision').notNull(),
});

// ---------------------------------------------------------------------------
// Consentement répliqué
// ---------------------------------------------------------------------------

export const consentCache = pgTable('consent_cache', {
  id: uuid('id').primaryKey().defaultRandom(),
  npi: text('npi').notNull(),
  kind: text('kind').notNull(),
  targetOrg: text('target_org'),
  targetPractitioner: text('target_practitioner'),
  validFrom: timestamp('valid_from', { withTimezone: true }).notNull(),
  validUntil: timestamp('valid_until', { withTimezone: true }),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const consentSyncState = pgTable('consent_sync_state', {
  npi: text('npi').primaryKey(),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }).notNull().defaultNow(),
  ruleCount: integer('rule_count').notNull().default(0),
});

// ---------------------------------------------------------------------------
// Organisation interne
// ---------------------------------------------------------------------------

export const appUser = pgTable('app_user', {
  id: uuid('id').primaryKey().defaultRandom(),
  subjectId: text('subject_id').notNull(),
  practitionerId: uuid('practitioner_id'),
  displayName: text('display_name').notNull(),
  roles: text('roles').array().notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const ward = pgTable('ward', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  active: boolean('active').notNull().default(true),
});

export const bed = pgTable('bed', {
  id: uuid('id').primaryKey().defaultRandom(),
  wardId: uuid('ward_id').notNull(),
  label: text('label').notNull(),
  status: text('status').notNull().default('free'),
});

export const bedAssignment = pgTable('bed_assignment', {
  id: uuid('id').primaryKey().defaultRandom(),
  encounterId: uuid('encounter_id').notNull(),
  bedId: uuid('bed_id').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
});

export const remoteCache = pgTable('remote_cache', {
  id: uuid('id').primaryKey().defaultRandom(),
  npi: text('npi').notNull(),
  ownerOrg: text('owner_org').notNull(),
  resourceId: uuid('resource_id').notNull(),
  content: jsonb('content').notNull().$type<Record<string, unknown>>(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  fetchedBy: uuid('fetched_by').notNull(),
});

// ---------------------------------------------------------------------------
// Parcours de soin
// ---------------------------------------------------------------------------

/**
 * Motifs de sortie.
 *
 * Table de référence plutôt qu'un CHECK en base : les nomenclatures
 * nationales évoluent, et un CHECK impose une migration à chaque ajout.
 */
export const dischargeDisposition = pgTable('discharge_disposition', {
  code: text('code').primaryKey(),
  label: text('label').notNull(),
  isDeath: boolean('is_death').notNull().default(false),
  active: boolean('active').notNull().default(true),
});

/**
 * Paramètres de politique d'accès, en base plutôt qu'en dur dans le code.
 *
 * Ce sont des arbitrages cliniques et réglementaires — ils relèvent de la
 * tutelle, pas d'un déploiement applicatif. Les stocker ici permet de les
 * ajuster sans livrer une nouvelle version.
 */
export const accessPolicySetting = pgTable('access_policy_setting', {
  key: text('key').primaryKey(),
  valueDays: integer('value_days').notNull(),
  rationale: text('rationale').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Prescription et sécurité médicamenteuse
// ---------------------------------------------------------------------------

/**
 * Formulaire national, codé ATC.
 *
 * Le code ATC n'est pas décoratif : sans lui, aucun contrôle d'allergie
 * n'est possible. Un médicament saisi en texte libre ne se rapproche
 * d'aucune allergie enregistrée.
 */
export const medication = pgTable('medication', {
  code: text('code').primaryKey(),
  label: text('label').notNull(),
  atcCode: text('atc_code').notNull(),
  form: text('form'),
  strength: text('strength'),
  isEssential: boolean('is_essential').notNull().default(false),
  active: boolean('active').notNull().default(true),
});

/**
 * Réactions croisées entre classes ATC voisines.
 *
 * Complète le préfixe ATC, qui ne détecte que les croisements INTERNES à
 * une classe. `validatedBy` NULL = règle non relue par un pharmacien : elle
 * peut alerter, jamais bloquer (voir libs/clinical-safety).
 */
export const allergyCrossReactivity = pgTable('allergy_cross_reactivity', {
  id: uuid('id').primaryKey().defaultRandom(),
  allergenAtc: text('allergen_atc').notNull(),
  reactiveAtc: text('reactive_atc').notNull(),
  likelihood: text('likelihood').notNull(),
  rationale: text('rationale').notNull(),
  validatedBy: text('validated_by'),
  validatedAt: timestamp('validated_at', { withTimezone: true }),
});

/**
 * Passages outre une alerte d'allergie.
 *
 * Trace de gouvernance clinique : sans elle, impossible de distinguer un
 * contournement justifié d'un clic réflexe, ni de mesurer la fatigue
 * d'alerte — un taux de passage outre très élevé accuse les règles, pas
 * les prescripteurs.
 */
export const prescriptionOverride = pgTable('prescription_override', {
  id: uuid('id').primaryKey().defaultRandom(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  prescriber: text('prescriber').notNull(),
  prescriberOrg: text('prescriber_org').notNull(),
  patientNpi: text('patient_npi'),
  resourceId: uuid('resource_id'),
  medicationCode: text('medication_code').notNull(),
  alerts: jsonb('alerts').notNull().$type<unknown[]>(),
  justification: text('justification').notNull(),
});
