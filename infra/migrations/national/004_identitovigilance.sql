-- =====================================================================
-- 004 — Resolution de la file d'identitovigilance
-- =====================================================================
--
-- La file s'ouvrait deja ; elle ne se refermait pas. Cette migration porte
-- les garanties de sa resolution : fusionner, rejeter, defusionner.

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Une fusion se justifie, et la contrainte est ICI
-- ---------------------------------------------------------------------
--
-- Meme dispositif que le bris de glace et que le passage outre d'une alerte
-- d'allergie : au moins 10 caracteres, sans quoi le champ se remplit d'un
-- « ok » et ne trace plus rien.
--
-- La contrainte porte uniquement sur les fusions. Un lien « possible-duplicate »
-- est pose par la machine, qui n'a pas de justification a fournir — c'est le
-- score qui tient ce role, et il est stocke a part.
ALTER TABLE identity_link
  ADD CONSTRAINT justification_substantielle CHECK (
    link_type <> 'merged' OR length(trim(coalesce(justification, ''))) >= 10
  );

-- ---------------------------------------------------------------------
-- 2. Paires connues comme DISTINCTES
-- ---------------------------------------------------------------------
--
-- LA RAISON D'ETRE DE CETTE TABLE EST LA FATIGUE D'ALERTE.
--
-- Sans elle : un agent examine une revue, conclut « deux personnes
-- differentes », la rejette. A la prochaine admission de l'une des deux, les
-- memes traits produisent le meme score, et une revue identique se rouvre.
-- Puis une troisieme. Au bout de quelques fois, l'agent valide sans lire — et
-- le jour ou la revue designe un VRAI doublon, il passe aussi.
--
-- C'est exactement le mode de defaillance documente du controle d'allergie,
-- transpose a l'identite : un dispositif qui redemande sans cesse ce qui a
-- deja ete tranche finit par n'etre plus lu du tout.
--
-- La paire est stockee ORDONNEE (le plus petit NPI d'abord) : « A n'est pas B »
-- et « B n'est pas A » sont le meme fait, et le stocker deux fois laisserait
-- exister un etat ou l'un des deux sens est oublie.
CREATE TABLE identity_not_duplicate (
  npi_a         text NOT NULL REFERENCES patient_identity(npi),
  npi_b         text NOT NULL REFERENCES patient_identity(npi),
  decided_by    text NOT NULL,
  decided_at    timestamptz NOT NULL DEFAULT now(),
  justification text NOT NULL,
  PRIMARY KEY (npi_a, npi_b),
  CONSTRAINT paire_ordonnee CHECK (npi_a < npi_b),
  CONSTRAINT justification_substantielle CHECK (length(trim(justification)) >= 10)
);

COMMENT ON TABLE identity_not_duplicate IS
  'Paires d identites examinees et jugees DISTINCTES par un agent. Empeche la reouverture perpetuelle de la meme revue — c est le remede a la fatigue d alerte.';

-- Une decision d identitovigilance ne se reecrit pas : elle se revise par une
-- nouvelle decision, tracee. Comme ailleurs dans ce projet, DELETE est
-- neutralise. UPDATE reste possible : une paire jugee distincte PEUT se
-- reveler etre un doublon, et il faut alors pouvoir la retirer proprement —
-- mais par une operation explicite, pas par un effacement silencieux.
CREATE RULE identity_not_duplicate_no_delete AS
  ON DELETE TO identity_not_duplicate DO INSTEAD NOTHING;

-- ---------------------------------------------------------------------
-- 3. Une identite fusionnee ne recoit plus rien
-- ---------------------------------------------------------------------
--
-- Rattacher un nouveau dossier local a un NPI fusionne le ferait disparaitre
-- des recherches : le NPI est mort, seul son successeur vit. On l'interdit au
-- niveau de la base plutot que de compter sur l'application.
CREATE OR REPLACE FUNCTION refuser_identifiant_sur_npi_fusionne()
RETURNS trigger AS $$
DECLARE etat text;
BEGIN
  SELECT status INTO etat FROM patient_identity WHERE npi = NEW.npi;
  IF etat = 'merged' THEN
    RAISE EXCEPTION
      'Le NPI % a ete fusionne : rattacher un identifiant le rendrait invisible. Utiliser le NPI survivant.',
      NEW.npi
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER patient_identifier_npi_vivant
  BEFORE INSERT ON patient_identifier
  FOR EACH ROW EXECUTE FUNCTION refuser_identifiant_sur_npi_fusionne();

COMMIT;
