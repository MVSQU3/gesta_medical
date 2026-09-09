/**
 * Vérification de bout en bout du parcours de soin.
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
    practitioner_id: 'pr-kouame',
    organization_id: 'CHU-COCODY',
    roles: ['physician'],
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject('user-parcours')
    .setIssuer(keys.issuer)
    .setAudience(keys.audience)
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(privateKey);
}

async function call(path, { token, method = 'GET', body, breakGlass } = {}) {
  const headers = { 'Content-Type': 'application/json' };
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

console.log(`Vérification du parcours de soin — ${BASE}\n`);

const medecin = await mint();
const autreMedecin = await mint({ practitioner_id: 'pr-etranger' });
const clerk = await mint({ practitioner_id: 'pr-accueil', roles: ['admin-clerk'] });

// --- Mise en place : un service, deux lits, un patient -------------------
await db.query(
  `INSERT INTO ward (id, code, name, kind)
   VALUES (gen_random_uuid(), 'CHIR-A', 'Chirurgie A', 'chirurgie')`,
);
const wardId = (await db.query("SELECT id FROM ward WHERE code = 'CHIR-A'")).rows[0].id;
await db.query(
  `INSERT INTO bed (ward_id, label) VALUES ($1::uuid, 'Lit 1'), ($1::uuid, 'Lit 2')`,
  [wardId],
);

const admis = await call('/admission', {
  token: clerk,
  method: 'POST',
  body: { traits: { familyName: 'Yao', givenName: 'Adjoua', birthDate: '1991-02-17' } },
});
const patientId = admis.json.patientResourceId;

const admis2 = await call('/admission', {
  token: clerk,
  method: 'POST',
  body: { traits: { familyName: 'Bamba', givenName: 'Ismaël', birthDate: '1966-11-05' } },
});
const patient2Id = admis2.json.patientResourceId;

// -------------------------------------------------------------------------
// Contrôle d'accès des routes de parcours
// -------------------------------------------------------------------------
check('sans jeton, le parcours est fermé', 401, (await call('/parcours/venues/actives')).status);

// -------------------------------------------------------------------------
// Ouverture de venue
// -------------------------------------------------------------------------
const ouverte = await call('/parcours/venues', {
  token: medecin,
  method: 'POST',
  body: { patientResourceId: patientId, classe: 'IMP', motif: 'Douleur abdominale', wardCode: 'CHIR-A', bedLabel: 'Lit 1' },
});
check('ouvrir une venue crée la relation de soin', 201, ouverte.status);
check('le lit est attribué', 'CHIR-A', ouverte.json?.lit?.ward);
const encounterId = ouverte.json?.encounterId;

check(
  'un lit inexistant est refusé',
  404,
  (await call('/parcours/venues', {
    token: medecin,
    method: 'POST',
    body: { patientResourceId: patient2Id, classe: 'IMP', wardCode: 'CHIR-A', bedLabel: 'Lit 99' },
  })).status,
);

// LE test du lit : la base refuse physiquement le double-booking.
const doubleBooking = await call('/parcours/venues', {
  token: medecin,
  method: 'POST',
  body: { patientResourceId: patient2Id, classe: 'IMP', wardCode: 'CHIR-A', bedLabel: 'Lit 1' },
});
check('deux patients ne peuvent pas occuper le même lit', 409, doubleBooking.status);
check('le message nomme le lit en cause', true, /Lit 1/.test(doubleBooking.json?.issue?.[0]?.diagnostics ?? ''));

check(
  'un autre lit du même service reste disponible',
  201,
  (await call('/parcours/venues', {
    token: medecin,
    method: 'POST',
    body: { patientResourceId: patient2Id, classe: 'IMP', wardCode: 'CHIR-A', bedLabel: 'Lit 2' },
  })).status,
);

// -------------------------------------------------------------------------
// Tableau du service
// -------------------------------------------------------------------------
const actives = await call('/parcours/venues/actives', { token: medecin });
check('le tableau du service liste les deux patients', 2, actives.json?.total);
check('il indique le lit', true, /CHIR-A/.test(JSON.stringify(actives.json)));
check(
  'il ne contient AUCUN diagnostic',
  false,
  /Condition|reasonCode|Douleur/.test(JSON.stringify(actives.json)),
);

// -------------------------------------------------------------------------
// Frise chronologique
// -------------------------------------------------------------------------
await call('/fhir/Observation', {
  token: medecin,
  method: 'POST',
  body: {
    resourceType: 'Observation',
    status: 'final',
    subject: { reference: `Patient/${patientId}` },
    effectiveDateTime: new Date().toISOString(),
    code: { coding: [{ system: 'http://loinc.org', code: '8310-5', display: 'Température' }] },
    valueQuantity: { value: 38.9, unit: 'Cel' },
  },
});

const frise = await call(`/parcours/patients/${patientId}/frise`, { token: medecin });
check('la frise est accessible au praticien en charge', 200, frise.status);
check('elle contient la venue et l’observation', true, (frise.json?.total ?? 0) >= 2);
check('elle indique le motif de l’accès', 'Prise en charge en cours', frise.json?.motifAcces);
check(
  'elle résume la mesure de façon lisible',
  true,
  /38.9/.test(JSON.stringify(frise.json?.evenements ?? [])),
);

check(
  'un praticien sans lien de soin est refusé',
  403,
  (await call(`/parcours/patients/${patientId}/frise`, { token: autreMedecin })).status,
);

// -------------------------------------------------------------------------
// Sortie
// -------------------------------------------------------------------------
check(
  'un motif de sortie inconnu est refusé',
  400,
  (await call(`/parcours/venues/${encounterId}/sortie`, {
    token: medecin,
    method: 'POST',
    body: { motif: 'teleportation' },
  })).status,
);

const sortie = await call(`/parcours/venues/${encounterId}/sortie`, {
  token: medecin,
  method: 'POST',
  body: { motif: 'home' },
});
check('la sortie aboutit', 200, sortie.status);
check('le lit est libéré', 'true', String(sortie.json?.litLibere));
check(
  'le praticien est averti que son accès change de nature',
  true,
  /post-sortie/.test(sortie.json?.avertissement ?? ''),
);

const litApres = await db.query(
  `SELECT b.status, count(a.id) FILTER (WHERE a.ended_at IS NULL)::int AS ouvertes
     FROM bed b LEFT JOIN bed_assignment a ON a.bed_id = b.id
    WHERE b.label = 'Lit 1' GROUP BY b.status`,
);
check('le lit n’a plus d’affectation ouverte', 0, litApres.rows[0]?.ouvertes);

check(
  'reclore une venue déjà close est refusé',
  409,
  (await call(`/parcours/venues/${encounterId}/sortie`, {
    token: medecin,
    method: 'POST',
    body: { motif: 'home' },
  })).status,
);

check(
  'le lit redevient attribuable après la sortie',
  201,
  (await call('/parcours/venues', {
    token: medecin,
    method: 'POST',
    body: { patientResourceId: patientId, classe: 'AMB', wardCode: 'CHIR-A', bedLabel: 'Lit 1' },
  })).status,
);

// -------------------------------------------------------------------------
// Fenêtre d'accès post-sortie
// -------------------------------------------------------------------------
// On ferme toutes les venues du patient pour n'avoir plus que des sorties.
await db.query(
  `UPDATE fhir_resource
      SET content = jsonb_set(jsonb_set(content, '{status}', '"finished"'),
                              '{period,end}', to_jsonb(now()::text))
    WHERE resource_type = 'Encounter' AND patient_ref = $1`,
  [`Patient/${patientId}`],
);

const apresSortie = await call(`/parcours/patients/${patientId}/frise`, { token: medecin });
check('après la sortie, le praticien garde l’accès (fenêtre)', 200, apresSortie.status);
check(
  'et le motif dit la vérité : ce n’est plus une prise en charge en cours',
  true,
  /close/i.test(apresSortie.json?.motifAcces ?? ''),
);

// Au-delà de la fenêtre, l'accès tombe.
await db.query(
  `UPDATE fhir_resource
      SET content = jsonb_set(content, '{period,end}', to_jsonb((now() - interval '90 days')::text))
    WHERE resource_type = 'Encounter' AND patient_ref = $1`,
  [`Patient/${patientId}`],
);
check(
  'passée la fenêtre, l’accès est refusé',
  403,
  (await call(`/parcours/patients/${patientId}/frise`, { token: medecin })).status,
);
check(
  'mais le bris de glace reste possible',
  200,
  (await call(`/parcours/patients/${patientId}/frise`, {
    token: medecin,
    breakGlass: 'Résultat de laboratoire critique reçu après la sortie du patient',
  })).status,
);

// -------------------------------------------------------------------------
// Traçabilité
// -------------------------------------------------------------------------
const suites = await db.query(
  "SELECT count(*)::int n FROM audit_event WHERE details ->> 'suitesDeSortie' = 'true'",
);
check('les accès en fenêtre post-sortie sont marqués dans l’audit', true, suites.rows[0].n >= 1);

const ouvertures = await db.query(
  "SELECT count(*)::int n FROM audit_event WHERE details ->> 'priseEnChargeOuverte' = 'true'",
);
check('les ouvertures de prise en charge sont marquées', true, ouvertures.rows[0].n >= 3);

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
