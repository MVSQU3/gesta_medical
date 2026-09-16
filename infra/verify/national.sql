\set ON_ERROR_STOP on

-- =====================================================================
-- Vérification comportementale du MPI national.
-- =====================================================================

\set A '''CI-aaaaaaaa-1111-4111-8111-111111111111'''
\set B '''CI-bbbbbbbb-2222-4222-8222-222222222222'''
\set C '''CI-cccccccc-3333-4333-8333-333333333333'''

-- --- 1. Le NPI est-il contraint à un format opaque ? ---
DO $$
BEGIN
  BEGIN
    INSERT INTO patient_identity (npi, created_by) VALUES ('KOUASSI-1985', 'CHU');
    RAISE EXCEPTION 'ECHEC : un NPI parlant a ete accepte';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 1 - NPI non conforme rejete (identifiant opaque impose)';
  END;
END $$;

INSERT INTO patient_identity (npi, created_by) VALUES
  (:A, 'CHU-COCODY'), (:B, 'CHU-BOUAKE'), (:C, 'DISPENSAIRE');

-- --- 2. Traits : normalisation automatique par la base ---
INSERT INTO identity_traits (npi, recorded_by, family_name, given_name, birth_date, gender, mother_name)
VALUES (:A, 'CHU-COCODY', 'Kouassi', 'Aminata', '1985-04-12', 'female', 'N''Guessan Mariam');

DO $$
DECLARE fn text;
BEGIN
  SELECT family_norm INTO fn FROM identity_traits WHERE npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';
  IF fn <> 'KOUASSI' THEN RAISE EXCEPTION 'normalisation incorrecte : %', fn; END IF;
  RAISE NOTICE 'OK 2 - "Kouassi" normalise en % (accents supprimes par la base)', fn;
END $$;

-- --- 3. Date de naissance partielle : le patient sans etat civil est admis ---
INSERT INTO identity_traits (npi, recorded_by, family_name, birth_date, is_current)
VALUES (:B, 'CHU-BOUAKE', 'Kone', '1985', false);
INSERT INTO identity_traits (npi, recorded_by, family_name, birth_date, is_current)
VALUES (:B, 'CHU-BOUAKE', 'Kone', '1985-04', false);

DO $$
BEGIN
  BEGIN
    INSERT INTO identity_traits (npi, recorded_by, family_name, birth_date, is_current)
    VALUES ('CI-bbbbbbbb-2222-4222-8222-222222222222', 'CHU-BOUAKE', 'Kone', '12/04/1985', false);
    RAISE EXCEPTION 'ECHEC : format de date invalide accepte';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 3 - dates partielles (1985, 1985-04) admises, format invalide rejete';
  END;
END $$;

-- --- 4. Une seule version courante des traits par patient ---
DO $$
BEGIN
  BEGIN
    INSERT INTO identity_traits (npi, recorded_by, family_name)
    VALUES ('CI-aaaaaaaa-1111-4111-8111-111111111111', 'CHU-BOUAKE', 'Kouassi');
    RAISE EXCEPTION 'ECHEC : deux versions courantes coexistent';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK 4 - une seule version courante de traits par NPI';
  END;
END $$;

-- --- 5. LE garde-fou : un numero ne peut pas designer deux patients ---
INSERT INTO patient_identifier (npi, system, value, is_official)
VALUES (:A, 'CNI', 'B0451227', true);

DO $$
BEGIN
  BEGIN
    INSERT INTO patient_identifier (npi, system, value, is_official)
    VALUES ('CI-bbbbbbbb-2222-4222-8222-222222222222', 'CNI', 'B0451227', true);
    RAISE EXCEPTION 'ECHEC CRITIQUE : une CNI partagee par deux patients';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK 5 - une piece d identite ne peut designer qu un seul patient';
  END;
END $$;

-- --- 6. Coherence de la fusion ---
DO $$
BEGIN
  BEGIN
    UPDATE patient_identity SET status = 'merged'
     WHERE npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';  -- sans merged_into
    RAISE EXCEPTION 'ECHEC : statut merged sans cible';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 6 - statut "merged" impossible sans identite survivante';
  END;
END $$;

-- --- 7. Chaine de fusion A -> B -> C, resolue par la vue ---
INSERT INTO identity_link (source_npi, target_npi, decided_by, score, justification)
VALUES (:A, :B, 'agent.ivg', 22.4, 'Meme mere, meme date de naissance');
INSERT INTO identity_link (source_npi, target_npi, decided_by, score, justification)
VALUES (:B, :C, 'agent.ivg', 25.1, 'CNI identique');

DO $$
DECLARE eff text;
BEGIN
  SELECT effective_npi INTO eff FROM patient_effective_npi
   WHERE npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';
  IF eff <> 'CI-cccccccc-3333-4333-8333-333333333333' THEN
    RAISE EXCEPTION 'chaine de fusion mal resolue : %', eff;
  END IF;
  RAISE NOTICE 'OK 7 - chaine A->B->C resolue : le NPI en vigueur est C';
END $$;

-- --- 8. Une identite ne peut etre absorbee que par une seule autre ---
DO $$
BEGIN
  BEGIN
    -- La justification est OBLIGATOIRE depuis la migration 004. Sans elle,
    -- l'insertion echouerait sur la contrainte de justification et n'atteindrait
    -- jamais l'index unique — ce test ne prouverait plus rien.
    INSERT INTO identity_link (source_npi, target_npi, decided_by, justification)
    VALUES ('CI-aaaaaaaa-1111-4111-8111-111111111111',
            'CI-cccccccc-3333-4333-8333-333333333333', 'agent.ivg',
            'Seconde absorption volontaire, pour verifier que l index unique mord.');
    RAISE EXCEPTION 'ECHEC : double absorption acceptee';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK 8 - une identite ne peut etre absorbee que par une seule autre';
  END;
END $$;

-- --- 9. Defusion : reversible, et jamais silencieuse ---
DO $$
BEGIN
  BEGIN
    UPDATE identity_link SET active = false
     WHERE source_npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';
    RAISE EXCEPTION 'ECHEC : defusion sans motif ni auteur';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 9 - defusion impossible sans auteur et motif';
  END;
END $$;

UPDATE identity_link
   SET active = false, undone_by = 'agent.ivg', undone_at = now(),
       undo_reason = 'Fusion erronee : deux soeurs homonymes'
 WHERE source_npi = :A;

DO $$
DECLARE eff text; n int;
BEGIN
  SELECT effective_npi INTO eff FROM patient_effective_npi
   WHERE npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';
  SELECT count(*) INTO n FROM identity_link
   WHERE source_npi = 'CI-aaaaaaaa-1111-4111-8111-111111111111';
  IF eff <> 'CI-aaaaaaaa-1111-4111-8111-111111111111' THEN
    RAISE EXCEPTION 'defusion sans effet : %', eff;
  END IF;
  IF n <> 1 THEN RAISE EXCEPTION 'la trace de la fusion a disparu'; END IF;
  RAISE NOTICE 'OK 10 - defusion effective, A redevient autonome, trace conservee';
END $$;

-- --- 11. Idempotence du registre : rejouer l outbox ne duplique rien ---
-- L'annuaire est desormais fourni par seed_reference.sql : cette ligne ne
-- sert qu'a rendre le script autonome s'il est joue sur une base sans seed.
INSERT INTO organization (id, name, kind) VALUES ('CHU-COCODY', 'CHU de Cocody', 'chu')
ON CONFLICT (id) DO NOTHING;
INSERT INTO document_index (npi, owner_org, resource_id, resource_type, type_code, clinical_date)
VALUES (:C, 'CHU-COCODY', '11111111-1111-1111-1111-111111111111', 'DocumentReference', '11488-4', now());

DO $$
BEGIN
  BEGIN
    INSERT INTO document_index (npi, owner_org, resource_id, resource_type, type_code, clinical_date)
    VALUES ('CI-cccccccc-3333-4333-8333-333333333333', 'CHU-COCODY',
            '11111111-1111-1111-1111-111111111111', 'DocumentReference', '11488-4', now());
    RAISE EXCEPTION 'ECHEC : document indexe deux fois';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK 11 - rejeu de l outbox idempotent, pas de doublon au registre';
  END;
END $$;

-- --- 12. Audit national inalterable ---
INSERT INTO national_audit (npi, requester_org, action, outcome, hash)
VALUES (:C, 'CHU-COCODY', 'read', 'success', '\x00'::bytea);
UPDATE national_audit SET outcome = 'denied';
DELETE FROM national_audit;

DO $$
DECLARE n int; o text;
BEGIN
  SELECT count(*), max(outcome) INTO n, o FROM national_audit;
  IF n <> 1 OR o <> 'success' THEN
    RAISE EXCEPTION 'ECHEC CRITIQUE : audit national alterable';
  END IF;
  RAISE NOTICE 'OK 12 - audit national resiste a UPDATE et DELETE';
END $$;


-- --- Nettoyage : rend le script rejouable a l identique ---
-- TRUNCATE est utilise volontairement : DELETE est neutralise par les RULE
-- append-only. C est precisement pourquoi le role applicatif ne doit PAS
-- disposer du privilege TRUNCATE en production (cf. 001_fhir_core.sql).
-- La liste des tables a preserver est lue dans le registre reference_table,
-- jamais ecrite ici. La version precedente nommait en dur deux tables
-- HOSPITALIERES, absentes de cette base : elle ne protegeait donc rien, et
-- emportait l'annuaire des etablissements a chaque execution (migration 003).
SELECT dmpn_reset_transient_national();

SELECT 'VERIFICATION MPI TERMINEE' AS resultat;
