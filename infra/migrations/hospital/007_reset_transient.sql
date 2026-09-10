-- =====================================================================
-- Distinguer les données de RÉFÉRENCE des données transitoires.
--
-- ────────────────────────────────────────────────────────────────────
-- LE DÉFAUT QUE CETTE MIGRATION CORRIGE
-- ────────────────────────────────────────────────────────────────────
-- Chaque script de vérification vidait la base avec une liste d'exceptions
-- écrite en dur :
--
--     WHERE tablename NOT IN ('discharge_disposition','access_policy_setting')
--
-- Cinq scripts, cinq copies de la même liste. Ajouter une table de
-- paramétrage — le formulaire médicamenteux, par exemple — obligeait à
-- éditer les cinq. En oublier un vidait le formulaire, et la vérification
-- suivante échouait avec un message qui n'a rien à voir : « médicament
-- absent du formulaire ».
--
-- La connaissance « cette table est du paramétrage » appartient à la table
-- elle-même, pas aux scripts qui la manipulent. On l'inscrit donc en base :
-- chaque migration qui crée une table de référence l'enregistre au même
-- endroit, et les scripts n'ont plus rien à savoir.
-- =====================================================================

CREATE TABLE reference_table (
  table_name  text PRIMARY KEY,
  -- Pourquoi cette table est du paramétrage. Sans justification, la liste
  -- se remplit de tables « qu'on préfère ne pas vider », et la distinction
  -- perd son sens.
  rationale   text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO reference_table (table_name, rationale) VALUES
  ('discharge_disposition',
   'Motifs de sortie. Vider cette table empêche toute clôture de venue.'),
  ('access_policy_setting',
   'Fenêtre d''accès post-sortie et péremption du consentement. Vider ferme l''accès post-sortie sans explication.'),
  ('medication',
   'Formulaire national codé ATC. Vider rend toute prescription impossible — et surtout tout contrôle d''allergie inopérant.'),
  ('allergy_cross_reactivity',
   'Règles de réaction croisée entre classes ATC. Vider fait disparaître les alertes de croisement sans aucun signal.'),
  ('reference_table',
   'Le registre lui-même.')
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------
-- Remise à zéro des données transitoires.
--
-- `TRUNCATE` et non `DELETE` : les RULE d'append-only neutralisent DELETE
-- sur le clinique et l'audit (cf. 001_fhir_core.sql). C'est précisément
-- pourquoi le rôle applicatif ne doit PAS détenir TRUNCATE en production.
--
-- Réservé au développement et aux vérifications. Cette fonction n'a aucune
-- raison d'exister sur une base de production, et son absence y est une
-- protection supplémentaire.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dmpn_reset_transient()
RETURNS integer AS $$
DECLARE
  t text;
  n integer := 0;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_tables
     WHERE schemaname = 'public'
       AND tablename NOT IN (SELECT table_name FROM reference_table)
  LOOP
    EXECUTE format('TRUNCATE TABLE %I CASCADE', t);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION dmpn_reset_transient() IS
  'Vide les données transitoires en préservant les tables enregistrées dans reference_table. Développement et vérifications uniquement.';
