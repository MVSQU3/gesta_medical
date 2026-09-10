-- =====================================================================
-- 008 — patient_ref doit suivre FHIR, pas une seule de ses conventions
-- =====================================================================
--
-- DEFAUT CORRIGE ICI, et il touchait la securite du patient.
--
-- patient_ref n etait derive que de {subject,reference}. Or FHIR R4 ne
-- nomme pas ce champ de la meme facon partout : Observation, Condition et
-- Encounter portent « subject », mais AllergyIntolerance et Immunization
-- portent « patient ». Une AllergyIntolerance ecrite de facon CONFORME
-- etait donc rattachee a personne.
--
-- Consequence exacte : le controle d allergie interroge les ressources du
-- patient par patient_ref. Une allergie conforme restait invisible, le
-- controle repondait « statut allergique INCONNU », et l amoxicilline
-- passait chez un allergique a la penicilline. Le pire mode de defaillance
-- possible pour ce module : silencieux, et du cote permissif.
--
-- Pourquoi les tests ne l ont pas vu : infra/verify/prescription.mjs
-- inserait les allergies en SQL direct avec « subject », en contournant
-- l API. Un test qui contourne le chemin reel ne teste pas le chemin reel.
-- La verification passe desormais par POST /fhir/AllergyIntolerance.
--
-- COALESCE et non un remplacement : « subject » reste la forme correcte
-- pour la majorite des ressources, et les donnees deja ecrites la portent.

BEGIN;

-- La colonne est generee : on ne peut pas la redefinir en place. Les index
-- qui en dependent tombent avec elle, il faut donc tous les recreer.
DROP INDEX IF EXISTS fhir_resource_patient_timeline_idx;
DROP INDEX IF EXISTS fhir_resource_timeline_idx;
DROP INDEX IF EXISTS fhir_resource_encounter_window_idx;

ALTER TABLE fhir_resource DROP COLUMN patient_ref;

ALTER TABLE fhir_resource
  ADD COLUMN patient_ref text GENERATED ALWAYS AS (
    COALESCE(
      content #>> '{subject,reference}',
      content #>> '{patient,reference}'
    )
  ) STORED;

CREATE INDEX fhir_resource_patient_timeline_idx
  ON fhir_resource (resource_type, patient_ref, clinical_date DESC)
  WHERE deleted = false;

CREATE INDEX fhir_resource_timeline_idx
  ON fhir_resource (patient_ref, clinical_date DESC)
  WHERE deleted = false;

CREATE INDEX fhir_resource_encounter_window_idx
  ON fhir_resource (patient_ref, period_end DESC)
  WHERE resource_type = 'Encounter' AND deleted = false;

COMMIT;
