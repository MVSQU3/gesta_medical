-- =====================================================================
-- Prescription et sécurité médicamenteuse.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Formulaire : les médicaments prescriptibles, codés ATC.
--
-- Pourquoi une table locale plutôt que du texte libre : sans code, aucun
-- contrôle d'allergie n'est possible. « Amoxicilline 500 mg » saisi à la
-- main ne se rapproche d'aucune allergie enregistrée — le contrôle
-- deviendrait décoratif.
--
-- L'ATC est HIÉRARCHIQUE, et c'est ce qui rend le contrôle de classe
-- possible :
--   J01CA04  amoxicilline
--   J01CA    pénicillines à large spectre
--   J01C     bêta-lactamines, pénicillines      ← niveau de la classe
--   J01      antibactériens à usage systémique
--
-- Un patient allergique « à la pénicilline » porte une allergie au niveau
-- J01C : le préfixe suffit alors à alerter sur l'amoxicilline.
-- ---------------------------------------------------------------------
CREATE TABLE medication (
  code          text PRIMARY KEY,          -- code du formulaire national
  label         text NOT NULL,
  -- Code ATC complet (niveau 5). Obligatoire : sans lui, pas de contrôle.
  atc_code      text NOT NULL,
  form          text,                      -- comprimé, injectable, sirop…
  strength      text,
  -- Liste nationale des médicaments essentiels : ces produits doivent
  -- rester disponibles, leur rupture est un événement à signaler.
  is_essential  boolean NOT NULL DEFAULT false,
  active        boolean NOT NULL DEFAULT true,

  CONSTRAINT atc_format CHECK (atc_code ~ '^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$')
);

-- Le contrôle d'allergie interroge par préfixe ATC : index sur le code
-- pour que `LIKE 'J01C%'` reste indexé.
CREATE INDEX medication_atc_idx ON medication (atc_code text_pattern_ops);
CREATE INDEX medication_label_trgm_idx ON medication USING gin (label gin_trgm_ops);

-- ---------------------------------------------------------------------
-- 2. Réactions croisées connues.
--
-- ⚠ POURQUOI CETTE TABLE EXISTE, ALORS QUE L'ATC EST DÉJÀ HIÉRARCHIQUE
--
-- Le préfixe ATC détecte les réactions croisées À L'INTÉRIEUR d'une classe.
-- Il RATE les croisements entre classes voisines, qui sont pourtant les
-- plus dangereux cliniquement :
--
--   pénicillines (J01C) ↔ céphalosporines (J01D)
--     Réaction croisée réelle. Les deux partagent le noyau bêta-lactame,
--     mais divergent au 4e niveau ATC : aucun préfixe commun au-delà de
--     J01. Se fier au seul préfixe laisserait passer cette alerte.
--
--   AINS (M01A) ↔ acide acétylsalicylique (N02BA / B01AC)
--     Même mécanisme (inhibition des COX), classes ATC totalement
--     différentes car classées par indication, pas par mécanisme.
--
-- LIMITE ASSUMÉE : cette table est un point de départ, PAS une base de
-- connaissance pharmacologique. Elle doit être complétée et validée par
-- un pharmacien avant tout usage réel. Le système n'est pas un outil
-- d'aide à la décision clinique certifié, et ne doit pas être présenté
-- comme tel aux prescripteurs.
-- ---------------------------------------------------------------------
CREATE TABLE allergy_cross_reactivity (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Préfixe ATC de la substance à laquelle le patient est allergique.
  allergen_atc  text NOT NULL,
  -- Préfixe ATC du médicament qui doit alors déclencher une alerte.
  reactive_atc  text NOT NULL,
  -- Probabilité clinique du croisement, pour graduer l'alerte.
  likelihood    text NOT NULL CHECK (likelihood IN ('high', 'moderate', 'low')),
  rationale     text NOT NULL,
  -- Trace de validation : tant que NULL, la règle n'a pas été relue par
  -- un pharmacien. Rendre cette absence visible évite de croire le
  -- contenu plus solide qu'il n'est.
  validated_by  text,
  validated_at  timestamptz,

  UNIQUE (allergen_atc, reactive_atc)
);

CREATE INDEX allergy_cross_reactivity_lookup_idx
  ON allergy_cross_reactivity (allergen_atc text_pattern_ops);

-- ---------------------------------------------------------------------
-- 3. Passages outre : gouvernance clinique.
--
-- Quand un prescripteur passe outre une alerte d'allergie, on conserve
-- ce qui lui a été montré ET sa justification. Sans cette trace :
--   - impossible de distinguer un contournement justifié d'un clic réflexe ;
--   - impossible de mesurer la fatigue d'alerte (un taux de passage outre
--     très élevé signale des règles trop bruyantes, pas des médecins
--     imprudents) ;
--   - impossible de répondre à une réquisition après un accident.
--
-- Même forme que `admission_duplicate_review` : on trace la proposition
-- du système et la décision de l'humain, séparément.
-- ---------------------------------------------------------------------
CREATE TABLE prescription_override (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  prescriber        text        NOT NULL,
  prescriber_org    text        NOT NULL,
  patient_npi       text,
  -- Ressource MedicationRequest finalement créée.
  resource_id       uuid,
  medication_code   text        NOT NULL,
  -- Alertes présentées au prescripteur, avec leur niveau et leur source.
  alerts            jsonb       NOT NULL,
  -- Justification saisie. Obligatoire et substantielle : une justification
  -- vide vide le dispositif de son sens, exactement comme pour le bris de
  -- glace (cf. access-policy.ts).
  justification     text        NOT NULL,

  CONSTRAINT justification_substantielle CHECK (length(trim(justification)) >= 10)
);

CREATE INDEX prescription_override_recent_idx
  ON prescription_override (created_at DESC);
-- Revue de la fatigue d'alerte : combien de passages outre par prescripteur.
CREATE INDEX prescription_override_prescriber_idx
  ON prescription_override (prescriber, created_at DESC);

-- Un passage outre est un fait clinique daté : il ne se réécrit pas.
CREATE RULE prescription_override_no_update AS
  ON UPDATE TO prescription_override DO INSTEAD NOTHING;
CREATE RULE prescription_override_no_delete AS
  ON DELETE TO prescription_override DO INSTEAD NOTHING;
