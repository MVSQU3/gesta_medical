-- =====================================================================
-- 009 — L'outbox est alimentee par la BASE, plus par l'application
-- =====================================================================
--
-- DEFAUT CORRIGE ICI.
--
-- `FhirRepository.create()` inscrivait le pointeur dans `sync_outbox`. Mais le
-- module parcours ecrit ses Encounter par un INSERT direct, a l'interieur de
-- la transaction qui affecte aussi le lit — il contournait donc le seul
-- endroit qui alimentait l'outbox.
--
-- Consequence : TOUTES les venues ouvertes par la voie normale n'etaient
-- jamais publiees au national. Sans erreur, sans alerte. Le registre national
-- serait reste vide de la moitie de ce qu'il devait contenir, et personne
-- n'aurait su lequel des deux chemins etait fautif.
--
-- Exposer la fonction d'enfilement pour que parcours l'appelle aurait corrige
-- le symptome du jour. Le module suivant serait retombe dans le meme trou.
--
-- La garantie appartient donc a la base, comme les RULE append-only et la
-- contrainte EXCLUDE des lits : AUCUN chemin d'ecriture ne peut la contourner.

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Quels types sont publies au national
-- ---------------------------------------------------------------------
--
-- En table, pas en dur dans la fonction : ajouter un type publiable est une
-- decision de parametrage, et §5.6 dit ou vit ce genre de connaissance.
CREATE TABLE nationally_indexed_type (
  resource_type text PRIMARY KEY,
  rationale     text NOT NULL
);

COMMENT ON TABLE nationally_indexed_type IS
  'Types de ressources dont un POINTEUR est publie a l index national. Jamais le contenu.';

INSERT INTO nationally_indexed_type (resource_type, rationale) VALUES
  ('DocumentReference', 'Compte rendu, courrier, resultat : ce qu un confrere cherchera.'),
  ('DiagnosticReport',  'Resultat d examen. Le pointeur dit qu il existe, pas ce qu il contient.'),
  ('Encounter',         'Une venue signale un passage : c est le fil du parcours inter-etablissement.')
ON CONFLICT (resource_type) DO NOTHING;

INSERT INTO reference_table (table_name, rationale) VALUES
  ('nationally_indexed_type',
   'Types publies au national. Vider cette table arrete silencieusement toute synchronisation.')
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------
-- 2. Le declencheur
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION enfiler_pointeur_national()
RETURNS trigger AS $$
DECLARE
  type_code text;
  confidentialite text;
BEGIN
  -- Rien a publier pour un type non indexe au national.
  IF NOT EXISTS (
    SELECT 1 FROM nationally_indexed_type WHERE resource_type = NEW.resource_type
  ) THEN
    RETURN NEW;
  END IF;

  -- Sans patient identifiable, un pointeur national ne designe personne : il
  -- est inutilisable et pollue le registre.
  IF NEW.patient_ref IS NULL THEN
    RETURN NEW;
  END IF;

  -- Une ressource supprimee logiquement ne se publie pas.
  IF NEW.deleted THEN
    RETURN NEW;
  END IF;

  -- Type de document, JAMAIS de contenu clinique. On prend le premier codage
  -- disponible selon la forme de la ressource.
  type_code := COALESCE(
    NEW.content #>> '{type,coding,0,code}',
    NEW.content #>> '{code,coding,0,code}',
    NEW.content #>> '{class,code}'
  );

  confidentialite := COALESCE(NEW.content #>> '{meta,security,0,code}', 'normal');

  INSERT INTO sync_outbox (resource_id, resource_type, patient_npi, payload)
  VALUES (
    NEW.id,
    NEW.resource_type,
    -- Le NPI n'est PAS resolu ici : une admission hors ligne n'en a pas encore.
    -- Le publieur le resout au moment d'emettre, ce qui rend le mode hors
    -- ligne reellement rattrapable.
    NULL,
    jsonb_build_object(
      'ownerOrg',        NEW.owner_org,
      'resourceId',      NEW.id,
      'resourceType',    NEW.resource_type,
      'typeCode',        type_code,
      'typeSystem',      COALESCE(
                           NEW.content #>> '{type,coding,0,system}',
                           NEW.content #>> '{code,coding,0,system}'),
      'typeDisplay',     COALESCE(
                           NEW.content #>> '{type,coding,0,display}',
                           NEW.content #>> '{code,coding,0,display}'),
      'confidentiality', confidentialite,
      'clinicalDate',    COALESCE(NEW.clinical_date, NEW.last_updated)
    )
  );

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- INSERT et UPDATE : une ressource amendee change de date et parfois de
-- statut ; le pointeur national doit suivre. L idempotence cote national
-- (unique sur owner_org, resource_id) absorbe la republication.
CREATE TRIGGER fhir_resource_enfiler_pointeur
  AFTER INSERT OR UPDATE ON fhir_resource
  FOR EACH ROW EXECUTE FUNCTION enfiler_pointeur_national();

COMMIT;
