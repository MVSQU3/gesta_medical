-- =====================================================================
-- Admission : numérotation locale des dossiers.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Séquence des numéros de dossier.
--
-- Générée LOCALEMENT, sans aucun appel réseau : l'admission doit aboutir
-- pendant une coupure. Une numérotation attribuée par un service central
-- rendrait le guichet dépendant de la connectivité, ce qui est exclu.
--
-- Pas de risque de collision entre établissements : le numéro est toujours
-- préfixé par le code de l'établissement, et il n'a de sens que localement.
-- L'identifiant qui traverse les frontières est le NPI, pas celui-ci.
-- ---------------------------------------------------------------------
CREATE SEQUENCE local_patient_number_seq START 1;

/**
 * Attribue le prochain numéro de dossier.
 *
 * Format : <ETABLISSEMENT>-<ANNÉE>-<séquence sur 6 chiffres>
 *   ex. CHU-COCODY-2026-000042
 *
 * L'année est incluse pour rester lisible par un agent d'accueil et pour
 * faciliter l'archivage. Elle n'est PAS une clé : la séquence ne se
 * réinitialise pas, donc deux dossiers ne peuvent jamais partager un numéro,
 * même à cheval sur deux années.
 */
CREATE OR REPLACE FUNCTION next_local_number(org_code text)
RETURNS text AS $$
  SELECT org_code || '-' || to_char(now(), 'YYYY') || '-' ||
         lpad(nextval('local_patient_number_seq')::text, 6, '0');
$$ LANGUAGE sql VOLATILE;

-- ---------------------------------------------------------------------
-- Lien entre le dossier local et la ressource FHIR Patient.
--
-- `local_patient` porte l'identité administrative (recherche au guichet,
-- rapprochement NPI) ; la ressource FHIR `Patient` porte l'identité clinique
-- et sert de sujet à toutes les autres ressources.
--
-- Les deux existent parce qu'elles répondent à des besoins différents : le
-- guichet cherche par nom approximatif sur des colonnes indexées, le clinique
-- référence un sujet stable. Ce lien évite de les faire diverger.
-- ---------------------------------------------------------------------
ALTER TABLE local_patient
  ADD COLUMN patient_resource_id uuid;

CREATE UNIQUE INDEX local_patient_resource_idx
  ON local_patient (patient_resource_id)
  WHERE patient_resource_id IS NOT NULL;

-- Recherche au guichet sur le prénom aussi, pas seulement le nom :
-- un agent tape souvent le prénom en premier.
CREATE INDEX local_patient_given_trgm_idx
  ON local_patient USING gin (given_name gin_trgm_ops);

-- ---------------------------------------------------------------------
-- Journal des propositions de rapprochement faites au guichet.
--
-- Quand l'agent crée un patient malgré des candidats similaires, on garde
-- la trace de ce qui lui a été proposé et de ce qu'il a choisi. Sans cela,
-- un doublon découvert six mois plus tard est inexplicable — et on ne peut
-- ni corriger la cause, ni former l'équipe.
-- ---------------------------------------------------------------------
CREATE TABLE admission_duplicate_review (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text        NOT NULL,
  -- Dossier finalement créé.
  local_patient_id uuid     NOT NULL REFERENCES local_patient (id),
  -- Candidats proposés, avec leur score et le détail par trait.
  candidates    jsonb       NOT NULL,
  -- Ce que l'agent a décidé : 'nouveau' (a ignoré les candidats)
  -- ou 'rattache' (a repris un dossier existant).
  decision      text        NOT NULL CHECK (decision IN ('nouveau', 'rattache'))
);

CREATE INDEX admission_duplicate_review_recent_idx
  ON admission_duplicate_review (created_at DESC);
