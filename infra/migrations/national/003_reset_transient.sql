-- =====================================================================
-- 003 — Registre des tables de reference, cote national
-- =====================================================================
--
-- Portage du dispositif hospitalier (migration 007) vers la base nationale,
-- pour la meme raison et apres le meme incident.
--
-- Le script infra/verify/national.sql vidait la base avec une liste
-- d'exceptions ecrite en dur — et cette liste nommait « discharge_disposition »
-- et « access_policy_setting », qui sont des tables HOSPITALIERES. Elles
-- n'existent pas ici. La liste ne protegeait donc rien du tout, et le
-- nettoyage emportait l'annuaire des etablissements a chaque execution.
--
-- Consequence concrete : plus aucun etablissement enrole, donc plus aucun
-- noeud capable d'interroger le registre national. Le symptome serait apparu
-- ailleurs, sous la forme d'un 403 « etablissement non enrole » parfaitement
-- incomprehensible.
--
-- La connaissance « cette table est du parametrage » appartient a la table,
-- pas aux scripts qui la cotoient.

CREATE TABLE IF NOT EXISTS reference_table (
  table_name  text PRIMARY KEY,
  rationale   text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE reference_table IS
  'Tables de parametrage a preserver lors d un nettoyage. Toute nouvelle table de reference s y inscrit dans sa PROPRE migration.';

INSERT INTO reference_table (table_name, rationale) VALUES
  ('reference_table', 'Le registre lui-meme : sans lui, le premier nettoyage emporte tous les autres.'),
  ('organization',    'Annuaire des etablissements accredites. C est un CONTROLE D ACCES : national_audit y a une cle etrangere, et sans trace aucune operation n est possible. Vider cette table retire a tous les noeuds leur habilitation.')
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------
-- Vide les donnees transitoires en preservant le parametrage.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION dmpn_reset_transient_national()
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
    -- TRUNCATE et non DELETE : national_audit est protege par des RULE qui
    -- neutralisent DELETE. C est voulu, et c est pourquoi le role applicatif
    -- ne doit disposer ni de TRUNCATE ni de la propriete des tables en
    -- production.
    EXECUTE format('TRUNCATE TABLE %I CASCADE', t);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION dmpn_reset_transient_national() IS
  'Vide les donnees transitoires de la base nationale en preservant les tables inscrites dans reference_table. Developpement uniquement.';
