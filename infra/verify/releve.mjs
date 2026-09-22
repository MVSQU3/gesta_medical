/**
 * Vérification du relevé d'accès.
 *
 * Ce qu'on éprouve ici n'est pas « la route répond », mais :
 *   - qu'aucun rôle de soin ne peut savoir qui soigne qui ;
 *   - que produire un relevé LAISSE UNE TRACE ;
 *   - que les REFUS y figurent, pas seulement les accès réussis ;
 *   - que la rupture de la chaîne d'audit est DITE, et n'escamote pas le relevé.
 *
 * Prérequis : le serveur hospitalier démarré.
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

console.log(`Vérification du relevé d'accès — ${HOSP}\n`);

await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');

const guichet = jeton('--role admin-clerk --org CHU-COCODY');
const medecin = jeton('--role physician --org CHU-COCODY');
const infirmiere = jeton('--role nurse --org CHU-COCODY --practitioner inf-bamba');
const delegue = jeton('--role privacy-officer --org CHU-COCODY');

// =========================================================================
// Mise en situation : un dossier, des accès réussis, un refusé, une sortie
// =========================================================================
const adm = await appel(HOSP, '/admission', guichet, 'POST', {
  traits: { familyName: 'N Guessan', givenName: 'Affoue', birthDate: '1992-07-14', gender: 'female', motherName: 'Adjo Kouassi' },
});
check('admission au guichet', 201, adm.status);

const res = await appel(NAT, '/identity/resolve', guichet, 'POST', {
  traits: { familyName: 'N Guessan', givenName: 'Affoue', birthDate: '1992-07-14', gender: 'female', motherName: 'Adjo Kouassi' },
  localNumber: adm.json.localNumber,
});
const npi = res.json.npi;
await appel(HOSP, `/admission/${adm.json.id}/npi`, guichet, 'POST', { npi });

await appel(HOSP, '/parcours/venues', medecin, 'POST', {
  patientResourceId: adm.json.patientResourceId, classe: 'AMB', motif: 'Consultation',
});

const doc = await appel(HOSP, '/fhir/Observation', medecin, 'POST', {
  resourceType: 'Observation',
  status: 'final',
  subject: { reference: `Patient/${adm.json.patientResourceId}` },
  effectiveDateTime: new Date().toISOString(),
  code: { coding: [{ system: 'http://loinc.org', code: '8480-6', display: 'Pression systolique' }] },
  valueQuantity: { value: 128, unit: 'mmHg' },
});
check('une observation est créée', 201, doc.status);

/*
 * Un refus, qui doit apparaître au relevé.
 *
 * Piège des jetons de développement : ils portent TOUS le même
 * `practitioner_id` par défaut (`pr-kouame`). Une première version de ce test
 * prenait un jeton d'infirmière et croyait éprouver « soignant sans prise en
 * charge » — c'était le médecin qui venait d'ouvrir la venue, sous un autre
 * rôle. L'accès passait, évidemment.
 *
 * On nomme donc explicitement un praticien qui n'a jamais vu ce patient.
 */
const refuse = await appel(HOSP, `/fhir/Observation/${doc.json.id}`, infirmiere);
check("un soignant sans prise en charge est refusé", 403, refuse.status);

// Une sortie vers un confrère, pour que le relevé ait les deux volets.
const pair = jeton('--role node-requester --org CHU-BOUAKE');
const sortie = await appel(HOSP, `/partage/documents/Observation/${doc.json.id}`, pair, 'POST', {
  npi, practitionerId: 'dr.kone', roles: ['physician'],
  motif: 'Consultation de suivi a Bouake, recherche antecedents',
});
check('un confrère obtient le document', 200, sortie.status);

// =========================================================================
// 1. QUI PEUT PRODUIRE UN RELEVÉ — et c'est presque personne
// =========================================================================
check('sans jeton, rien', 401, (await appel(HOSP, `/releve/${npi}`, null)).status);

const parLeMedecin = await appel(HOSP, `/releve/${npi}`, medecin);
check("le MÉDECIN qui soigne ne produit pas de relevé", 403, parLeMedecin.status);
checkVrai(
  'et le refus dit pourquoi : un relevé révèle qui soigne',
  /qui soigne/.test(parLeMedecin.json?.message ?? ''),
);

check("l'accueil non plus", 403, (await appel(HOSP, `/releve/${npi}`, guichet)).status);
check(
  "l'agent d'identitovigilance non plus",
  403,
  (await appel(HOSP, `/releve/${npi}`, jeton('--role identity-officer --org CHU-COCODY'))).status,
);

const npiMalforme = await appel(HOSP, '/releve/pas-un-npi', delegue);
check('un NPI malformé est refusé avant toute lecture', 400, npiMalforme.status);

const auditAvant = await hosp.query(
  "SELECT count(*)::int AS n FROM audit_event WHERE details->>'acte' = 'releve-acces'",
);
check("et n'écrit aucune trace sous une valeur qui n'identifie personne", 0, auditAvant.rows[0].n);

// =========================================================================
// 2. PRODUIRE UN RELEVÉ EST UN ACCÈS, ET IL LAISSE UNE TRACE
// =========================================================================
const releve = await appel(HOSP, `/releve/${npi}`, delegue);
check('le délégué à la protection des données produit le relevé', 200, releve.status);

const trace = await hosp.query(
  `SELECT actor, patient_npi, action FROM audit_event
   WHERE details->>'acte' = 'releve-acces' ORDER BY seq DESC LIMIT 1`,
);
checkVrai('la production du relevé est elle-même auditée', Boolean(trace.rows[0]));
check('sous le NPI concerné', npi, trace.rows[0]?.patient_npi);
checkVrai('et nominativement', (trace.rows[0]?.actor ?? '').length > 0);

// =========================================================================
// 3. CE QUE LE RELEVÉ MONTRE
// =========================================================================
const c = releve.json?.consultations ?? [];
const s = releve.json?.sorties ?? [];

checkVrai('le relevé porte des consultations', c.length >= 2);
checkVrai(
  'le vocabulaire est en clair, pas en jargon technique',
  c.some((l) => l.action === 'consultation' || l.action === 'ajout au dossier'),
);

checkVrai(
  "LES REFUS Y FIGURENT — c'est la preuve que le contrôle a joué",
  c.some((l) => l.issue === 'refusé'),
);

checkVrai(
  'la communication au confrère apparaît côté consultations',
  c.some((l) => l.action === 'communication à un autre établissement'),
);
checkVrai(
  "et l'établissement qui a affirmé la prise en charge est nommé au patient",
  c.some((l) => /CHU-BOUAKE/.test(l.particularite ?? '')),
);

check('le volet SORTIES a une ligne', 1, s.length);
check('le destinataire est nommé', 'CHU-BOUAKE', s[0]?.destinataire);
check('le praticien qui a demandé aussi', 'dr.kone', s[0]?.demandeurAffirme);
check('le document est dit communiqué', 'communiqué', s[0]?.issue);
checkVrai('le motif invoqué est rendu au patient', (s[0]?.motifInvoque ?? '').length > 0);
check(
  "et le patient apprend que la prise en charge n'a PAS pu être vérifiée",
  false,
  s[0]?.priseEnChargeVerifiee,
);

checkVrai(
  'le relevé dit son propre périmètre : cet établissement seulement',
  /fédérée|cet établissement/i.test(releve.json?.avertissement ?? ''),
);

// Aucune mécanique interne ne doit fuir dans un document destiné au patient.
const brut = JSON.stringify(releve.json);
check("aucun hachage d'audit n'est exposé", false, /"hash"|prevHash|prev_hash/.test(brut));
check('aucun numéro de séquence interne non plus', false, /"seq"/.test(brut));

// Et surtout : aucun AUTRE patient.
const autre = await appel(HOSP, '/admission', guichet, 'POST', {
  traits: { familyName: 'Yao', givenName: 'Koffi', birthDate: '1966-02-01', gender: 'male', motherName: 'Ama Kouadio' },
});
const resAutre = await appel(NAT, '/identity/resolve', guichet, 'POST', {
  traits: { familyName: 'Yao', givenName: 'Koffi', birthDate: '1966-02-01', gender: 'male', motherName: 'Ama Kouadio' },
  localNumber: autre.json.localNumber,
});
await appel(HOSP, `/admission/${autre.json.id}/npi`, guichet, 'POST', { npi: resAutre.json.npi });
await appel(HOSP, '/parcours/venues', medecin, 'POST', {
  patientResourceId: autre.json.patientResourceId, classe: 'AMB', motif: 'Consultation',
});

const releve2 = await appel(HOSP, `/releve/${npi}`, delegue);
check(
  "le relevé d'une personne ne contient AUCUNE ligne d'une autre",
  false,
  JSON.stringify(releve2.json).includes(resAutre.json.npi),
);

const releveAutre = await appel(HOSP, `/releve/${resAutre.json.npi}`, delegue);
checkVrai(
  "et chacun a bien le sien",
  (releveAutre.json?.consultations ?? []).length >= 1 &&
    !JSON.stringify(releveAutre.json).includes(npi),
);

// =========================================================================
// 4. L'INTÉGRITÉ EST DITE, PAS SUPPOSÉE
// =========================================================================
check('la chaîne est annoncée intacte', 'intacte', releve.json?.integrite?.etat);
checkVrai('avec le nombre d’entrées rejouées', (releve.json?.integrite?.entrees ?? 0) > 0);

/*
 * LE TEST QUI DONNE SA VALEUR AU DISPOSITIF.
 *
 * On casse la chaîne pour de bon. Les RULE interdisent UPDATE et DELETE —
 * c'est précisément la protection qu'on veut éprouver — donc on passe par
 * ALTER TABLE ... DISABLE RULE, ce qu'un administrateur de la base peut
 * faire et qu'aucune contrainte SQL ne peut empêcher.
 *
 * Si le relevé ne s'en apercevait pas, toute la chaîne de hachage serait un
 * ornement : elle ne protège que si quelqu'un la rejoue et le dit.
 */
const cible = await hosp.query(
  'SELECT seq FROM audit_event WHERE patient_npi = $1 ORDER BY seq LIMIT 1',
  [npi],
);
await hosp.query('ALTER TABLE audit_event DISABLE RULE audit_event_no_update');
await hosp.query("UPDATE audit_event SET actor = 'quelqu un d autre' WHERE seq = $1", [cible.rows[0].seq]);
await hosp.query('ALTER TABLE audit_event ENABLE RULE audit_event_no_update');

const apresFalsification = await appel(HOSP, `/releve/${npi}`, delegue);
check('une réécriture du journal est DÉTECTÉE', 'rompue', apresFalsification.json?.integrite?.etat);
check('et signalée par un 207, pas par un 200 silencieux', 207, apresFalsification.status);
checkVrai(
  "le relevé est quand même rendu — priver le patient serait pire",
  (apresFalsification.json?.consultations ?? []).length > 0,
);
checkVrai(
  "et l'alerte dit que c'est un incident de sécurité",
  /incident de sécurité/.test(apresFalsification.json?.alerte ?? ''),
);
check(
  'la rupture désigne la ligne falsifiée',
  Number(cible.rows[0].seq),
  apresFalsification.json?.integrite?.aPartirDe,
);

// -------------------------------------------------------------------------
console.log(`\n  ${ok} réussite(s), ${ko} échec(s)`);
await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');
await hosp.end();
await nat.end();
process.exit(ko === 0 ? 0 : 1);
