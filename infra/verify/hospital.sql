\set ON_ERROR_STOP on

-- =====================================================================
-- Vérification comportementale du schéma hospitalier.
-- Chaque bloc échoue bruyamment si la garantie n'est pas tenue.
-- =====================================================================

-- --- 1. Colonnes générées : extraction des paramètres de recherche FHIR ---
INSERT INTO fhir_resource (id, resource_type, content, owner_org) VALUES
  ('11111111-1111-1111-1111-111111111111', 'Observation',
   '{"resourceType":"Observation","status":"final",
     "subject":{"reference":"Patient/abc"},
     "encounter":{"reference":"Encounter/enc1"},
     "effectiveDateTime":"2024-03-12T14:30:00",
     "code":{"coding":[{"system":"http://loinc.org","code":"8310-5"}]}}'::jsonb,
   'CHU-COCODY');

DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM fhir_resource WHERE id = '11111111-1111-1111-1111-111111111111';
  IF r.patient_ref IS DISTINCT FROM 'Patient/abc' THEN
    RAISE EXCEPTION 'patient_ref non extrait : %', r.patient_ref;
  END IF;
  IF r.encounter_ref IS DISTINCT FROM 'Encounter/enc1' THEN
    RAISE EXCEPTION 'encounter_ref non extrait : %', r.encounter_ref;
  END IF;
  IF r.status IS DISTINCT FROM 'final' THEN
    RAISE EXCEPTION 'status non extrait : %', r.status;
  END IF;
  IF r.clinical_date IS NULL THEN
    RAISE EXCEPTION 'clinical_date non calculee';
  END IF;
  RAISE NOTICE 'OK 1 - colonnes generees : patient=% date=%', r.patient_ref, r.clinical_date;
END $$;

-- --- 2. La contrainte de cohérence type/contenu mord-elle ? ---
DO $$
BEGIN
  BEGIN
    INSERT INTO fhir_resource (resource_type, content, owner_org)
    VALUES ('Observation', '{"resourceType":"Patient"}'::jsonb, 'CHU-COCODY');
    RAISE EXCEPTION 'ECHEC : un resource_type incoherent a ete accepte';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 2 - incoherence resource_type/content rejetee';
  END;
END $$;

-- --- 3. Versionnement : UPDATE incrémente et archive ---
SET dmpn.actor = 'dr.kouame';
UPDATE fhir_resource
   SET content = jsonb_set(content, '{status}', '"amended"')
 WHERE id = '11111111-1111-1111-1111-111111111111';

DO $$
DECLARE v int; h int; hactor text;
BEGIN
  SELECT version_id INTO v FROM fhir_resource WHERE id = '11111111-1111-1111-1111-111111111111';
  SELECT count(*), max(recorded_by) INTO h, hactor FROM fhir_resource_history
   WHERE id = '11111111-1111-1111-1111-111111111111';
  IF v <> 2 THEN RAISE EXCEPTION 'version_id attendu 2, obtenu %', v; END IF;
  IF h <> 1 THEN RAISE EXCEPTION 'history attendu 1 ligne, obtenu %', h; END IF;
  IF hactor <> 'dr.kouame' THEN RAISE EXCEPTION 'auteur non trace : %', hactor; END IF;
  RAISE NOTICE 'OK 3 - versionnement v% + archive par %', v, hactor;
END $$;

-- --- 4. La suppression d'une donnée clinique est-elle impossible ? ---
DELETE FROM fhir_resource WHERE id = '11111111-1111-1111-1111-111111111111';

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM fhir_resource WHERE id = '11111111-1111-1111-1111-111111111111';
  IF n <> 1 THEN RAISE EXCEPTION 'ECHEC CRITIQUE : la donnee clinique a ete supprimee'; END IF;
  RAISE NOTICE 'OK 4 - DELETE neutralise, la donnee survit';
END $$;

-- --- 5. Double réservation d'un lit ---
INSERT INTO ward (id, code, name, kind)
VALUES ('22222222-2222-2222-2222-222222222222', 'CHIR-A', 'Chirurgie A', 'chirurgie');
INSERT INTO bed (id, ward_id, label)
VALUES ('33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222', 'Lit 1');

INSERT INTO bed_assignment (encounter_id, bed_id, started_at)
VALUES ('44444444-4444-4444-4444-444444444444',
        '33333333-3333-3333-3333-333333333333', now());

DO $$
BEGIN
  BEGIN
    INSERT INTO bed_assignment (encounter_id, bed_id, started_at)
    VALUES ('55555555-5555-5555-5555-555555555555',
            '33333333-3333-3333-3333-333333333333', now());
    RAISE EXCEPTION 'ECHEC : deux patients affectes au meme lit';
  EXCEPTION WHEN exclusion_violation THEN
    RAISE NOTICE 'OK 5 - double reservation du lit rejetee par la base';
  END;
END $$;

-- --- 6. Admission hors ligne : NPI absent autorisé, incohérent refusé ---
INSERT INTO local_patient (local_number, family_name, created_by)
VALUES ('DISP-1042', 'Kouassi', 'dispensaire');

DO $$
BEGIN
  BEGIN
    INSERT INTO local_patient (local_number, family_name, created_by, npi_status)
    VALUES ('DISP-9999', 'Kone', 'dispensaire', 'matched');  -- 'matched' sans npi
    RAISE EXCEPTION 'ECHEC : npi_status=matched accepte sans NPI';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK 6 - admission hors ligne OK, etat incoherent rejete';
  END;
END $$;

-- --- 7. L'audit est-il inaltérable ? ---
-- L acteur est unique a ce test : l assertion porte sur LA ligne inseree ici,
-- jamais sur le contenu global de la table. Le serveur tourne pendant que verify
-- s execute (c est ce que decrit DEMARRAGE.md) et chaque requete qu il sert ecrit
-- un evenement d audit legitime. Compter toute la table faisait echouer ce test
-- des que l application faisait son travail.
INSERT INTO audit_event (actor, actor_org, action, outcome, hash)
VALUES ('verif7.audit', 'CHU-COCODY', 'read', 'success', '\x00'::bytea);

UPDATE audit_event SET outcome = 'denied';
DELETE FROM audit_event;

DO $$
DECLARE n int; o text;
BEGIN
  SELECT count(*), max(outcome) INTO n, o
  FROM audit_event WHERE actor = 'verif7.audit';
  IF n <> 1 OR o <> 'success' THEN
    RAISE EXCEPTION 'ECHEC CRITIQUE : audit alterable (n=%, outcome=%)', n, o;
  END IF;
  RAISE NOTICE 'OK 7 - audit resiste a UPDATE et DELETE';
END $$;


-- --- Nettoyage : rend le script rejouable a l identique ---
-- TRUNCATE est utilise volontairement : DELETE est neutralise par les RULE
-- append-only. C est precisement pourquoi le role applicatif ne doit PAS
-- disposer du privilege TRUNCATE en production (cf. 001_fhir_core.sql).
SELECT dmpn_reset_transient();

SELECT 'VERIFICATION HOSPITALIERE TERMINEE' AS resultat;
