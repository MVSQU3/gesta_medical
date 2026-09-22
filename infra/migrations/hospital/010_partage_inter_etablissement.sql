-- =====================================================================
-- Partage inter-établissement : le registre des communications SORTANTES
-- =====================================================================
--
-- Le registre national dit OÙ chercher. Cette migration ouvre la voie pour
-- aller chercher : un praticien de Bouaké demande à Cocody le document qu'il
-- a repéré, et Cocody applique SON propre contrôle d'accès à cette demande.
--
-- ---------------------------------------------------------------------
-- POURQUOI UNE TABLE, ALORS QUE `audit_event` EXISTE DÉJÀ
-- ---------------------------------------------------------------------
-- `audit_event` répond à « qui a consulté ce dossier ». C'est la question de
-- l'exploitant et du contrôleur.
--
-- Celle-ci répond à une question différente, et qui appartient au PATIENT :
-- « quelles de mes données sont sorties de cet hôpital, et vers qui ? ».
-- Elle est de nature juridique. La noyer dans le journal général la rendrait
-- répondable seulement par une requête que personne n'écrirait.
--
-- Les deux sont alimentées : l'audit garde la décision et son motif, ce
-- registre garde la COMMUNICATION et son destinataire.
--
-- ---------------------------------------------------------------------
-- LE POINT DIFFICILE, INSCRIT DANS LA TABLE
-- ---------------------------------------------------------------------
-- Cocody ne peut PAS vérifier que le praticien demandeur soigne réellement ce
-- patient : la venue est à Bouaké, et l'architecture fédérée garantit
-- précisément que Cocody ne la verra jamais.
--
-- La relation de soin est donc AFFIRMÉE par le nœud demandeur. Cocody
-- l'accepte et la traite comme une prise en charge — mais la consigne comme
-- non vérifiable, avec l'établissement et le praticien qui l'ont affirmée.
--
-- Ce n'est pas une faiblesse qu'on dissimule, c'est le modèle : on ne peut
-- pas empêcher un mensonge, on peut garantir qu'il laisse un nom. La venue
-- affirmée existe chez le demandeur, qui la journalise de son côté : un
-- contrôle a posteriori confronte les deux et voit l'écart.
--
-- Arbitrage rendu par l'utilisateur le 2026-09-22 : « confiance tracée des
-- deux côtés », contre « accord préalable du patient obligatoire » (qui
-- bloquerait l'urgence, c'est-à-dire le cas où le partage sert le plus) et
-- « bris de glace systématique » (qui banaliserait le bris de glace et lui
-- ferait perdre sa valeur de signal).
-- =====================================================================

CREATE TABLE external_disclosure (
  seq             bigserial   PRIMARY KEY,
  occurred_at     timestamptz NOT NULL DEFAULT now(),

  -- QUI a reçu. L'établissement demandeur, tel que son jeton l'affirme.
  requester_org   text        NOT NULL,
  -- Le praticien pour le compte de qui le nœud demandeur agit. C'est une
  -- AFFIRMATION : cet hôpital n'a aucun moyen de l'authentifier lui-même.
  requester_actor text        NOT NULL,

  -- QUOI. La ressource est désignée par son identifiant, celui-là même que le
  -- pointeur national a publié — le demandeur ne peut réclamer que ce qui lui
  -- a déjà été désigné.
  resource_id     uuid        NOT NULL,
  resource_type   text        NOT NULL,
  patient_npi     text,

  -- ISSUE. Un refus se consigne autant qu'un accord : sans lui on ne détecte
  -- ni les tentatives répétées, ni un nœud qui sonde le réseau.
  outcome         text        NOT NULL
                    CHECK (outcome IN ('disclosed', 'denied')),
  reason          text        NOT NULL,

  -- Le motif clinique invoqué par le demandeur, texte libre. Il n'autorise
  -- rien par lui-même : il sert la revue humaine, et le patient qui demande
  -- pourquoi son dossier est parti.
  stated_purpose  text,

  -- La relation de soin était-elle affirmée sans preuve possible ? Toujours
  -- vrai aujourd'hui, et la colonne existe pour que cela reste VISIBLE plutôt
  -- que su. Le jour où une preuve vérifiable existera — venue contresignée,
  -- consentement présenté par le patient — les lignes anciennes resteront
  -- distinguables des nouvelles.
  care_asserted   boolean     NOT NULL DEFAULT true
);

-- La question du patient : « qu'est-ce qui est sorti me concernant ? »
CREATE INDEX external_disclosure_patient_idx
  ON external_disclosure (patient_npi, occurred_at DESC);

-- La question du contrôle : « que demande cet établissement, et à quel rythme ? »
CREATE INDEX external_disclosure_requester_idx
  ON external_disclosure (requester_org, occurred_at DESC);

-- Les refus sont peu nombreux et se relisent en bloc : index partiel.
CREATE INDEX external_disclosure_denied_idx
  ON external_disclosure (occurred_at DESC)
  WHERE outcome = 'denied';

-- Même régime que l'audit : ce registre ne se corrige pas, il s'ajoute.
-- Une communication qu'on peut effacer n'est pas une trace, c'est une note.
CREATE RULE external_disclosure_no_update AS ON UPDATE TO external_disclosure DO INSTEAD NOTHING;
CREATE RULE external_disclosure_no_delete AS ON DELETE TO external_disclosure DO INSTEAD NOTHING;
