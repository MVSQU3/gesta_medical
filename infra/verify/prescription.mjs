/**
 * Vérification de bout en bout du contrôle d'allergie à la prescription.
 *
 * Exige : clés de développement générées, serveur démarré, seed appliqué.
 * Rejouable : nettoie les données qu'il crée (sauf les tables de référence).
 */
import * as jose from 'jose';
import fs from 'node:fs';
import { Client } from 'pg';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const keys = JSON.parse(fs.readFileSync('.dev-keys.json', 'utf8'));
const privateKey = await jose.importJWK(keys.privateKeyJwk, 'RS256');
const ATC = 'http://www.whocc.no/atc';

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
    .setSubject('dev-prescripteur')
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

console.log(`Vérification du contrôle d'allergie — ${BASE}\n`);

const medecin = await mint();

// -------------------------------------------------------------------------
// Mise en place : un patient pris en charge, allergique à la pénicilline
// -------------------------------------------------------------------------
const patient = await db.query(
  `INSERT INTO fhir_resource (resource_type, content, owner_org)
   VALUES ('Patient', '{"resourceType":"Patient"}'::jsonb, 'CHU-COCODY')
   RETURNING id`,
);
const pid = patient.rows[0].id;
const patientRef = `Patient/${pid}`;

await db.query(
  `INSERT INTO fhir_resource (resource_type, content, owner_org)
   VALUES ('Encounter', jsonb_build_object(
     'resourceType','Encounter','status','in-progress',
     'subject', jsonb_build_object('reference', $1::text),
     'class', jsonb_build_object('code','IMP'),
     'participant', jsonb_build_array(jsonb_build_object(
       'individual', jsonb_build_object('reference','Practitioner/pr-kouame')))
   ), 'CHU-COCODY')`,
  [patientRef],
);

/**
 * Enregistre une allergie sur le patient courant, PAR L API et sous la forme
 * FHIR R4 conforme.
 *
 * Deux choses se jouent ici, et la seconde a deja mordu.
 *
 * 1. On passe par POST /fhir/AllergyIntolerance, pas par un INSERT direct.
 *    Un test qui ecrit en base contourne exactement ce qu il pretend
 *    verifier : la chaine reelle d ecriture puis de relecture.
 *
 * 2. Le champ est « patient », pas « subject ». FHIR R4 nomme ainsi
 *    l element sur AllergyIntolerance. La colonne generee patient_ref ne
 *    lisait que « subject » : une allergie conforme etait rattachee a
 *    personne, le controle repondait « INCONNU » et laissait passer le
 *    medicament. Corrige par la migration 008 ; ce test est ce qui empeche
 *    la regression.
 */
async function ajouterAllergie(atc, label, criticality, status) {
  const r = await call('/fhir/AllergyIntolerance', {
    token: medecin,
    method: 'POST',
    body: {
      resourceType: 'AllergyIntolerance',
      patient: { reference: patientRef },
      criticality,
      verificationStatus: { coding: [{ code: status }] },
      code: {
        text: label,
        coding: [{ system: ATC, code: atc, display: label }],
      },
    },
  });
  if (r.status !== 201) {
    throw new Error(`allergie non enregistree (${r.status}) : ${JSON.stringify(r.json)}`);
  }
}

// -------------------------------------------------------------------------
// Statut allergique inconnu — le piège le plus dangereux
// -------------------------------------------------------------------------
const avantAllergie = await call(`/prescriptions/verifier?patient=${pid}&medicament=AMOX500`, {
  token: medecin,
});
check('sans allergie enregistrée, le statut est INCONNU', true, /INCONNU/.test(avantAllergie.json?.statutAllergique ?? ''));
check('et ce n’est pas présenté comme « aucune allergie »', true, /ne signifie pas/.test(avantAllergie.json?.statutAllergique ?? ''));

await ajouterAllergie('J01C', 'Pénicillines', 'high', 'confirmed');

// -------------------------------------------------------------------------
// Régression : l'allergie ci-dessus a été écrite par l'API avec le champ
// « patient », la forme FHIR R4 correcte pour AllergyIntolerance. Tant que
// patient_ref ne lisait que « subject », elle n'était rattachée à personne :
// le contrôle répondait « INCONNU » et laissait passer l'amoxicilline chez
// un allergique à la pénicilline. Ce contrôle est ce qui l'interdit.
// -------------------------------------------------------------------------
const relue = await call(`/prescriptions/verifier?patient=${pid}&medicament=AMOX500`, {
  token: medecin,
});
check(
  'une allergie écrite en FHIR conforme (« patient ») est bien rattachée au patient',
  'renseigné',
  relue.json?.statutAllergique,
);

// -------------------------------------------------------------------------
// Le cas qui justifie tout le module
// -------------------------------------------------------------------------
const amox = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: { patient: pid, medicament: 'AMOX500', posologie: '1 g x 3/j pendant 7 jours' },
});
check('allergie « pénicilline » + amoxicilline : prescription bloquée', 409, amox.status);
check('l’alerte est de classe, pas de molécule exacte', 'class', amox.json?.alertes?.[0]?.match);
check('elle est bloquante', 'block', amox.json?.alertes?.[0]?.level);
check('le message explique POURQUOI', true, /classe/i.test(amox.json?.alertes?.[0]?.explanation ?? ''));
check('le message dit comment passer outre', true, /justification/i.test(JSON.stringify(amox.json ?? {})));

const ecrites = await db.query(
  "SELECT count(*)::int n FROM fhir_resource WHERE resource_type = 'MedicationRequest'",
);
check('RIEN n’est écrit tant que le prescripteur n’a pas tranché', 0, ecrites.rows[0].n);

// -------------------------------------------------------------------------
// L'alternative doit passer sans bruit — sinon, fatigue d'alerte
// -------------------------------------------------------------------------
const azithro = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: { patient: pid, medicament: 'AZITHRO', posologie: '500 mg/j pendant 3 jours' },
});
check('l’alternative (macrolide) passe sans alerte', 201, azithro.status);
check('aucune alerte parasite', 0, azithro.json?.alertes?.length);

// -------------------------------------------------------------------------
// Réaction croisée entre classes — invisible au seul préfixe ATC
// -------------------------------------------------------------------------
const ceftri = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: { patient: pid, medicament: 'CEFTRI1G', posologie: '1 g/j en IV' },
});
check('céphalosporine : croisement détecté malgré des ATC éloignés', 'cross-class', ceftri.json?.alertes?.[0]?.match);
check('mais règle non validée → alerte, PAS blocage', 201, ceftri.status);
check('et le message le dit', true, /non validée/i.test(ceftri.json?.alertes?.[0]?.explanation ?? ''));

// -------------------------------------------------------------------------
// Passage outre
// -------------------------------------------------------------------------
const trop_court = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: { patient: pid, medicament: 'AMOX500', posologie: '1 g x 3/j', justification: 'ok' },
});
check('une justification vide de sens ne lève pas le blocage', 409, trop_court.status);

const outre = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: {
    patient: pid,
    medicament: 'AMOX500',
    posologie: '1 g x 3/j pendant 7 jours',
    justification: 'Allergie ancienne mal documentée, test de provocation négatif en 2024. Aucune alternative disponible.',
  },
});
check('avec une justification substantielle, la prescription passe', 201, outre.status);

const trace = await db.query(
  "SELECT count(*)::int n FROM prescription_override WHERE medication_code = 'AMOX500'",
);
check('le passage outre est journalisé', 1, trace.rows[0].n);

const contenu = await db.query(
  "SELECT justification, alerts FROM prescription_override WHERE medication_code = 'AMOX500'",
);
check('la justification est conservée', true, /provocation/.test(contenu.rows[0].justification));
check('les alertes présentées sont conservées', true, Array.isArray(contenu.rows[0].alerts) && contenu.rows[0].alerts.length > 0);

const nonBloquant = await db.query(
  "SELECT count(*)::int n FROM prescription_override WHERE medication_code = 'CEFTRI1G'",
);
check('les alertes NON bloquantes sont aussi journalisées (fatigue d’alerte)', 1, nonBloquant.rows[0].n);

// Le passage outre est un fait clinique daté : il ne se réécrit pas.
await db.query("UPDATE prescription_override SET justification = 'réécrit'");
await db.query('DELETE FROM prescription_override');
const apres = await db.query('SELECT count(*)::int n FROM prescription_override');
check('la trace de passage outre résiste à UPDATE et DELETE', 2, apres.rows[0].n);

// -------------------------------------------------------------------------
// Statut de vérification
// -------------------------------------------------------------------------
await db.query("UPDATE fhir_resource SET content = jsonb_set(content, '{verificationStatus,coding,0,code}', '\"refuted\"') WHERE resource_type = 'AllergyIntolerance'");
const refute = await call(`/prescriptions/verifier?patient=${pid}&medicament=AMOX500`, {
  token: medecin,
});
check('une allergie RÉFUTÉE ne déclenche plus rien', 0, refute.json?.alertes?.length);
check('mais le statut allergique reste « renseigné »', 'renseigné', refute.json?.statutAllergique);

// -------------------------------------------------------------------------
// Formulaire et contrôle d'accès
// -------------------------------------------------------------------------
const inconnu = await call('/prescriptions', {
  token: medecin,
  method: 'POST',
  body: { patient: pid, medicament: 'INEXISTANT', posologie: '1 cp' },
});
check('un médicament hors formulaire est refusé', 404, inconnu.status);
check('et la raison est expliquée', true, /contrôle d'allergie|controle d'allergie/i.test(JSON.stringify(inconnu.json ?? {})));

check('sans jeton, aucune prescription', 401, (await call('/prescriptions/verifier?patient=x&medicament=AMOX500')).status);
check(
  'un rôle non prescripteur est refusé',
  403,
  (await call('/prescriptions', {
    token: await mint({ roles: ['admin-clerk'] }),
    method: 'POST',
    body: { patient: pid, medicament: 'AZITHRO', posologie: '500 mg' },
  })).status,
);
check(
  'un médecin sans relation de soin est refusé',
  403,
  (await call('/prescriptions', {
    token: await mint({ practitioner_id: 'pr-etranger' }),
    method: 'POST',
    body: { patient: pid, medicament: 'AZITHRO', posologie: '500 mg' },
  })).status,
);

// -------------------------------------------------------------------------
// La prescription est une donnée clinique comme une autre
// -------------------------------------------------------------------------
const ordonnance = await db.query(
  `SELECT content -> 'requester' ->> 'reference' AS prescripteur,
          content -> 'medicationCodeableConcept' -> 'coding' -> 0 ->> 'code' AS atc
     FROM fhir_resource
    WHERE resource_type = 'MedicationRequest'
    ORDER BY last_updated DESC LIMIT 1`,
);
check('l’ordonnance nomme son prescripteur', 'Practitioner/pr-kouame', ordonnance.rows[0]?.prescripteur);
check('elle porte le code ATC, exploitable par le contrôle', true, /^J01/.test(ordonnance.rows[0]?.atc ?? ''));

// -------------------------------------------------------------------------
// Nettoyage — les tables de référence sont préservées
// -------------------------------------------------------------------------
await db.query('SELECT dmpn_reset_transient()');
await db.end();

console.log(`\n  ${pass} réussite(s), ${fail} échec(s)`);
process.exit(fail === 0 ? 0 : 1);
