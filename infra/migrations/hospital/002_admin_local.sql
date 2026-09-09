-- =====================================================================
-- Administratif et organisation interne d'un établissement.
--
-- Ces données ne sont PAS cliniques et ne sont PAS partagées nationalement :
-- les lits du CHU de Cocody ne regardent personne d'autre. Elles sont
-- donc modélisées en relationnel classique, pas en FHIR.
--
-- Règle de partage appliquée dans tout le projet :
--   clinique + partagé      → FHIR/JSONB  (001_fhir_core.sql)
--   identité + national     → relationnel (national/001_identity_mpi.sql)
--   organisation + local    → relationnel (ce fichier)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Index patient local
--
-- Le pont entre le numéro de dossier utilisé au guichet et le NPI national.
-- Il est LOCAL et fonctionne même si l'index national est injoignable :
-- c'est ce qui permet d'admettre un patient pendant une coupure réseau.
-- ---------------------------------------------------------------------
CREATE TABLE local_patient (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Numéro de dossier tel qu'imprimé sur la carte du patient.
  local_number  text        NOT NULL UNIQUE,

  -- NPI national. NULL tant que le rapprochement n'a pas eu lieu — cas normal
  -- d'une admission hors ligne. Le module sync le renseignera plus tard.
  npi           text,

  -- État du rapprochement avec le MPI national.
  --   pending  : pas encore soumis (hors ligne, ou file d'attente)
  --   matched  : NPI attribué
  --   review   : en zone grise, chez l'agent d'identitovigilance
  npi_status    text        NOT NULL DEFAULT 'pending'
                  CHECK (npi_status IN ('pending', 'matched', 'review')),

  -- Copie locale des traits d'identité : indispensable pour rechercher un
  -- patient au guichet sans réseau. Le MPI national reste la référence.
  family_name   text        NOT NULL,
  given_name    text,
  birth_date    text,
  gender        text,
  mother_name   text,
  phone         text,

  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text        NOT NULL,

  CONSTRAINT npi_status_consistency CHECK ((npi_status = 'matched') = (npi IS NOT NULL))
);

CREATE INDEX local_patient_npi_idx ON local_patient (npi) WHERE npi IS NOT NULL;
-- Recherche au guichet : nom mal orthographié, prononcé de mémoire.
CREATE INDEX local_patient_name_trgm_idx
  ON local_patient USING gin (family_name gin_trgm_ops);
-- File de rapprochement à rejouer quand le réseau revient.
CREATE INDEX local_patient_pending_idx
  ON local_patient (created_at) WHERE npi_status = 'pending';

-- ---------------------------------------------------------------------
-- 2. Utilisateurs et habilitations locales
--
-- L'authentification est déléguée à Keycloak (OIDC) ; cette table ne stocke
-- aucun mot de passe. Elle porte le rattachement au service et les
-- habilitations locales, que le moteur ABAC consulte à chaque requête.
-- ---------------------------------------------------------------------
CREATE TABLE app_user (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- `sub` du jeton OIDC : la clé de jointure avec Keycloak.
  subject_id    text        NOT NULL UNIQUE,
  -- Identifiant national du praticien, quand il en a un.
  practitioner_id uuid,

  display_name  text        NOT NULL,
  roles         text[]      NOT NULL DEFAULT '{}',
  active        boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT roles_known CHECK (
    roles <@ ARRAY['physician', 'nurse', 'midwife', 'pharmacist',
                   'lab-technician', 'admin-clerk', 'identity-officer']::text[]
  )
);

-- ---------------------------------------------------------------------
-- 3. Organisation interne : services et lits
-- ---------------------------------------------------------------------
CREATE TABLE ward (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text        NOT NULL UNIQUE,   -- 'CHIR-A', 'MAT', 'URG'
  name          text        NOT NULL,
  kind          text        NOT NULL
                  CHECK (kind IN ('urgences', 'medecine', 'chirurgie', 'maternite',
                                  'pediatrie', 'reanimation', 'consultation')),
  active        boolean     NOT NULL DEFAULT true
);

CREATE TABLE bed (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  ward_id       uuid        NOT NULL REFERENCES ward (id),
  label         text        NOT NULL,
  status        text        NOT NULL DEFAULT 'free'
                  CHECK (status IN ('free', 'occupied', 'cleaning', 'out-of-service')),
  UNIQUE (ward_id, label)
);

-- ---------------------------------------------------------------------
-- 4. Affectation d'un séjour à un lit
--
-- L'Encounter FHIR porte le séjour clinique ; cette table porte la logistique.
-- Séparer les deux évite de polluer la ressource clinique avec de
-- l'occupationnel, qui change plusieurs fois par jour.
-- ---------------------------------------------------------------------
CREATE TABLE bed_assignment (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Référence l'Encounter FHIR correspondant (fhir_resource.id).
  encounter_id  uuid        NOT NULL,
  bed_id        uuid        NOT NULL REFERENCES bed (id),
  started_at    timestamptz NOT NULL DEFAULT now(),
  ended_at      timestamptz,

  CONSTRAINT assignment_ordered CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- Un lit ne peut accueillir qu'un seul patient à la fois.
-- Contrainte d'exclusion sur intervalle temporel : la base refuse
-- physiquement le double-booking, plutôt que d'espérer que le code y pense.
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE bed_assignment ADD CONSTRAINT bed_no_overlap
  EXCLUDE USING gist (
    bed_id WITH =,
    tstzrange(started_at, coalesce(ended_at, 'infinity'::timestamptz)) WITH &&
  );

-- ---------------------------------------------------------------------
-- 5. Cache des dossiers distants
--
-- Quand un praticien consulte le dossier d'un patient détenu par un autre
-- établissement, la réponse est mise en cache brièvement. Objectif : ne pas
-- refaire dix appels réseau pendant une consultation, sur une liaison lente.
--
-- Durée volontairement courte : une donnée clinique périmée est dangereuse,
-- et le cache ne doit jamais devenir une copie permanente du dossier d'autrui.
-- ---------------------------------------------------------------------
CREATE TABLE remote_cache (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  npi           text        NOT NULL,
  owner_org     text        NOT NULL,
  resource_id   uuid        NOT NULL,
  content       jsonb       NOT NULL,
  fetched_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  -- Praticien à l'origine de la récupération : le cache reste imputable.
  fetched_by    uuid        NOT NULL,

  UNIQUE (owner_org, resource_id)
);

CREATE INDEX remote_cache_expiry_idx ON remote_cache (expires_at);
