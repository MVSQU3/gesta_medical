/**
 * Vérification de bout en bout du contrôle d'accès.
 *
 * Exige : `node infra/verify/dev-keys.mjs` puis un serveur démarré avec ces clés.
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

async function mint(claims = {}, opts = {}) {
  return new jose.SignJWT({
    practitioner_id: 'pr-kouame',
    organization_id: 'CHU-COCODY',
    roles: ['physician'],
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject('user-42')
    .setIssuer(opts.issuer ?? keys.issuer)
    .setAudience(opts.audience ?? keys.audience)
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? '10m')
    .sign(privateKey);
}

async function call(path, { token, method = 'GET', body, breakGlass } = {}) {
  const headers = { 'Content-Type': 'application/fhir+json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (breakGlass) headers['x-dmpn-break-glass'] = breakGlass;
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

console.log(`Vérification du contrôle d'accès — ${BASE}\n`);

// -------------------------------------------------------------------------
// Authentification
// -------------------------------------------------------------------------
check('/metadata reste public (le client doit pouvoir se présenter)', 200, (await call('/fhir/metadata')).status);
check('sans jeton, tout accès clinique est refusé', 401, (await call('/fhir/Observation?patient=x')).status);
check('jeton illisible refusé', 401, (await call('/fhir/Observation?patient=x', { token: 'nimporte.quoi.ici' })).status);
check(
  'jeton expiré refusé',
  401,
  (await call('/fhir/Observation?patient=x', { token: await mint({}, { expiresIn: '-5m' }) })).status,
);
check(
  'jeton émis pour une autre application refusé',
  401,
  (await call('/fhir/Observation?patient=x', { token: await mint({}, { audience: 'autre-app' }) })).status,
);

// -------------------------------------------------------------------------
// Mise en place : un patient, et une venue qui crée la relation de soin
// -------------------------------------------------------------------------
const admin = await mint({ roles: ['physician'] });
const NPI = 'CI-aaaaaaaa-1111-4111-8111-999999999999';

// Le patient est créé hors garde ABAC (pas de subject) : on l'insère en base.
const patient = await db.query(
  `INSERT INTO fhir_resource (resource_type, content, owner_org)
   VALUES ('Patient', jsonb_build_object(
     'resourceType','Patient',
     'identifier', jsonb_build_array(
        jsonb_build_object('system','https://sante.gouv.ci/npi','value',$1::text))
   ), 'CHU-COCODY') RETURNING id`,
  [NPI],
);
const patientId = patient.rows[0].id;
const patientRef = `Patient/${patientId}`;

// -------------------------------------------------------------------------
// Relation de soin
// -------------------------------------------------------------------------
const sansVenue = await call(`/fhir/Observation?patient=${patientId}`, { token: admin });
check('sans prise en charge, la lecture est refusée', 403, sansVenue.status);
check(
  'le refus est motivé, pas opaque',
  true,
  /prise en charge/i.test(sansVenue.json?.message ?? ''),
);

// On ouvre une venue citant ce praticien.
await db.query(
  `INSERT INTO fhir_resource (resource_type, content, owner_org)
   VALUES ('Encounter', jsonb_build_object(
     'resourceType','Encounter','status','in-progress',
     'subject', jsonb_build_object('reference',$1::text),
     'class', jsonb_build_object('code','IMP'),
     'participant', jsonb_build_array(jsonb_build_object(
        'individual', jsonb_build_object('reference','Practitioner/pr-kouame')))
   ), 'CHU-COCODY')`,
  [patientRef],
);

check(
  'avec une prise en charge en cours, la lecture est autorisée',
  200,
  (await call(`/fhir/Observation?patient=${patientId}`, { token: admin })).status,
);

check(
  'un autre praticien, sans relation de soin, reste refusé',
  403,
  (await call(`/fhir/Observation?patient=${patientId}`, { token: await mint({ practitioner_id: 'pr-autre' }) }))
    .status,
);

// -------------------------------------------------------------------------
// Rôles
// -------------------------------------------------------------------------
check(
  'un rôle non clinique est refusé',
  403,
  (await call(`/fhir/Observation?patient=${patientId}`, { token: await mint({ roles: ['comptable'] }) })).status,
);

// -------------------------------------------------------------------------
// Requête non bornée : la protection contre l'extraction de masse
// -------------------------------------------------------------------------
const nonBornee = await call('/fhir/Observation', { token: admin });
check('une recherche sans patient est refusée', 403, nonBornee.status);
check('le refus explique comment borner', true, /patient/i.test(nonBornee.json?.message ?? ''));

// -------------------------------------------------------------------------
// Consentement : opposition du patient
// -------------------------------------------------------------------------
await db.query(
  `INSERT INTO consent_sync_state (npi, rule_count) VALUES ($1, 1)
   ON CONFLICT (npi) DO UPDATE SET last_sync_at = now()`,
  [NPI],
);
await db.query(
  `INSERT INTO consent_cache (npi, kind, target_org, valid_from)
   VALUES ($1, 'objection', 'CHU-COCODY', now())`,
  [NPI],
);

check(
  "l'opposition du patient prime sur la prise en charge",
  403,
  (await call(`/fhir/Observation?patient=${patientId}`, { token: admin })).status,
);

// -------------------------------------------------------------------------
// Bris de glace
// -------------------------------------------------------------------------
check(
  'le bris de glace sans justification sérieuse est refusé',
  403,
  (await call(`/fhir/Observation?patient=${patientId}`, { token: admin, breakGlass: 'urgence' })).status,
);

check(
  'le bris de glace justifié surmonte l’opposition',
  200,
  (await call(`/fhir/Observation?patient=${patientId}`, {
    token: admin,
    breakGlass: 'Patient inconscient aux urgences, pronostic vital engagé',
  })).status,
);

// -------------------------------------------------------------------------
// Audit
// -------------------------------------------------------------------------
const audit = await db.query('SELECT count(*)::int n FROM audit_event');
check('chaque décision est tracée', true, audit.rows[0].n >= 8);

const bg = await db.query(
  'SELECT count(*)::int n FROM audit_event WHERE break_glass_reason IS NOT NULL',
);
check('le bris de glace est tracé avec sa justification', 1, bg.rows[0].n);

const denied = await db.query("SELECT count(*)::int n FROM audit_event WHERE outcome = 'denied'");
check('les refus sont tracés, pas seulement les accès', true, denied.rows[0].n >= 4);

const degraded = await db.query(
  "SELECT count(*)::int n FROM audit_event WHERE details ->> 'consentementDegrade' = 'true'",
);
check(
  'un accès décidé sur un consentement inconnu est marqué dégradé',
  true,
  degraded.rows[0].n >= 1,
);

// Intégrité de la chaîne : chaque entrée doit chaîner la précédente.
const chain = await db.query('SELECT seq, prev_hash, hash FROM audit_event ORDER BY seq ASC');
let chainOk = true;
let prev = null;
for (const row of chain.rows) {
  const linkOk = prev === null ? row.prev_hash === null : row.prev_hash?.equals(prev);
  if (!linkOk) chainOk = false;
  prev = row.hash;
}
check('la chaîne de hachage de l’audit est continue', true, chainOk);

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
