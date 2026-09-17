/**
 * Vérification de la synchronisation hôpital → index national.
 *
 * On ne vérifie pas que le publieur « tourne » : on vérifie qu'un document
 * créé à l'hôpital arrive au national SOUS FORME DE POINTEUR, que rien de
 * clinique ne traverse, et qu'un document sensible perd son type AVANT
 * d'être émis.
 *
 * Prérequis : les deux serveurs démarrés, et le nœud lancé avec
 * DMPN_NATIONAL_URL + DMPN_NODE_TOKEN.
 */
import { Client } from 'pg';
import { execSync } from 'node:child_process';

const HOSP = process.env.BASE ?? 'http://localhost:3000';
const NAT = process.env.BASE_NATIONAL ?? 'http://localhost:3100';

let ok = 0;
let ko = 0;

function check(nom, attendu, obtenu) {
  const bon = JSON.stringify(attendu) === JSON.stringify(obtenu);
  if (bon) { ok++; console.log(`  OK    ${nom}`); }
  else { ko++; console.log(`  ECHEC ${nom} — attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`); }
}
const checkVrai = (nom, c) => check(nom, true, Boolean(c));

const jeton = (a) =>
  execSync(`npm run -s dev:token -- ${a}`, { encoding: 'utf8' })
    .trim().split(String.fromCharCode(10)).pop().trim();

async function appel(base, chemin, token, method = 'GET', body) {
  const r = await fetch(base + chemin, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

const hosp = new Client({ host: 'localhost', database: 'dmpn_hospital', user: 'dmpn', password: process.env.PGPASSWORD });
const nat = new Client({ host: 'localhost', database: 'dmpn_national', user: 'dmpn', password: process.env.PGPASSWORD });
await hosp.connect();
await nat.connect();

console.log(`Vérification de la synchronisation — ${HOSP} → ${NAT}\n`);

await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');

const guichet = jeton('--role admin-clerk --org CHU-COCODY');
const medecin = jeton('--role physician --org CHU-COCODY');

// -------------------------------------------------------------------------
// Habilitation du publieur
// -------------------------------------------------------------------------
const sansRole = await appel(NAT, '/registre/documents', guichet, 'POST', {
  npi: 'CI-00000000-0000-4000-8000-000000000000',
  pointeurs: [{ resourceId: 'x', resourceType: 'Encounter', clinicalDate: new Date().toISOString(), confidentiality: 'normal' }],
});
check("un agent d'accueil ne dépose pas de pointeurs", 403, sansRole.status);

const inconnu = await appel(NAT, '/registre/documents', jeton('--role node-publisher --org CLINIQUE-FANTOME'), 'POST', {
  npi: 'CI-00000000-0000-4000-8000-000000000000',
  pointeurs: [{ resourceId: 'x', resourceType: 'Encounter', clinicalDate: new Date().toISOString(), confidentiality: 'normal' }],
});
check('un établissement non enrôlé ne dépose rien', 403, inconnu.status);

// -------------------------------------------------------------------------
// Le déclencheur alimente l'outbox, quel que soit le chemin d'écriture
// -------------------------------------------------------------------------
const adm = await appel(HOSP, '/admission', guichet, 'POST', {
  traits: { familyName: 'Traore', givenName: 'Ibrahim', birthDate: '1979-05-08', gender: 'male', motherName: 'Salimata Bamba' },
});
check('admission au guichet', 201, adm.status);

const res = await appel(NAT, '/identity/resolve', guichet, 'POST', {
  traits: { familyName: 'Traore', givenName: 'Ibrahim', birthDate: '1979-05-08', gender: 'male', motherName: 'Salimata Bamba' },
  localNumber: adm.json.localNumber,
});
const npi = res.json.npi;
await appel(HOSP, `/admission/${adm.json.id}/npi`, guichet, 'POST', { npi });

// Le module parcours écrit son Encounter par un INSERT direct : il contourne
// `FhirRepository`. C'est précisément le chemin qui, avant la migration 009,
// ne remplissait jamais l'outbox — sans erreur ni alerte.
const venue = await appel(HOSP, '/parcours/venues', medecin, 'POST', {
  patientResourceId: adm.json.patientResourceId, classe: 'AMB', motif: 'Suivi',
});
check('venue ouverte par le module parcours', 201, venue.status);

const enFile = await hosp.query("SELECT count(*)::int AS n FROM sync_outbox WHERE resource_type = 'Encounter'");
checkVrai("l'écriture DIRECTE du module parcours alimente quand même l'outbox", enFile.rows[0].n >= 1);

// -------------------------------------------------------------------------
// Publication automatique
// -------------------------------------------------------------------------
let vu = null;
for (let i = 0; i < 25; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const reg = await appel(NAT, `/registre/patients/${npi}/documents`, guichet);
  if ((reg.json?.total ?? 0) > 0) { vu = reg.json; break; }
}
checkVrai('le pointeur atteint le national SANS intervention', Boolean(vu));

if (vu) {
  const enc = vu.documents.find((d) => d.resourceType === 'Encounter');
  checkVrai('la venue y figure', Boolean(enc));
  check("l'établissement détenteur est nommé", 'CHU-COCODY', enc?.ownerOrg);
  checkVrai("l'API rappelle qu'elle ne rend que des références", /OÙ chercher/.test(vu.avertissement ?? ''));
}

const marque = await hosp.query('SELECT count(*)::int AS n FROM sync_outbox WHERE published_at IS NOT NULL');
checkVrai('les lignes publiées sont marquées', marque.rows[0].n >= 1);

// -------------------------------------------------------------------------
// LE POINT CENTRAL : un document sensible perd son type AVANT émission
// -------------------------------------------------------------------------
const doc = await appel(HOSP, '/fhir/DiagnosticReport', medecin, 'POST', {
  resourceType: 'DiagnosticReport',
  status: 'final',
  subject: { reference: `Patient/${adm.json.patientResourceId}` },
  effectiveDateTime: new Date().toISOString(),
  meta: { security: [{ code: 'restricted' }] },
  code: { coding: [{ system: 'http://loinc.org', code: '51855-5', display: 'Evaluation psychiatrique' }] },
});
check('document sensible créé à l’hôpital', 201, doc.status);

const local = await hosp.query(
  "SELECT payload->>'typeCode' AS t FROM sync_outbox WHERE resource_type = 'DiagnosticReport' ORDER BY seq DESC LIMIT 1",
);
check("l'hôpital, lui, connaît le type", '51855-5', local.rows[0]?.t);

let sensible = null;
for (let i = 0; i < 25; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const reg = await appel(NAT, `/registre/patients/${npi}/documents`, guichet);
  sensible = (reg.json?.documents ?? []).find((d) => d.resourceType === 'DiagnosticReport');
  if (sensible) break;
}
checkVrai("l'existence du document sensible EST signalée", Boolean(sensible));
check('mais son type est masqué', true, sensible?.typeMasque);
checkVrai(
  "et le praticien est invité à demander l'accès au détenteur",
  /demander l/i.test(sensible?.note ?? ''),
);

// La preuve par la base : le code de psychiatrie n'existe nulle part au national.
const fuite = await nat.query(
  "SELECT count(*)::int AS n FROM document_index WHERE type_code LIKE '%51855%' OR coalesce(type_display,'') ILIKE '%psychiatr%'",
);
check('le code LOINC sensible n’est STOCKÉ nulle part au national', 0, fuite.rows[0].n);

// Filet côté national : un nœud défaillant qui enverrait le type est refusé.
const triche = await appel(NAT, '/registre/documents', jeton('--role node-publisher --org CHU-COCODY'), 'POST', {
  npi,
  pointeurs: [{
    resourceId: '11111111-1111-4111-8111-111111111111',
    resourceType: 'DiagnosticReport',
    typeCode: '51855-5',
    typeSystem: 'http://loinc.org',
    clinicalDate: new Date().toISOString(),
    confidentiality: 'restricted',
  }],
});
check('un pointeur sensible AVEC son type est refusé', 207, triche.status);
checkVrai('et le motif explique à qui incombe le masquage', /masquage incombe au nœud/.test(triche.json?.rejetes?.[0]?.motif ?? ''));

// -------------------------------------------------------------------------
// Idempotence : rejouer est sans effet
// -------------------------------------------------------------------------
const avant = await nat.query('SELECT count(*)::int AS n FROM document_index');
const rejeu = await appel(NAT, '/registre/documents', jeton('--role node-publisher --org CHU-COCODY'), 'POST', {
  npi,
  pointeurs: [{
    resourceId: venue.json.encounterId,
    resourceType: 'Encounter',
    typeCode: 'AMB',
    typeSystem: 'urn:dmpn:classe',
    clinicalDate: new Date().toISOString(),
    confidentiality: 'normal',
  }],
});
check('rejouer un pointeur est accepté', 200, rejeu.status);
const apres = await nat.query('SELECT count(*)::int AS n FROM document_index');
check('et ne crée aucun doublon', avant.rows[0].n, apres.rows[0].n);

// -------------------------------------------------------------------------
// Aucune donnée clinique ne doit exister au national
// -------------------------------------------------------------------------
/*
 * Ce contrôle a d'abord été écrit sur les NOMS de colonnes — et il a signalé
 * `patient_identifier.value`, qui est un numéro de dossier, pas un contenu
 * clinique. Un test qui se trompe de cible est pire qu'absent : on finit par
 * l'ignorer, puis par le désactiver.
 *
 * Ce qui est réellement vérifiable, c'est la FORME : du contenu clinique
 * arrive nécessairement en JSON, parce que c'est ainsi que FHIR se transporte.
 * On énumère donc les colonnes jsonb de la base nationale et on exige que ce
 * soient EXACTEMENT les deux connues et justifiées. Ajouter demain une colonne
 * « résumé du document » fera échouer ce contrôle, bruyamment.
 */
const jsonbs = await nat.query(`
  SELECT table_name || '.' || column_name AS col
  FROM information_schema.columns
  WHERE table_schema = 'public' AND data_type = 'jsonb'
  ORDER BY 1
`);
check(
  'les seules colonnes JSON du national sont celles connues et justifiées',
  ['identity_review.suggestions', 'national_audit.details'],
  jsonbs.rows.map((r) => r.col),
);

// Et le registre de pointeurs ne porte QUE des références : pas de texte libre
// où un contenu pourrait se glisser.
const cols = await nat.query(`
  SELECT column_name FROM information_schema.columns
  WHERE table_schema='public' AND table_name='document_index' ORDER BY 1
`);
check(
  'document_index ne porte que des champs de pointeur',
  [
    'clinical_date', 'confidentiality', 'id', 'indexed_at', 'npi', 'owner_org',
    'resource_id', 'resource_type', 'status', 'type_code', 'type_display', 'type_system',
  ],
  cols.rows.map((r) => r.column_name),
);

// -------------------------------------------------------------------------
console.log(`\n  ${ok} réussite(s), ${ko} échec(s)`);
await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');
await hosp.end();
await nat.end();
process.exit(ko === 0 ? 0 : 1);
