-- =====================================================================
-- Socle de persistance FHIR R4 pour un nœud hospitalier.
--
-- Principe : le corps de la ressource FHIR est stocké tel quel en JSONB.
-- Les paramètres de recherche sont exposés via des COLONNES GÉNÉRÉES,
-- donc toujours cohérentes avec le contenu — contrairement à des colonnes
-- alimentées par trigger ou par le code applicatif, qui finissent
-- systématiquement par diverger.
--
-- Ajouter un nouveau type de ressource FHIR ne demande aucune migration.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";  -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "pg_trgm";   -- recherche floue sur les noms

-- ---------------------------------------------------------------------
-- Conversion d'un dateTime FHIR en instant indexable.
--
-- `texte::timestamptz` dépend du paramètre TimeZone de la session : la même
-- chaîne donnerait deux valeurs différentes selon le client. PostgreSQL le
-- refuse donc, à juste titre, dans une colonne générée — un index construit
-- sur une expression non déterministe se corromprait silencieusement.
--
-- On interprète explicitement l'heure écrite comme UTC : `::timestamp` est
-- immuable, et `AT TIME ZONE` avec un fuseau littéral l'est aussi.
--
-- Conséquence assumée : un décalage horaire présent dans la chaîne
-- (`2024-03-12T14:30:00+02:00`) est ignoré, seule l'heure écrite compte.
-- Pour un déploiement en Afrique de l'Ouest (UTC+0, sans heure d'été) la
-- valeur est exacte. Si le système devait un jour couvrir plusieurs fuseaux,
-- c'est ici qu'il faudrait normaliser à l'écriture, pas à la lecture.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fhir_instant(txt text)
RETURNS timestamptz AS $$
  SELECT (txt::timestamp) AT TIME ZONE 'UTC';
$$ LANGUAGE sql IMMUTABLE PARALLEL SAFE;

-- ---------------------------------------------------------------------
-- Ressources FHIR — état courant
-- ---------------------------------------------------------------------
CREATE TABLE fhir_resource (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_type text        NOT NULL,
  version_id    integer     NOT NULL DEFAULT 1,
  last_updated  timestamptz NOT NULL DEFAULT now(),
  deleted       boolean     NOT NULL DEFAULT false,
  content       jsonb       NOT NULL,

  -- Établissement propriétaire de la donnée. Dans un modèle fédéré, une
  -- ressource appartient toujours à un et un seul établissement : c'est lui
  -- qui répond des accès et qui la sert aux autres.
  owner_org     text        NOT NULL,

  -- ---- Paramètres de recherche FHIR, dérivés du contenu ----
  patient_ref   text GENERATED ALWAYS AS
                  (content #>> '{subject,reference}') STORED,
  encounter_ref text GENERATED ALWAYS AS
                  (content #>> '{encounter,reference}') STORED,
  status        text GENERATED ALWAYS AS
                  (content ->> 'status') STORED,

  -- Date cliniquement pertinente. COALESCE parce que FHIR nomme ce champ
  -- différemment selon la ressource (effective[x], occurrence[x], date...).
  clinical_date timestamptz GENERATED ALWAYS AS
                  (fhir_instant(COALESCE(
                     content ->> 'effectiveDateTime',
                     content #>> '{effectivePeriod,start}',
                     content ->> 'authoredOn',
                     content ->> 'date',
                     content #>> '{period,start}'
                   ))) STORED,

  CONSTRAINT fhir_resource_type_matches_content
    CHECK (content ->> 'resourceType' = resource_type)
);

-- Requête dominante en pratique : « toutes les ressources de type T
-- pour le patient P, les plus récentes d'abord ».
CREATE INDEX fhir_resource_patient_timeline_idx
  ON fhir_resource (resource_type, patient_ref, clinical_date DESC)
  WHERE deleted = false;

-- Vue chronologique tous types confondus (la « frise » du dossier patient).
CREATE INDEX fhir_resource_timeline_idx
  ON fhir_resource (patient_ref, clinical_date DESC)
  WHERE deleted = false;

CREATE INDEX fhir_resource_encounter_idx
  ON fhir_resource (encounter_ref)
  WHERE deleted = false;

-- Recherche sur n'importe quel chemin JSON non anticipé.
-- jsonb_path_ops : index plus compact et plus rapide que le GIN par défaut,
-- au prix de ne supporter que l'opérateur de containment (@>) — suffisant ici.
CREATE INDEX fhir_resource_content_idx
  ON fhir_resource USING gin (content jsonb_path_ops);

-- ---------------------------------------------------------------------
-- Historique — append-only, jamais de UPDATE ni de DELETE
-- ---------------------------------------------------------------------
CREATE TABLE fhir_resource_history (
  id            uuid        NOT NULL,
  version_id    integer     NOT NULL,
  resource_type text        NOT NULL,
  content       jsonb       NOT NULL,
  deleted       boolean     NOT NULL DEFAULT false,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  -- Qui a produit cette version : indispensable pour l'imputabilité médicale.
  recorded_by   text        NOT NULL,
  PRIMARY KEY (id, version_id)
);

-- Toute écriture sur fhir_resource archive la version remplacée.
CREATE OR REPLACE FUNCTION fhir_archive_version() RETURNS trigger AS $$
BEGIN
  INSERT INTO fhir_resource_history (id, version_id, resource_type, content, deleted, recorded_by)
  VALUES (OLD.id, OLD.version_id, OLD.resource_type, OLD.content, OLD.deleted,
          COALESCE(current_setting('dmpn.actor', true), 'system'));
  NEW.version_id  := OLD.version_id + 1;
  NEW.last_updated := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER fhir_resource_archive
  BEFORE UPDATE ON fhir_resource
  FOR EACH ROW EXECUTE FUNCTION fhir_archive_version();

-- La suppression physique d'une donnée clinique est interdite.
-- Une donnée erronée se corrige par amendement (status = 'entered-in-error'),
-- jamais par effacement : le dossier doit rester une trace fidèle de ce qui
-- a été su et décidé au moment du soin.
CREATE RULE fhir_resource_no_delete AS
  ON DELETE TO fhir_resource DO INSTEAD NOTHING;

-- ⚠ LIMITE CONNUE DE CETTE PROTECTION
--
-- Une RULE intercepte DELETE, mais PAS `TRUNCATE`, qui court-circuite
-- entièrement le système de règles. L'append-only n'est donc garanti au
-- niveau SQL que contre DELETE.
--
-- La protection se complète obligatoirement par les privilèges : le rôle
-- applicatif ne doit jamais être propriétaire des tables ni disposer de
-- TRUNCATE (un propriétaire peut toujours tronquer, et peut même supprimer
-- la RULE). À déployer en production :
--
--   REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM dmpn_app;
--   ALTER TABLE fhir_resource OWNER TO dmpn_owner;   -- rôle distinct, hors appli
--
-- Ce point est vérifié par infra/verify/hospital.sql, qui utilise
-- délibérément TRUNCATE pour son propre nettoyage.

-- ---------------------------------------------------------------------
-- Outbox de synchronisation
--
-- Écrite dans la MÊME transaction que la donnée clinique. C'est ce qui
-- garantit qu'aucun événement n'est perdu et qu'aucun événement ne décrit
-- une donnée inexistante, sans avoir besoin de commit distribué.
-- ---------------------------------------------------------------------
CREATE TABLE sync_outbox (
  seq           bigserial   PRIMARY KEY,
  resource_id   uuid        NOT NULL,
  resource_type text        NOT NULL,
  patient_npi   text,
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  last_error    text,
  -- Métadonnées publiées vers l'index national. JAMAIS de contenu clinique.
  payload       jsonb       NOT NULL
);

-- Index partiel : le publieur ne balaie que la file en attente, qui reste
-- petite même quand la table a des dizaines de millions de lignes publiées.
CREATE INDEX sync_outbox_pending_idx
  ON sync_outbox (seq)
  WHERE published_at IS NULL;

-- ---------------------------------------------------------------------
-- Audit local — chaîne de hachage
--
-- Chaque entrée intègre le hachage de la précédente. Toute suppression ou
-- réécriture a posteriori rompt la chaîne et devient détectable.
-- ---------------------------------------------------------------------
CREATE TABLE audit_event (
  seq          bigserial   PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor        text        NOT NULL,
  actor_org    text        NOT NULL,
  action       text        NOT NULL,   -- read | create | update | search | export
  patient_npi  text,
  resource_id  uuid,
  outcome      text        NOT NULL,   -- success | denied | error
  -- Renseigné uniquement en cas de bris de glace : la justification saisie.
  break_glass_reason text,
  details      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  prev_hash    bytea,
  hash         bytea       NOT NULL
);

CREATE INDEX audit_event_patient_idx ON audit_event (patient_npi, occurred_at DESC);
CREATE INDEX audit_event_actor_idx   ON audit_event (actor, occurred_at DESC);

-- Les accès en bris de glace font l'objet d'une revue systématique :
-- index partiel dédié pour que cette revue reste instantanée.
CREATE INDEX audit_event_break_glass_idx
  ON audit_event (occurred_at DESC)
  WHERE break_glass_reason IS NOT NULL;

CREATE RULE audit_event_no_update AS ON UPDATE TO audit_event DO INSTEAD NOTHING;
CREATE RULE audit_event_no_delete AS ON DELETE TO audit_event DO INSTEAD NOTHING;
