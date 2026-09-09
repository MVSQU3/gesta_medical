-- =====================================================================
-- Parcours de soin : venues, lits, accès post-sortie.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Date de fin de venue, exposée comme colonne interrogeable.
--
-- Le contrôle d'accès doit répondre, à CHAQUE lecture clinique, à la
-- question « cette venue s'est-elle terminée, et quand ? ». Sans colonne
-- indexée, il faudrait déballer le JSONB à chaque fois — sur le chemin
-- critique de toutes les requêtes cliniques.
--
-- Même contrainte d'immuabilité que `clinical_date` : on réutilise
-- `fhir_instant()` (voir 001_fhir_core.sql).
-- ---------------------------------------------------------------------
ALTER TABLE fhir_resource
  ADD COLUMN period_end timestamptz
  GENERATED ALWAYS AS (fhir_instant(content #>> '{period,end}')) STORED;

-- Requête du contrôle d'accès : « ce praticien a-t-il une venue, active ou
-- récemment close, avec ce patient ? »
CREATE INDEX fhir_resource_encounter_window_idx
  ON fhir_resource (patient_ref, period_end DESC)
  WHERE resource_type = 'Encounter' AND deleted = false;

-- Vue « service » : qui est actuellement hospitalisé.
-- Index partiel : ne contient que les venues ouvertes, donc reste petit
-- même après des années d'activité.
CREATE INDEX fhir_resource_encounter_open_idx
  ON fhir_resource (owner_org, clinical_date DESC)
  WHERE resource_type = 'Encounter' AND deleted = false AND period_end IS NULL;

-- ---------------------------------------------------------------------
-- Motif de sortie.
--
-- Table de référence plutôt qu'un CHECK : les codes de sortie évoluent avec
-- les nomenclatures nationales, et un CHECK impose une migration à chaque
-- ajout. Une table se met à jour par un INSERT.
-- ---------------------------------------------------------------------
CREATE TABLE discharge_disposition (
  code        text PRIMARY KEY,
  label       text NOT NULL,
  -- Un décès ferme définitivement le dossier de venue et déclenche des
  -- obligations déclaratives : il doit être distinguable des autres sorties.
  is_death    boolean NOT NULL DEFAULT false,
  active      boolean NOT NULL DEFAULT true
);

INSERT INTO discharge_disposition (code, label, is_death) VALUES
  ('home',          'Retour à domicile',                    false),
  ('transfer',      'Transfert vers un autre établissement', false),
  ('against-advice','Sortie contre avis médical',            false),
  ('referral',      'Orientation vers une consultation',     false),
  ('deceased',      'Décès',                                 true);

-- ---------------------------------------------------------------------
-- Occupation des lits : compléter la table existante.
--
-- `bed_assignment` (002_admin_local.sql) porte déjà la contrainte EXCLUDE
-- qui rend le double-booking physiquement impossible. Il lui manquait un
-- index pour retrouver l'affectation courante d'une venue lors de la sortie.
-- ---------------------------------------------------------------------
CREATE INDEX bed_assignment_open_idx
  ON bed_assignment (encounter_id)
  WHERE ended_at IS NULL;

-- ---------------------------------------------------------------------
-- Fenêtre d'accès après la sortie.
--
-- ────────────────────────────────────────────────────────────────────
-- ARBITRAGE CLINIQUE, PAS TECHNIQUE
-- ────────────────────────────────────────────────────────────────────
-- Couper l'accès à la seconde où la venue est close serait absurde :
-- les résultats de laboratoire arrivent après la sortie, le courrier de
-- sortie se rédige après, le patient rappelle le lendemain, une réquisition
-- médico-légale peut arriver des mois plus tard.
--
-- Pire : les équipes cesseraient de clore les venues pour garder l'accès.
-- L'hôpital perdrait alors sa vision des lits occupés EN PLUS de sa
-- traçabilité. Une règle qu'on contourne est pire qu'une règle absente.
--
-- 30 jours : couvre le retour des examens et le suivi immédiat, sans
-- transformer une prise en charge ponctuelle en droit d'accès permanent.
-- Au-delà, il faut une nouvelle venue ou un bris de glace.
--
-- Ce seuil devrait être validé par la tutelle. Il est déclaré ici, en
-- paramètre, plutôt que codé en dur dans l'application.
-- ---------------------------------------------------------------------
CREATE TABLE access_policy_setting (
  key         text PRIMARY KEY,
  value_days  integer NOT NULL,
  rationale   text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO access_policy_setting (key, value_days, rationale) VALUES
  ('post_discharge_access_days', 30,
   'Retour des résultats de laboratoire, rédaction du courrier de sortie et suivi immédiat. Au-delà : nouvelle venue ou bris de glace.'),
  ('consent_cache_stale_days', 7,
   'Au-delà, la copie locale du consentement est jugée périmée : l''accès reste accordé mais marqué dégradé dans l''audit.');
