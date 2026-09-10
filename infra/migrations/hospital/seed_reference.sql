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

-- ---------------------------------------------------------------------
-- Formulaire : extrait de la liste nationale des médicaments essentiels.
--
-- Codage ATC obligatoire — c'est lui, et lui seul, qui rend le contrôle
-- d'allergie possible. Un médicament sans code ATC serait prescriptible
-- sans qu'aucune alerte ne puisse se déclencher.
--
-- Extrait volontairement court : il couvre les classes où les allergies
-- sont fréquentes et graves (bêta-lactamines, sulfamides, AINS), pour que
-- les vérifications portent sur des cas cliniques réels.
-- ---------------------------------------------------------------------
INSERT INTO medication (code, label, atc_code, form, strength, is_essential) VALUES
  -- Pénicillines — J01C
  ('AMOX500',  'Amoxicilline',              'J01CA04', 'gélule',     '500 mg', true),
  ('AMPI1G',   'Ampicilline',               'J01CA01', 'injectable', '1 g',    true),
  ('PENIG',    'Benzylpénicilline',         'J01CE01', 'injectable', '1 MUI',  true),
  ('AMOXCLA',  'Amoxicilline + ac. clav.',  'J01CR02', 'comprimé',   '1 g',    true),
  -- Céphalosporines — J01D : croisent avec les pénicillines
  ('CEFTRI1G', 'Ceftriaxone',               'J01DD04', 'injectable', '1 g',    true),
  ('CEFAL500', 'Céfalexine',                'J01DB01', 'gélule',     '500 mg', false),
  -- Sulfamides — J01E
  ('COTRIM',   'Sulfaméthoxazole+triméth.', 'J01EE01', 'comprimé',   '480 mg', true),
  -- Macrolides — J01F : alternative usuelle en cas d'allergie aux bêta-lactamines
  ('AZITHRO',  'Azithromycine',             'J01FA10', 'comprimé',   '500 mg', true),
  ('ERYTHRO',  'Érythromycine',             'J01FA01', 'comprimé',   '500 mg', false),
  -- AINS — M01A
  ('IBU400',   'Ibuprofène',                'M01AE01', 'comprimé',   '400 mg', true),
  ('DICLO50',  'Diclofénac',                'M01AB05', 'comprimé',   '50 mg',  false),
  -- Antalgiques et antiagrégants
  ('PARA500',  'Paracétamol',               'N02BE01', 'comprimé',   '500 mg', true),
  ('ASPI500',  'Acide acétylsalicylique',   'N02BA01', 'comprimé',   '500 mg', true),
  -- Antipaludiques — endémie majeure en Côte d'Ivoire
  ('ARTLUM',   'Artéméther + luméfantrine', 'P01BF01', 'comprimé',   '20/120', true),
  ('QUININE',  'Quinine',                   'P01BC01', 'injectable', '600 mg', true)
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------
-- Réactions croisées entre classes.
--
-- ⚠ CONTENU NON VALIDÉ. `validated_by` est NULL sur toutes ces lignes :
-- aucune n'a été relue par un pharmacien. C'est un point de départ
-- technique, pas une base de connaissance pharmacologique.
-- Ne pas présenter ce système comme une aide à la décision certifiée.
-- ---------------------------------------------------------------------
INSERT INTO allergy_cross_reactivity (allergen_atc, reactive_atc, likelihood, rationale) VALUES
  ('J01C', 'J01D', 'moderate',
   'Pénicillines et céphalosporines partagent le noyau bêta-lactame. Croisement réel mais minoritaire ; il diverge au 4e niveau ATC, donc invisible au seul préfixe.'),
  ('J01D', 'J01C', 'moderate',
   'Croisement symétrique du précédent.'),
  ('N02BA', 'M01A', 'high',
   'Acide acétylsalicylique et AINS partagent l''inhibition des COX. Classés séparément en ATC car rangés par indication, pas par mécanisme.'),
  ('M01A', 'N02BA', 'high',
   'Croisement symétrique du précédent.')
ON CONFLICT (allergen_atc, reactive_atc) DO NOTHING;
