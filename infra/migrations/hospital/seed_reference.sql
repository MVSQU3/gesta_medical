-- =====================================================================
-- Données de RÉFÉRENCE du nœud hospitalier.
--
-- Ce ne sont pas des données de test : ce sont des paramètres de
-- fonctionnement sans lesquels l'application refuse toute sortie de patient
-- et ferme la fenêtre d'accès post-sortie.
--
-- Idempotent (ON CONFLICT DO NOTHING) : rejouable à volonté, notamment après
-- un nettoyage de base de développement.
--
--   psql -U dmpn -d dmpn_hospital -f infra/migrations/hospital/seed_reference.sql
--
-- ⚠ Les scripts de vérification excluent explicitement ces deux tables de
-- leur TRUNCATE. Les vider casse la sortie de venue et l'accès post-sortie —
-- symptôme observé : « motif de sortie inconnu » et 403 après une sortie.
-- =====================================================================

INSERT INTO discharge_disposition (code, label, is_death) VALUES
  ('home',           'Retour à domicile',                     false),
  ('transfer',       'Transfert vers un autre établissement',  false),
  ('against-advice', 'Sortie contre avis médical',             false),
  ('referral',       'Orientation vers une consultation',      false),
  ('deceased',       'Décès',                                  true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO access_policy_setting (key, value_days, rationale) VALUES
  ('post_discharge_access_days', 30,
   'Retour des résultats de laboratoire, rédaction du courrier de sortie et suivi immédiat. Au-delà : nouvelle venue ou bris de glace.'),
  ('consent_cache_stale_days', 7,
   'Au-delà, la copie locale du consentement est jugée périmée : l''accès reste accordé mais marqué dégradé dans l''audit.')
ON CONFLICT (key) DO NOTHING;
