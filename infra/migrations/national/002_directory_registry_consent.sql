-- =====================================================================
-- Annuaire, registre de documents et consentement.
--
-- Rappel structurant : ce schéma ne contient AUCUNE donnée clinique.
-- `document_index` stocke des POINTEURS — « le patient X a un compte-rendu
-- de type Y, daté du Z, détenu par l'établissement W ». Le contenu ne quitte
-- jamais l'établissement détenteur sans requête autorisée.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Annuaire des établissements
-- ---------------------------------------------------------------------
CREATE TABLE organization (
  id            text        PRIMARY KEY,          -- 'CHU-COCODY', 'CHU-BOUAKE'
  name          text        NOT NULL,
  kind          text        NOT NULL
                  CHECK (kind IN ('chu', 'hopital-regional', 'centre-medical',
                                  'dispensaire', 'laboratoire', 'pharmacie')),
  region        text,
  active        boolean     NOT NULL DEFAULT true,

  -- URL du nœud FHIR de l'établissement. C'est ce qui rend la fédération
  -- possible : le registre dit QUI détient la donnée, l'annuaire dit OÙ
  -- aller la chercher.
  fhir_endpoint text,
  -- Empreinte du certificat client mTLS : un établissement ne peut interroger
  -- le réseau qu'avec un certificat enregistré ici.
  cert_thumbprint text,

  joined_at     timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 2. Annuaire des professionnels
--
-- Un praticien est national (il garde son identité en changeant d'hôpital),
-- ses rattachements sont locaux et datés.
-- ---------------------------------------------------------------------
CREATE TABLE practitioner (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Numéro d'inscription à l'ordre professionnel, quand il existe.
  registration_number text UNIQUE,
  family_name   text        NOT NULL,
  given_name    text        NOT NULL,
  active        boolean     NOT NULL DEFAULT true
);

CREATE TABLE practitioner_role (
  id              uuid      PRIMARY KEY DEFAULT gen_random_uuid(),
  practitioner_id uuid      NOT NULL REFERENCES practitioner (id),
  organization_id text      NOT NULL REFERENCES organization (id),
  role            text      NOT NULL
                    CHECK (role IN ('physician', 'nurse', 'midwife', 'pharmacist',
                                    'lab-technician', 'admin-clerk', 'identity-officer')),
  specialty       text,
  period_start    date      NOT NULL DEFAULT current_date,
  -- NULL = rattachement toujours en cours.
  period_end      date,

  CONSTRAINT period_valid CHECK (period_end IS NULL OR period_end >= period_start)
);

-- Le contrôle d'accès interroge cette table à CHAQUE requête clinique :
-- « ce praticien exerce-t-il encore, et avec quel rôle ? »
CREATE INDEX practitioner_role_active_idx
  ON practitioner_role (practitioner_id, organization_id)
  WHERE period_end IS NULL;

-- ---------------------------------------------------------------------
-- 3. Registre national de documents — POINTEURS UNIQUEMENT
--
-- Équivalent du `DocumentReference` FHIR, réduit à ses métadonnées.
-- C'est la table qui permet de « suivre une personne toute sa vie » :
-- elle seule sait qu'un patient soigné à Bouaké en 2019 a un dossier au CHU.
-- ---------------------------------------------------------------------
CREATE TABLE document_index (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  npi           text        NOT NULL REFERENCES patient_identity (npi),

  -- Établissement détenteur : c'est lui qu'il faudra interroger.
  owner_org     text        NOT NULL REFERENCES organization (id),
  -- Identifiant de la ressource DANS le système du détenteur.
  resource_id   uuid        NOT NULL,
  resource_type text        NOT NULL,   -- DocumentReference, DiagnosticReport...

  -- Typage clinique, en terminologie standard (LOINC de préférence).
  type_code     text        NOT NULL,
  type_system   text        NOT NULL DEFAULT 'http://loinc.org',
  type_display  text,

  clinical_date timestamptz NOT NULL,
  indexed_at    timestamptz NOT NULL DEFAULT now(),

  -- Niveau de confidentialité : conditionne qui peut seulement SAVOIR que ce
  -- document existe. Un document 'very-restricted' (psychiatrie, VIH) n'est
  -- même pas listé aux praticiens non habilités : masquer son existence fait
  -- partie du secret.
  confidentiality text      NOT NULL DEFAULT 'normal'
                    CHECK (confidentiality IN ('normal', 'restricted', 'very-restricted')),

  status        text        NOT NULL DEFAULT 'current'
                  CHECK (status IN ('current', 'superseded', 'entered-in-error')),

  -- Un même document ne doit être indexé qu'une fois, même si l'outbox
  -- rejoue l'événement après une coupure réseau. C'est la clé d'idempotence
  -- de toute la synchronisation.
  UNIQUE (owner_org, resource_id)
);

-- Requête centrale du partage : « tout l'historique de ce patient,
-- du plus récent au plus ancien ».
CREATE INDEX document_index_patient_idx
  ON document_index (npi, clinical_date DESC)
  WHERE status = 'current';

CREATE INDEX document_index_type_idx
  ON document_index (npi, type_code, clinical_date DESC)
  WHERE status = 'current';

-- ---------------------------------------------------------------------
-- 4. Consentement et opposition
--
-- Modèle par défaut : le partage est autorisé au sein du réseau de soins,
-- et le patient peut s'y OPPOSER (opt-out), globalement ou établissement
-- par établissement. C'est le modèle qui fonctionne en santé publique :
-- un opt-in strict laisse les dossiers vides le jour de l'urgence.
--
-- Le patient peut aussi désigner nommément un praticien (médecin traitant),
-- ce qui ouvre l'accès hors prise en charge active.
-- ---------------------------------------------------------------------
CREATE TABLE consent (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  npi           text        NOT NULL REFERENCES patient_identity (npi),

  kind          text        NOT NULL
                  CHECK (kind IN ('objection',        -- opposition au partage
                                  'designation',      -- praticien désigné
                                  'authorization')),  -- autorisation explicite

  -- Cible de la règle. NULL = s'applique à tout le réseau.
  target_org    text        REFERENCES organization (id),
  target_practitioner uuid  REFERENCES practitioner (id),
  -- Restreint la règle à une catégorie de données (LOINC/SNOMED), sinon NULL.
  target_category text,

  recorded_at   timestamptz NOT NULL DEFAULT now(),
  -- Qui a recueilli le consentement : traçabilité juridique indispensable.
  recorded_by   text        NOT NULL,
  -- Support de la preuve : formulaire signé, enregistrement, déclaration orale.
  evidence      text,

  valid_from    timestamptz NOT NULL DEFAULT now(),
  -- NULL = sans limite de durée. Une révocation ferme la période, elle
  -- n'efface pas la ligne : il faut pouvoir prouver ce qui était en vigueur
  -- au moment d'un accès contesté.
  valid_until   timestamptz,

  CONSTRAINT validity_ordered CHECK (valid_until IS NULL OR valid_until > valid_from),
  -- Une désignation vise forcément un praticien.
  CONSTRAINT designation_targets_practitioner CHECK (
    kind <> 'designation' OR target_practitioner IS NOT NULL
  )
);

-- Évalué à chaque accès clinique : doit rester très rapide.
CREATE INDEX consent_active_idx
  ON consent (npi, kind)
  WHERE valid_until IS NULL;

-- ---------------------------------------------------------------------
-- 5. Audit national — chaîne de hachage
--
-- Agrège les accès inter-établissements. L'audit local reste dans chaque
-- hôpital ; seul ce qui traverse une frontière d'établissement remonte ici.
-- ---------------------------------------------------------------------
CREATE TABLE national_audit (
  seq           bigserial   PRIMARY KEY,
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  npi           text        NOT NULL,
  requester_org text        NOT NULL REFERENCES organization (id),
  requester_id  uuid        REFERENCES practitioner (id),
  owner_org     text        REFERENCES organization (id),
  action        text        NOT NULL,
  outcome       text        NOT NULL CHECK (outcome IN ('success', 'denied', 'error')),
  break_glass_reason text,
  details       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  prev_hash     bytea,
  hash          bytea       NOT NULL
);

-- Le patient doit pouvoir consulter qui a accédé à son dossier : c'est un
-- droit, et c'est le meilleur garde-fou contre les accès abusifs.
CREATE INDEX national_audit_patient_idx ON national_audit (npi, occurred_at DESC);
CREATE INDEX national_audit_break_glass_idx
  ON national_audit (occurred_at DESC) WHERE break_glass_reason IS NOT NULL;

CREATE RULE national_audit_no_update AS ON UPDATE TO national_audit DO INSTEAD NOTHING;
CREATE RULE national_audit_no_delete AS ON DELETE TO national_audit DO INSTEAD NOTHING;
