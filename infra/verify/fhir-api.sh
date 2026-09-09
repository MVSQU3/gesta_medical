#!/usr/bin/env bash
#
# Vérification de bout en bout de l'API FHIR du nœud hospitalier.
#
# Exige :
#   - `node infra/verify/dev-keys.mjs` exécuté (clés de développement)
#   - un serveur démarré avec ces clés, base dmpn_hospital migrée
#
#   PGPASSWORD=... ./infra/verify/fhir-api.sh
#
# Toutes les requêtes sont AUTHENTIFIÉES : depuis la mise en place du contrôle
# d'accès, aucune route clinique n'est joignable sans jeton vérifié. Ce script
# teste la sémantique FHIR ; infra/verify/access-control.mjs teste la sécurité.

set -uo pipefail

BASE="${BASE:-http://localhost:3000}"
PSQL_ARGS=(-w -U "${PGUSER:-dmpn}" -h "${PGHOST:-localhost}" -d "${PGDATABASE:-dmpn_hospital}" -qAt)

pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then
    echo "  OK   $1"; pass=$((pass+1))
  else
    echo "  ECHEC $1 — attendu « $2 », obtenu « $3 »"; fail=$((fail+1))
  fi
}
json() { node -pe "try{JSON.parse(require('fs').readFileSync(0,'utf8'))$1}catch(e){'ERR'}"; }

# --- Jeton de développement, signé par la clé locale ---------------------
TOKEN=$(node --input-type=module -e "
import * as jose from 'jose';
import fs from 'node:fs';
const k = JSON.parse(fs.readFileSync('.dev-keys.json','utf8'));
const key = await jose.importJWK(k.privateKeyJwk, 'RS256');
process.stdout.write(await new jose.SignJWT({
  practitioner_id: 'pr-kouame', organization_id: 'CHU-COCODY', roles: ['physician'],
}).setProtectedHeader({alg:'RS256'}).setSubject('user-verif')
  .setIssuer(k.issuer).setAudience(k.audience).setIssuedAt()
  .setExpirationTime('15m').sign(key));
") || { echo "Impossible de générer un jeton — lancer d'abord: node infra/verify/dev-keys.mjs"; exit 1; }

H=(-H "Content-Type: application/fhir+json" -H "Authorization: Bearer $TOKEN")
code() { curl -s -o /dev/null -w "%{http_code}" "$@"; }

echo "Vérification API FHIR — $BASE"

# --- Patient et prise en charge : sans relation de soin, tout est refusé --
PID=$(psql "${PSQL_ARGS[@]}" -c "
  INSERT INTO fhir_resource (resource_type, content, owner_org)
  VALUES ('Patient', '{\"resourceType\":\"Patient\"}'::jsonb, 'CHU-COCODY')
  RETURNING id;")
psql "${PSQL_ARGS[@]}" -c "
  INSERT INTO fhir_resource (resource_type, content, owner_org)
  VALUES ('Encounter', jsonb_build_object(
    'resourceType','Encounter','status','in-progress',
    'subject', jsonb_build_object('reference', 'Patient/${PID}'),
    'class', jsonb_build_object('code','IMP'),
    'participant', jsonb_build_array(jsonb_build_object(
      'individual', jsonb_build_object('reference','Practitioner/pr-kouame')))
  ), 'CHU-COCODY');" >/dev/null

check "le serveur déclare un CapabilityStatement" "CapabilityStatement" \
  "$(curl -s "$BASE/fhir/metadata" | json '.resourceType')"

# --- Création ------------------------------------------------------------
OBS=$(curl -s -X POST "${H[@]}" "$BASE/fhir/Observation" -d "{
  \"resourceType\":\"Observation\",\"status\":\"final\",
  \"subject\":{\"reference\":\"Patient/${PID}\"},
  \"effectiveDateTime\":\"2024-03-12T14:30:00\",
  \"code\":{\"coding\":[{\"system\":\"http://loinc.org\",\"code\":\"8310-5\"}]},
  \"valueQuantity\":{\"value\":38.4,\"unit\":\"Cel\"}}")
ID=$(echo "$OBS" | json '.id')
check "la ressource créée porte un id dans son corps (exigence FHIR)" "true" \
  "$([ ${#ID} -eq 36 ] && echo true || echo false)"
check "la version initiale est 1" "1" "$(echo "$OBS" | json '.meta.versionId')"

# --- Lecture et ETag -----------------------------------------------------
check "lecture de la ressource" "200" "$(code "${H[@]}" "$BASE/fhir/Observation/$ID")"
ETAG=$(curl -s -D - -o /dev/null "${H[@]}" "$BASE/fhir/Observation/$ID" | tr -d '\r' | grep -i '^etag:' | cut -d' ' -f2)
check "l'ETag porte le numéro de version, pas un hachage du corps" 'W/"1"' "$ETAG"

# --- Mise à jour et historisation ---------------------------------------
UPD=$(curl -s -X PUT "${H[@]}" "$BASE/fhir/Observation/$ID" -d "{
  \"resourceType\":\"Observation\",\"id\":\"$ID\",\"status\":\"amended\",
  \"subject\":{\"reference\":\"Patient/${PID}\"},
  \"code\":{\"coding\":[{\"code\":\"8310-5\"}]}}")
check "la mise à jour incrémente la version" "2" "$(echo "$UPD" | json '.meta.versionId')"
check "les deux versions sont conservées" "2" \
  "$(curl -s "${H[@]}" "$BASE/fhir/Observation/$ID/_history" | json '.total')"

# --- Recherche -----------------------------------------------------------
check "recherche par patient" "1" \
  "$(curl -s "${H[@]}" "$BASE/fhir/Observation?patient=$PID" | json '.total')"
check "recherche par code clinique" "1" \
  "$(curl -s "${H[@]}" "$BASE/fhir/Observation?patient=$PID&code=8310-5" | json '.total')"
check "un code absent ne remonte rien" "0" \
  "$(curl -s "${H[@]}" "$BASE/fhir/Observation?patient=$PID&code=99999-9" | json '.total')"

# --- Honnêteté des capacités --------------------------------------------
check "un paramètre non supporté est refusé, pas ignoré" "400" \
  "$(code "${H[@]}" "$BASE/fhir/Observation?patient=$PID&_include=Observation:patient")"
check "la recherche chaînée est refusée" "400" \
  "$(code "${H[@]}" "$BASE/fhir/Observation?patient=$PID&subject.name=Kouassi")"
check "un paramètre inconnu est refusé" "400" \
  "$(code "${H[@]}" "$BASE/fhir/Observation?patient=$PID&inconnu=x")"
check "un type de ressource non servi renvoie 404" "404" \
  "$(code "${H[@]}" "$BASE/fhir/Licorne/123")"
check "un identifiant malformé renvoie 404, pas 500" "404" \
  "$(code "${H[@]}" "$BASE/fhir/Observation/pas-un-uuid")"
check "un corps incohérent avec l'URL est refusé" "400" \
  "$(code -X POST "${H[@]}" "$BASE/fhir/Observation" -d "{\"resourceType\":\"Patient\",\"subject\":{\"reference\":\"Patient/${PID}\"}}")"

# --- Confidentialité : ce qui part vers l'index national -----------------
OUT_AVANT=$(psql "${PSQL_ARGS[@]}" -c "select count(*) from sync_outbox;")
curl -s -o /dev/null -X POST "${H[@]}" "$BASE/fhir/Observation" -d "{
  \"resourceType\":\"Observation\",\"status\":\"final\",
  \"subject\":{\"reference\":\"Patient/${PID}\"},
  \"code\":{\"coding\":[{\"code\":\"777\"}]},\"valueQuantity\":{\"value\":99,\"unit\":\"mg\"}}"
OUT_OBS=$(psql "${PSQL_ARGS[@]}" -c "select count(*) from sync_outbox;")
check "une Observation ne part PAS vers l'index national" "$OUT_AVANT" "$OUT_OBS"

curl -s -o /dev/null -X POST "${H[@]}" "$BASE/fhir/DocumentReference" -d "{
  \"resourceType\":\"DocumentReference\",\"status\":\"current\",
  \"subject\":{\"reference\":\"Patient/${PID}\"},
  \"type\":{\"coding\":[{\"system\":\"http://loinc.org\",\"code\":\"11488-4\"}]}}"
check "un DocumentReference publie un pointeur" "$((OUT_AVANT+1))" \
  "$(psql "${PSQL_ARGS[@]}" -c "select count(*) from sync_outbox;")"
check "aucune valeur clinique ne fuit dans l'outbox" "0" \
  "$(psql "${PSQL_ARGS[@]}" -c "select count(*) from sync_outbox where payload::text ilike '%valueQuantity%';")"

# --- Nettoyage : TRUNCATE, car DELETE est neutralisé par les RULE --------
psql "${PSQL_ARGS[@]}" -c "DO \$\$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('discharge_disposition','access_policy_setting') LOOP EXECUTE format('TRUNCATE TABLE %I CASCADE', t); END LOOP; END \$\$;" >/dev/null 2>&1

echo ""
echo "  $pass réussite(s), $fail échec(s)"
[ "$fail" -eq 0 ] || exit 1
