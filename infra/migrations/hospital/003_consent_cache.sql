-- =====================================================================
-- Cache local du consentement.
--
-- ────────────────────────────────────────────────────────────────────
-- LA DÉCISION LA PLUS DÉLICATE DU CONTRÔLE D'ACCÈS
-- ────────────────────────────────────────────────────────────────────
-- Le consentement fait autorité au niveau national. Mais un nœud
-- hospitalier doit soigner sans réseau. Que faire quand on ne peut pas
-- vérifier si le patient s'est opposé au partage ?
--
--   Refuser (fail closed) : à la première coupure, l'hôpital ne consulte
--     plus aucun dossier. Un refus d'accès en salle d'urgence tue.
--
--   Passer outre (fail open) : l'opposition du patient devient une
--     formalité qu'une panne réseau suffit à annuler.
--
--   Répliquer : chaque nœud garde une copie du consentement, rafraîchie
--     dès que le réseau le permet. Hors ligne, on décide sur la copie.
--
-- On réplique. Une copie périmée reste exploitable, mais l'accès est
-- marqué « dégradé » dans l'audit — la décision est prise, et elle est
-- signalée comme ayant été prise sur une information peut-être obsolète.
--
-- Le compromis assumé : une opposition exprimée pendant une coupure n'est
-- pas connue du nœud isolé. C'est le prix de la continuité des soins, et
-- c'est le moins mauvais des trois comportements.
-- =====================================================================

CREATE TABLE consent_cache (
  npi           text        NOT NULL,

  kind          text        NOT NULL
                  CHECK (kind IN ('objection', 'designation', 'authorization')),

  -- Portée de la règle. NULL = s'applique à tout le réseau.
  target_org    text,
  target_practitioner text,

  valid_from    timestamptz NOT NULL,
  valid_until   timestamptz,

  -- Quand cette copie a été rafraîchie depuis l'index national.
  -- C'est cette date, et elle seule, qui dit si la décision est fiable.
  refreshed_at  timestamptz NOT NULL DEFAULT now(),

  -- Cle surrogate : PostgreSQL n accepte pas d expression dans PRIMARY KEY,
  -- et l unicite reelle porte sur des colonnes nullables (voir index ci-dessous).
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid()
);

-- Unicite reelle de la regle. COALESCE parce qu en SQL deux NULL ne sont pas
-- egaux : sans cela, la meme opposition globale pourrait etre inseree N fois.
CREATE UNIQUE INDEX consent_cache_rule_idx
  ON consent_cache (npi, kind, COALESCE(target_org, ''), COALESCE(target_practitioner, ''));

-- Consulté à chaque accès clinique : doit rester instantané.
CREATE INDEX consent_cache_lookup_idx
  ON consent_cache (npi, kind)
  WHERE valid_until IS NULL;

-- ---------------------------------------------------------------------
-- Fraîcheur du cache, par patient.
--
-- Une ligne par patient dont le consentement a été synchronisé au moins
-- une fois. Son absence signifie « jamais synchronisé », ce qui n'est PAS
-- équivalent à « aucune opposition » : le premier cas doit être signalé
-- comme dégradé, le second est une information positive.
-- ---------------------------------------------------------------------
CREATE TABLE consent_sync_state (
  npi           text        PRIMARY KEY,
  last_sync_at  timestamptz NOT NULL DEFAULT now(),
  -- Nombre de règles reçues au dernier passage. Zéro est une réponse
  -- valide et informative : le national a répondu « aucune opposition ».
  rule_count    integer     NOT NULL DEFAULT 0
);
