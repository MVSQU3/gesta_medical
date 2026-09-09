-- =====================================================================
-- MPI — Master Patient Index national
--
-- C'est ici, et nulle part ailleurs, que vit l'identité des patients.
-- Contrairement au clinique (stocké en FHIR/JSONB dans les établissements),
-- l'identité est modélisée en RELATIONNEL STRICT : les contraintes
-- d'intégrité y valent plus que la souplesse du schéma.
--
-- Justification : un dossier clinique évolue en permanence (nouveaux types
-- d'examens, nouveaux protocoles) — la souplesse y est un atout. L'identité,
-- elle, ne change quasiment jamais de forme, mais une incohérence y est
-- catastrophique et irréversible. Les deux besoins sont opposés, les deux
-- modèles doivent l'être aussi.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "unaccent";

-- ---------------------------------------------------------------------
-- Normalisation des noms.
--
-- `unaccent()` n'est pas marqué IMMUTABLE (son dictionnaire est modifiable
-- à chaud), donc PostgreSQL le refuse dans une colonne générée. On le fige
-- en pointant explicitement le dictionnaire : c'est le contournement
-- documenté, et il rend la fonction sûre pour l'indexation.
--
-- Déclarée AVANT les tables : une colonne générée exige que sa fonction
-- existe déjà.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION unaccent_immutable(txt text)
RETURNS text AS $$
  SELECT public.unaccent('public.unaccent'::regdictionary, coalesce(txt, ''));
$$ LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE;

-- ---------------------------------------------------------------------
-- 1. L'identité pivot : le NPI
-- ---------------------------------------------------------------------
CREATE TABLE patient_identity (
  npi           text        PRIMARY KEY,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text        NOT NULL,   -- établissement qui a créé l'identité

  -- Statut du cycle de vie de l'identité.
  --   provisional : créée à l'admission, non encore validée par un document
  --   validated   : rapprochée d'une pièce d'état civil
  --   merged      : rattachée à une autre identité (voir identity_link)
  --   deceased    : décès enregistré (le dossier reste consultable)
  status        text        NOT NULL DEFAULT 'provisional'
                  CHECK (status IN ('provisional', 'validated', 'merged', 'deceased')),

  -- Renseigné uniquement si status = 'merged' : l'identité survivante.
  merged_into   text        REFERENCES patient_identity (npi),

  deceased_date date,

  -- Le NPI est opaque : aucune signification encodée. Format `<ISO2>-<uuid>`.
  CONSTRAINT npi_format CHECK (npi ~ '^[A-Z]{2}-[0-9a-f-]{36}$'),
  -- Une identité fusionnée pointe forcément vers une autre, et réciproquement.
  CONSTRAINT merged_consistency CHECK (
    (status = 'merged') = (merged_into IS NOT NULL)
  ),
  CONSTRAINT no_self_merge CHECK (merged_into IS DISTINCT FROM npi)
);

-- ---------------------------------------------------------------------
-- 2. Les traits d'identité — historisés, jamais écrasés
--
-- Un patient peut changer de nom (mariage), voir sa date de naissance
-- corrigée, déclarer un téléphone différent. On conserve TOUTES les versions :
-- un rapprochement effectué il y a trois ans doit rester explicable avec les
-- traits connus À CE MOMENT-LÀ.
-- ---------------------------------------------------------------------
CREATE TABLE identity_traits (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  npi           text        NOT NULL REFERENCES patient_identity (npi),
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  recorded_by   text        NOT NULL,   -- établissement déclarant
  -- Version courante ? Une seule ligne à true par NPI (cf. index unique).
  is_current    boolean     NOT NULL DEFAULT true,

  family_name   text        NOT NULL,
  given_name    text,
  -- Date partielle autorisée : '1985', '1985-04' ou '1985-04-12'.
  -- Un patient sans acte de naissance doit pouvoir être enregistré.
  birth_date    text        CHECK (birth_date ~ '^\d{4}(-\d{2}(-\d{2})?)?$'),
  gender        text        CHECK (gender IN ('male', 'female', 'other', 'unknown')),
  birth_place   text,
  mother_name   text,       -- trait le plus discriminant quand l'état civil est lacunaire
  phone         text,

  -- Formes normalisées, calculées par la base pour que l'indexation de
  -- recherche ne dépende jamais de la bonne volonté du code appelant.
  family_norm   text GENERATED ALWAYS AS (upper(unaccent_immutable(family_name))) STORED,
  given_norm    text GENERATED ALWAYS AS (upper(unaccent_immutable(coalesce(given_name, '')))) STORED
);

-- Une seule version courante par patient.
CREATE UNIQUE INDEX identity_traits_current_idx
  ON identity_traits (npi) WHERE is_current;

-- Recherche floue sur le nom : c'est la requête du moteur de rapprochement,
-- appelée à chaque admission. L'index trigramme rend le pré-filtrage des
-- candidats instantané avant le scoring applicatif (qui, lui, est coûteux).
CREATE INDEX identity_traits_family_trgm_idx
  ON identity_traits USING gin (family_norm gin_trgm_ops) WHERE is_current;
CREATE INDEX identity_traits_birth_idx
  ON identity_traits (birth_date) WHERE is_current;

-- ---------------------------------------------------------------------
-- 3. Identifiants locaux et pièces d'état civil
--
-- Un patient a UN NPI et N identifiants : numéro de dossier au CHU, autre
-- numéro à Bouaké, CNI, passeport. C'est cette table qui permet à un hôpital
-- de retrouver « son » patient et de le relier au national.
-- ---------------------------------------------------------------------
CREATE TABLE patient_identifier (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  npi         text        NOT NULL REFERENCES patient_identity (npi),
  -- Autorité émettrice : 'CHU-COCODY', 'CHU-BOUAKE', 'CNI', 'PASSEPORT'.
  system      text        NOT NULL,
  value       text        NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  -- Une pièce officielle vaut preuve d'identité ; un n° de dossier local, non.
  is_official boolean     NOT NULL DEFAULT false,

  -- Un même numéro ne peut pas désigner deux patients dans le même système.
  -- C'est le garde-fou le plus important de toute la table.
  UNIQUE (system, value)
);

CREATE INDEX patient_identifier_npi_idx ON patient_identifier (npi);

-- ---------------------------------------------------------------------
-- 4. Liens entre identités — fusion RÉVERSIBLE
--
-- On ne supprime JAMAIS une identité fusionnée. On enregistre un lien.
-- Une défusion consiste à désactiver le lien, pas à ressusciter des données.
-- C'est ce qui rend l'erreur d'identitovigilance rattrapable.
-- ---------------------------------------------------------------------
CREATE TABLE identity_link (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Identité absorbée (celle qui cesse d'être utilisée).
  source_npi    text        NOT NULL REFERENCES patient_identity (npi),
  -- Identité survivante.
  target_npi    text        NOT NULL REFERENCES patient_identity (npi),

  link_type     text        NOT NULL DEFAULT 'merged'
                  CHECK (link_type IN ('merged', 'possible-duplicate', 'replaced-by')),

  score         numeric(6,2),           -- score du moteur au moment de la décision
  decided_by    text        NOT NULL,   -- agent d'identitovigilance, ou 'auto'
  decided_at    timestamptz NOT NULL DEFAULT now(),
  justification text,

  -- Défusion : le lien est désactivé, jamais effacé.
  active        boolean     NOT NULL DEFAULT true,
  undone_by     text,
  undone_at     timestamptz,
  undo_reason   text,

  CONSTRAINT no_self_link CHECK (source_npi <> target_npi),
  CONSTRAINT undo_consistency CHECK (
    active OR (undone_by IS NOT NULL AND undo_reason IS NOT NULL)
  )
);

-- Une identité ne peut être absorbée que par une seule autre à la fois.
CREATE UNIQUE INDEX identity_link_source_idx
  ON identity_link (source_npi) WHERE active AND link_type = 'merged';
CREATE INDEX identity_link_target_idx ON identity_link (target_npi) WHERE active;

-- ---------------------------------------------------------------------
-- 5. File d'identitovigilance
--
-- Les rapprochements en zone grise (entre les deux seuils) atterrissent ici.
-- Cette file EST le poste de travail d'un métier réel à l'hôpital ; la traiter
-- comme un détail technique condamne la qualité des identités.
-- ---------------------------------------------------------------------
CREATE TABLE identity_review (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Identité nouvellement créée qui ressemble à une ou plusieurs existantes.
  candidate_npi text        NOT NULL REFERENCES patient_identity (npi),
  -- Candidats et scores détaillés, tels que produits par le moteur.
  suggestions   jsonb       NOT NULL,
  raised_by     text        NOT NULL,   -- établissement à l'origine

  status        text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'merged', 'rejected', 'escalated')),
  resolved_at   timestamptz,
  resolved_by   text,
  resolution_note text,

  -- Priorité : un doublon sur un patient hospitalisé est urgent, un doublon
  -- sur un patient vu une fois il y a deux ans peut attendre.
  priority      smallint    NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 9),

  CONSTRAINT resolution_consistency CHECK (
    (status = 'pending') = (resolved_at IS NULL)
  )
);

-- La file de travail : index partiel, reste petit et rapide même après
-- des millions de revues traitées.
CREATE INDEX identity_review_queue_idx
  ON identity_review (priority, created_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------
-- 6. Vue de résolution : « quel est le NPI réellement en vigueur ? »
--
-- Le code applicatif ne doit JAMAIS avoir à dérouler la chaîne de fusions
-- à la main — c'est la source classique de bugs où l'on écrit dans une
-- identité abandonnée.
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW patient_effective_npi AS
WITH RECURSIVE resolved(original, current_npi, depth) AS (
  SELECT npi, npi, 0 FROM patient_identity
  UNION ALL
  SELECT r.original, l.target_npi, r.depth + 1
  FROM resolved r
  JOIN identity_link l ON l.source_npi = r.current_npi
   AND l.active AND l.link_type = 'merged'
  -- Garde-fou : une boucle de fusion ne doit pas boucler indéfiniment.
  WHERE r.depth < 10
)
SELECT DISTINCT ON (original)
  original AS npi,
  current_npi AS effective_npi,
  depth
FROM resolved
ORDER BY original, depth DESC;
