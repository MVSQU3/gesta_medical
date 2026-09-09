/**
 * Vérification de bout en bout de l'admission au guichet.
 *
 * Exige : clés de développement générées et serveur démarré.
 * Rejouable : nettoie les données qu'il crée.
 */
import * as jose from 'jose';
import fs from 'node:fs';
import { Client } from 'pg';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const keys = JSON.parse(fs.readFileSync('.dev-keys.json', 'utf8'));
const privateKey = await jose.importJWK(keys.privateKeyJwk, 'RS256');

let pass = 0;
let fail = 0;
function check(label, expected, actual) {
  if (String(expected) === String(actual)) {
    console.log(`  OK    ${label}`);
    pass++;
  } else {
    console.log(`  ECHEC ${label} — attendu « ${expected} », obtenu « ${actual} »`);
    fail++;
  }
}

async function mint(claims = {}) {
  return new jose.SignJWT({
    practitioner_id: 'pr-accueil',
    organization_id: 'CHU-COCODY',
    roles: ['admin-clerk'],
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject('user-guichet')
    .setIssuer(keys.issuer)
    .setAudience(keys.audience)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

async function call(path, { token, method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const db = new Client({
  host: 'localhost',
  database: 'dmpn_hospital',
  user: 'dmpn',
  password: process.env.PGPASSWORD,
});
await db.connect();

console.log(`Vérification de l'admission — ${BASE}\n`);

const clerk = await mint();

// -------------------------------------------------------------------------
// Contrôle d'accès du guichet
// -------------------------------------------------------------------------
check("sans jeton, le guichet est fermé", 401, (await call('/admission/search?q=oue')).status);
check(
  'un rôle non habilité est refusé',
  403,
  (await call('/admission/search?q=oue', { token: await mint({ roles: ['comptable'] }) })).status,
);
check(
  'une recherche trop courte est refusée',
  400,
  (await call('/admission/search?q=o', { token: clerk })).status,
);

// -------------------------------------------------------------------------
// Admission d'un patient SANS aucun papier
// -------------------------------------------------------------------------
const sansPapiers = await call('/admission', {
  token: clerk,
  method: 'POST',
  body: { traits: { familyName: 'Kouassi', givenName: 'Aminata', motherName: "N'Guessan Mariam" } },
});
check('un patient sans état civil peut être admis', 201, sansPapiers.status);
check('aucun NPI à ce stade — c’est le cas normal', 'null', String(sansPapiers.json?.npi));
check('le dossier part en file de rapprochement', 'pending', sansPapiers.json?.npiStatus);
check(
  'le numéro de dossier est généré localement, au bon format',
  true,
  /^CHU-COCODY-\d{4}-\d{6}$/.test(sansPapiers.json?.localNumber ?? ''),
);

const patientId = sansPapiers.json.id;
const resourceId = sansPapiers.json.patientResourceId;

// La ressource FHIR Patient doit exister et porter son propre id.
const fhirRow = await db.query(
  `SELECT content ->> 'id' AS id, content -> 'name' -> 0 ->> 'family' AS family
     FROM fhir_resource WHERE id = $1::uuid AND resource_type = 'Patient'`,
  [resourceId],
);
check('une ressource FHIR Patient est créée', 1, fhirRow.rows.length);
check('elle porte son identifiant dans son corps', resourceId, fhirRow.rows[0]?.id);
check('elle porte le nom du patient', 'Kouassi', fhirRow.rows[0]?.family);

// -------------------------------------------------------------------------
// Recherche au guichet : tolérante à la faute de frappe
// -------------------------------------------------------------------------
const recherche = await call('/admission/search?q=Kouassi', { token: clerk });
check('la recherche trouve malgré l’accent manquant', true, (recherche.json?.total ?? 0) >= 1);

const fauteFrappe = await call('/admission/search?q=Kouasi', { token: clerk });
check('la recherche tolère une lettre manquante', true, (fauteFrappe.json?.total ?? 0) >= 1);

// -------------------------------------------------------------------------
// LA règle du guichet : aucune donnée clinique ne sort d'ici
// -------------------------------------------------------------------------
await db.query(
  `INSERT INTO fhir_resource (resource_type, content, owner_org)
   VALUES ('Condition', jsonb_build_object(
     'resourceType','Condition',
     'subject', jsonb_build_object('reference', 'Patient/' || $1::text),
     'code', jsonb_build_object('coding', jsonb_build_array(
        jsonb_build_object('system','http://hl7.org/fhir/sid/icd-10','code','E11')))
   ), 'CHU-COCODY')`,
  [resourceId],
);
const apresDiagnostic = await call('/admission/search?q=Kouassi', { token: clerk });
const corps = JSON.stringify(apresDiagnostic.json);
check(
  'aucun code de diagnostic ne fuit par le guichet',
  false,
  corps.includes('E11') || corps.includes('Condition'),
);

// -------------------------------------------------------------------------
// Détection de doublon
// -------------------------------------------------------------------------
const quasiDoublon = {
  traits: { familyName: 'Kouassi', givenName: 'Aminatta', motherName: "N'Guessan Mariam" },
};
const alerte = await call('/admission', { token: clerk, method: 'POST', body: quasiDoublon });
check('un quasi-doublon interrompt l’admission', 409, alerte.status);
check('les candidats sont montrés à l’agent', true, (alerte.json?.candidates?.length ?? 0) >= 1);
check(
  'le message dit comment passer outre',
  true,
  /confirmNew/.test(JSON.stringify(alerte.json ?? {})),
);
check('rien n’a été créé tant que l’agent n’a pas tranché', 1, (
  await db.query("SELECT count(*)::int n FROM local_patient")
).rows[0].n);

const confirme = await call('/admission', {
  token: clerk,
  method: 'POST',
  body: { ...quasiDoublon, confirmNew: true },
});
check('après confirmation, le dossier est créé', 201, confirme.status);

const trace = await db.query('SELECT count(*)::int n, max(decision) d FROM admission_duplicate_review');
check('la proposition faite à l’agent est journalisée', 1, trace.rows[0].n);
check('la décision de l’agent est conservée', 'nouveau', trace.rows[0].d);

// -------------------------------------------------------------------------
// File de rapprochement et attribution du NPI
// -------------------------------------------------------------------------
const file = await call('/admission/pending-npi', { token: clerk });
check('les deux dossiers attendent un NPI', 2, file.json?.total);

const NPI = 'CI-aaaaaaaa-1111-4111-8111-abcdefabcdef';
check(
  'un NPI mal formé est refusé',
  400,
  (await call(`/admission/${patientId}/npi`, { token: clerk, method: 'POST', body: { npi: 'CI-123' } }))
    .status,
);
check(
  'le rattachement du NPI aboutit',
  200,
  (await call(`/admission/${patientId}/npi`, { token: clerk, method: 'POST', body: { npi: NPI } })).status,
);

const apres = await db.query(
  'SELECT npi, npi_status FROM local_patient WHERE id = $1::uuid',
  [patientId],
);
check('le dossier local porte le NPI', NPI, apres.rows[0]?.npi);
check('son statut passe à « matched »', 'matched', apres.rows[0]?.npi_status);

// Le NPI doit AUSSI être dans la ressource FHIR : c'est là que le contrôle
// d'accès le cherche pour évaluer le consentement.
const dansFhir = await db.query(
  `SELECT count(*)::int n FROM fhir_resource
    WHERE id = $1::uuid
      AND content -> 'identifier' @> jsonb_build_array(
            jsonb_build_object('system','https://sante.gouv.ci/npi','value',$2::text))`,
  [resourceId, NPI],
);
check('le NPI est aussi écrit dans la ressource FHIR', 1, dansFhir.rows[0].n);

const fileApres = await call('/admission/pending-npi', { token: clerk });
check('le dossier rattaché quitte la file', 1, fileApres.json?.total);

// -------------------------------------------------------------------------
// Traçabilité
// -------------------------------------------------------------------------
const audit = await db.query(
  "SELECT count(*)::int n FROM audit_event WHERE details ->> 'portee' = 'guichet'",
);
check('chaque accès au guichet est audité', true, audit.rows[0].n >= 8);

const refus = await db.query(
  "SELECT count(*)::int n FROM audit_event WHERE details ->> 'portee' = 'guichet' AND outcome = 'denied'",
);
check('les refus du guichet sont tracés aussi', true, refus.rows[0].n >= 1);

// -------------------------------------------------------------------------
await db.query(
  `DO $$ DECLARE t text; BEGIN
     FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public'
              AND tablename NOT IN ('discharge_disposition','access_policy_setting') LOOP
       EXECUTE format('TRUNCATE TABLE %I CASCADE', t);
     END LOOP;
   END $$;`,
);
await db.end();

console.log(`\n  ${pass} réussite(s), ${fail} échec(s)`);
process.exit(fail === 0 ? 0 : 1);
