/**
 * Vérification du partage inter-établissement.
 *
 * On ne vérifie pas que la route « répond » : on vérifie qu'elle REFUSE ce
 * qu'elle doit refuser, qu'elle ne renseigne pas un curieux, et que ce qui
 * sort laisse un nom.
 *
 * Prérequis : les deux serveurs démarrés, le nœud lancé avec
 * DMPN_NATIONAL_URL + DMPN_NODE_TOKEN (publication des pointeurs).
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

console.log(`Vérification du partage inter-établissement — ${HOSP}\n`);

await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');

/*
 * L'annuaire pointe vers l'adresse de production de Cocody, qui n'existe pas
 * sur cette machine. Pour éprouver la boucle complète, on la fait pointer sur
 * le nœud local — et on la REMET en fin de course.
 *
 * La remise est faite AUSSI au démarrage : si une exécution précédente s'est
 * interrompue, la donnée de référence se répare d'elle-même au lieu de rester
 * cassée en silence (le seed est en ON CONFLICT DO NOTHING, il ne corrigerait
 * rien). C'est §5.6 : une donnée de paramétrage ne doit pas dépendre du bon
 * déroulement d'un script de test.
 */
const ADRESSE_REELLE = 'https://cocody.sante.gouv.ci/fhir';
const restaurerAnnuaire = () =>
  nat.query('UPDATE organization SET fhir_endpoint = $1 WHERE id = $2', [ADRESSE_REELLE, 'CHU-COCODY']);
await restaurerAnnuaire();

const guichet = jeton('--role admin-clerk --org CHU-COCODY');
const medecin = jeton('--role physician --org CHU-COCODY');
const pair = jeton('--role node-requester --org CHU-BOUAKE');

// =========================================================================
// Mise en situation : un patient soigné à Cocody, avec deux documents
// =========================================================================
const adm = await appel(HOSP, '/admission', guichet, 'POST', {
  traits: { familyName: 'Kouame', givenName: 'Adjoua', birthDate: '1988-11-02', gender: 'female', motherName: 'Akissi Yao' },
});
check('admission au guichet', 201, adm.status);

const res = await appel(NAT, '/identity/resolve', guichet, 'POST', {
  traits: { familyName: 'Kouame', givenName: 'Adjoua', birthDate: '1988-11-02', gender: 'female', motherName: 'Akissi Yao' },
  localNumber: adm.json.localNumber,
});
const npi = res.json.npi;
await appel(HOSP, `/admission/${adm.json.id}/npi`, guichet, 'POST', { npi });

await appel(HOSP, '/parcours/venues', medecin, 'POST', {
  patientResourceId: adm.json.patientResourceId, classe: 'AMB', motif: 'Consultation',
});

const ordinaire = await appel(HOSP, '/fhir/DiagnosticReport', medecin, 'POST', {
  resourceType: 'DiagnosticReport',
  status: 'final',
  subject: { reference: `Patient/${adm.json.patientResourceId}` },
  effectiveDateTime: new Date().toISOString(),
  code: { coding: [{ system: 'http://loinc.org', code: '58410-2', display: 'Hemogramme' }] },
  conclusion: 'Hemoglobine 11,2 g/dL',
});
check('document ordinaire créé', 201, ordinaire.status);

const cloisonne = await appel(HOSP, '/fhir/DiagnosticReport', medecin, 'POST', {
  resourceType: 'DiagnosticReport',
  status: 'final',
  subject: { reference: `Patient/${adm.json.patientResourceId}` },
  effectiveDateTime: new Date().toISOString(),
  meta: { security: [{ code: 'very-restricted' }] },
  code: { coding: [{ system: 'http://loinc.org', code: '51855-5', display: 'Evaluation psychiatrique' }] },
});
check('document à cloisonnement renforcé créé', 201, cloisonne.status);

const idOrdinaire = ordinaire.json.id;
const idCloisonne = cloisonne.json.id;

// Un SECOND patient, pour éprouver l'appariement croisé.
const autre = await appel(HOSP, '/admission', guichet, 'POST', {
  traits: { familyName: 'Konan', givenName: 'Yves', birthDate: '1975-03-19', gender: 'male', motherName: 'Affoue Kone' },
});
const resAutre = await appel(NAT, '/identity/resolve', guichet, 'POST', {
  traits: { familyName: 'Konan', givenName: 'Yves', birthDate: '1975-03-19', gender: 'male', motherName: 'Affoue Kone' },
  localNumber: autre.json.localNumber,
});
await appel(HOSP, `/admission/${autre.json.id}/npi`, guichet, 'POST', { npi: resAutre.json.npi });
const npiAutre = resAutre.json.npi;

// =========================================================================
// 1. QUI PEUT FRAPPER À CETTE PORTE
// =========================================================================
const demande = (token, corps, type = 'DiagnosticReport', id = idOrdinaire) =>
  appel(HOSP, `/partage/documents/${type}/${id}`, token, 'POST', corps);

const sansJeton = await demande(null, { npi });
check('sans jeton, rien', 401, sansJeton.status);

const jetonPersonnel = await demande(medecin, {
  npi, practitionerId: 'dr.kone', roles: ['physician'], motif: 'Suivi du patient',
});
check("un jeton PERSONNEL n'ouvre pas la voie inter-établissement", 403, jetonPersonnel.status);
checkVrai(
  'et le message oriente vers /fhir',
  /\/fhir/.test(jetonPersonnel.json?.message ?? ''),
);

const publieur = await demande(jeton('--role node-publisher --org CHU-BOUAKE'), { npi });
check("le jeton du PUBLIEUR ne ramène pas de contenu", 403, publieur.status);

// =========================================================================
// 2. L'AFFIRMATION EST OBLIGATOIRE, ET ELLE EST NOMINATIVE
// =========================================================================
const anonyme = await demande(pair, { npi, motif: 'Consultation' });
check('un nœud qui ne dit pas QUI demande est refusé', 403, anonyme.status);

const roleInconnu = await demande(pair, {
  npi, practitionerId: 'dr.kone', roles: ['administrateur-systeme'], motif: 'Maintenance',
});
check("un rôle inconnu de la politique ne passe pas", 403, roleInconnu.status);

const roleNonClinique = await demande(pair, {
  npi, practitionerId: 'agent.accueil', roles: ['admin-clerk'], motif: 'Verification dossier',
});
check("un rôle purement administratif ne ramène pas de clinique", 403, roleNonClinique.status);

const refusTraces = await hosp.query(
  "SELECT count(*)::int AS n FROM external_disclosure WHERE outcome = 'denied'",
);
checkVrai('les REFUS aussi sont consignés au registre des sorties', refusTraces.rows[0].n >= 3);

// =========================================================================
// 3. LA ROUTE NE RENSEIGNE PAS UN CURIEUX
// =========================================================================
const assertion = (extra = {}) => ({
  npi, practitionerId: 'dr.kone', roles: ['physician'],
  motif: 'Consultation de suivi, recherche d antecedents', ...extra,
});

const npiInconnu = await demande(pair, { ...assertion(), npi: 'CI-00000000-0000-4000-8000-000000000000' });
check('un NPI inconnu ici : 404', 404, npiInconnu.status);

const idInexistant = await demande(pair, assertion(), 'DiagnosticReport',
  '99999999-9999-4999-8999-999999999999');
check('un document inexistant : 404', 404, idInexistant.status);

/*
 * LE POINT CENTRAL DE CETTE SECTION.
 *
 * Un NPI qu'on est légitime à demander, apparié à l'identifiant d'un document
 * appartenant à QUELQU'UN D'AUTRE. Sans le contrôle d'appartenance, cette
 * requête ramènerait le dossier d'un tiers — et le journal montrerait un
 * accès régulier au dossier du premier patient.
 */
const apparieAutrui = await demande(pair, { ...assertion(), npi: npiAutre });
check("le document d'un AUTRE patient, réclamé sous un NPI légitime : 404", 404, apparieAutrui.status);

// Les trois refus doivent être INDISTINGUABLES.
check(
  'les trois situations renvoient exactement le même corps',
  [npiInconnu.json?.message, npiInconnu.json?.message, npiInconnu.json?.message],
  [npiInconnu.json?.message, idInexistant.json?.message, apparieAutrui.json?.message],
);
checkVrai(
  'et le corps dit POURQUOI il ne distingue pas',
  /cartographier/.test(npiInconnu.json?.message ?? ''),
);

const fuiteAutrui = await hosp.query(
  'SELECT count(*)::int AS n FROM external_disclosure WHERE resource_id = $1 AND outcome = $2',
  [idOrdinaire, 'disclosed'],
);
check("aucune communication n'a eu lieu pour l'instant", 0, fuiteAutrui.rows[0].n);

// =========================================================================
// 4. LA DEMANDE LÉGITIME PASSE, ET LAISSE UN NOM
// =========================================================================
const obtenu = await demande(pair, assertion());
check('la demande légitime est servie', 200, obtenu.status);
check('le document rendu est bien le bon', '58410-2', obtenu.json?.resource?.code?.coding?.[0]?.code);
checkVrai('le contenu clinique est là', /11,2/.test(obtenu.json?.resource?.conclusion ?? ''));
checkVrai(
  "le destinataire est prévenu que ce n'est pas son dossier",
  /pas vers|n.est pas vers/i.test(obtenu.json?.usage ?? '') || /détenteur reste responsable/.test(obtenu.json?.usage ?? ''),
);

const trace = await hosp.query(
  `SELECT requester_org, requester_actor, patient_npi, outcome, care_asserted, stated_purpose
   FROM external_disclosure WHERE resource_id = $1 AND outcome = 'disclosed' ORDER BY seq DESC LIMIT 1`,
  [idOrdinaire],
);
const t = trace.rows[0];
check("l'établissement destinataire est nommé", 'CHU-BOUAKE', t?.requester_org);
check('le praticien pour qui il agit est nommé', 'dr.kone', t?.requester_actor);
check('le patient concerné est identifié', npi, t?.patient_npi);
check('la relation de soin est marquée AFFIRMÉE, non vérifiée', true, t?.care_asserted);
checkVrai('le motif invoqué est conservé', (t?.stated_purpose ?? '').length > 0);

/*
 * L'audit doit porter la MÊME information, et dire qu'elle n'est pas
 * vérifiable. C'est cette ligne qu'un contrôle a posteriori confronte au
 * journal de l'établissement demandeur : si Bouaké n'a aucune venue ouverte
 * pour ce patient au même moment, l'écart se voit.
 */
const auditExport = await hosp.query(
  `SELECT details, action, actor_org FROM audit_event
   WHERE resource_id = $1 AND action = 'export' ORDER BY seq DESC LIMIT 1`,
  [idOrdinaire],
);
check("l'audit enregistre une SORTIE, pas une lecture ordinaire", 'export', auditExport.rows[0]?.action);
check(
  "l'audit nomme l'établissement qui a AFFIRMÉ la prise en charge",
  'CHU-BOUAKE',
  auditExport.rows[0]?.details?.priseEnChargeAffirmeePar,
);
check("et dit explicitement qu'elle n'est pas vérifiable", false, auditExport.rows[0]?.details?.verifiable);

// =========================================================================
// 5. LE CLOISONNEMENT S'APPLIQUE AUX CONFRÈRES COMME AUX SIENS
// =========================================================================
const cloisonneRefuse = await demande(pair, assertion(), 'DiagnosticReport', idCloisonne);
check('un document à cloisonnement renforcé est refusé au confrère', 403, cloisonneRefuse.status);

const infirmiere = await demande(pair, {
  ...assertion(), practitionerId: 'inf.bamba', roles: ['nurse'],
  brisDeGlace: 'Patient inconscient aux urgences, antecedents indispensables',
}, 'DiagnosticReport', idCloisonne);
check('un bris de glace motivé ouvre la voie à un rôle qui ne lèverait pas seul le cloisonnement',
  200, infirmiere.status);
// Le bris de glace est évalué APRÈS le cloisonnement et le surmonte : c'est
// voulu. Sa contrepartie n'est pas un refus de plus, c'est la justification
// substantielle, la trace nominative des deux côtés, et la revue.

const brisCourt = await demande(pair, { ...assertion(), brisDeGlace: 'urgence' },
  'DiagnosticReport', idCloisonne);
check('un bris de glace sans justification substantielle est refusé', 403, brisCourt.status);

const brisValide = await demande(pair, {
  ...assertion(),
  brisDeGlace: 'Patient inconscient aux urgences, antecedents psychiatriques necessaires au traitement',
}, 'DiagnosticReport', idCloisonne);
check('un bris de glace justifié ouvre le document cloisonné', 200, brisValide.status);
checkVrai('et le demandeur est prévenu que ce sera revu', brisValide.json?.brisDeGlace === true);

const briTrace = await hosp.query(
  `SELECT count(*)::int AS n FROM audit_event
   WHERE resource_id = $1 AND break_glass_reason IS NOT NULL`,
  [idCloisonne],
);
checkVrai('le bris de glace est consigné chez le DÉTENTEUR', briTrace.rows[0].n >= 1);

// =========================================================================
// 6. LE REGISTRE DES SORTIES NE SE RÉÉCRIT PAS
// =========================================================================
const avant = await hosp.query('SELECT count(*)::int AS n FROM external_disclosure');
await hosp.query('DELETE FROM external_disclosure');
await hosp.query("UPDATE external_disclosure SET outcome = 'denied'");
const apres = await hosp.query(
  "SELECT count(*)::int AS n, count(*) FILTER (WHERE outcome = 'disclosed')::int AS d FROM external_disclosure",
);
check('DELETE sur le registre des sorties ne fait rien', avant.rows[0].n, apres.rows[0].n);
checkVrai('UPDATE non plus', apres.rows[0].d >= 1);

// =========================================================================
// 7. LE CÔTÉ QUI DEMANDE : il n'affirme que ce qu'il a vérifié
// =========================================================================
/*
 * Le publieur est une boucle de fond : attendre qu'il ait vidé sa file, plutôt
 * que d'espérer qu'il l'ait fait. Une première version de ce script tenait
 * pour acquis que la publication avait eu lieu — elle passait au vert quand
 * les assertions précédentes avaient été assez lentes, et rouge sinon. Un test
 * dont le résultat dépend du minutage ne prouve rien et finit désactivé.
 */
let dossier = null;
for (let i = 0; i < 30; i++) {
  dossier = await appel(HOSP, `/partage/dossier/${npi}`, guichet);
  if ((dossier.json?.total ?? 0) >= 1) break;
  await new Promise((r) => setTimeout(r, 1000));
}
check('le praticien voit où sont les dossiers', 200, dossier.status);
checkVrai('le registre a publié au moins un pointeur', (dossier.json?.total ?? 0) >= 1);

const unPointeur = (dossier.json?.documents ?? [])[0];
checkVrai("l'adresse du détenteur vient de l'annuaire national", Boolean(unPointeur?.fhirEndpoint));

const sansMotif = await appel(HOSP, '/partage/recuperer', medecin, 'POST', {
  npi, pointeur: unPointeur, motif: 'ok',
});
check('récupérer sans motif substantiel est refusé', 400, sansMotif.status);

const inconnuIci = await appel(HOSP, '/partage/recuperer', medecin, 'POST', {
  npi: 'CI-00000000-0000-4000-8000-000000000000',
  pointeur: unPointeur,
  motif: 'Recherche antecedents pour consultation',
});
check("on ne va pas chercher le dossier de quelqu'un qu'on ne soigne pas", 403, inconnuIci.status);
checkVrai(
  "et le refus dit qu'il vient de CET établissement",
  /cet établissement|admission/i.test(inconnuIci.json?.message ?? ''),
);

/*
 * LA FALSIFICATION DE REQUÊTE SORTANTE.
 *
 * On présente un pointeur dont l'adresse a été remplacée. Si le nœud la
 * suivait, il enverrait l'identité du praticien, le NPI et le motif clinique
 * à un serveur choisi par l'appelant.
 */
const pointeurTruque = { ...unPointeur, fhirEndpoint: 'http://exfiltration.invalid/fhir' };
const truque = await appel(HOSP, '/partage/recuperer', medecin, 'POST', {
  npi, pointeur: pointeurTruque, motif: 'Recherche antecedents pour consultation',
});
checkVrai(
  "une adresse fournie par l'appelant n'est jamais suivie",
  truque.status !== 200 && !/exfiltration/.test(JSON.stringify(truque.json ?? {})),
);

const inventé = await appel(HOSP, '/partage/recuperer', medecin, 'POST', {
  npi,
  pointeur: { ...unPointeur, resourceId: '88888888-8888-4888-8888-888888888888' },
  motif: 'Recherche antecedents pour consultation',
});
check('un document que le registre national ne désigne pas est refusé', 403, inventé.status);

// =========================================================================
// 8. LA BOUCLE COMPLÈTE — seulement si le nœud est habilité à demander
// =========================================================================
if (!process.env.DMPN_REQUESTER_TOKEN_PRESENT) {
  console.log(
    '\n  (boucle complète non exécutée : relancer le nœud avec DMPN_REQUESTER_TOKEN\n' +
      "   et DMPN_REQUESTER_TOKEN_PRESENT=1 pour l'éprouver de bout en bout)",
  );
} else {
  await nat.query('UPDATE organization SET fhir_endpoint = $1 WHERE id = $2', [`${HOSP}/fhir`, 'CHU-COCODY']);
  try {
    const frais = await appel(HOSP, `/partage/dossier/${npi}`, guichet);
    const p = (frais.json?.documents ?? []).find((d) => d.resourceId === idOrdinaire);
    const boucle = await appel(HOSP, '/partage/recuperer', medecin, 'POST', {
      npi, pointeur: p, motif: 'Recherche antecedents pour consultation',
    });
    check('la boucle complète ramène le document', 200, boucle.status);
    check('depuis le bon détenteur', 'CHU-COCODY', boucle.json?.detenteur);
    checkVrai('avec son contenu', /11,2/.test(boucle.json?.resource?.conclusion ?? ''));
  } finally {
    await restaurerAnnuaire();
  }
}

// -------------------------------------------------------------------------
await restaurerAnnuaire();
console.log(`\n  ${ok} réussite(s), ${ko} échec(s)`);
await hosp.query('SELECT dmpn_reset_transient()');
await nat.query('SELECT dmpn_reset_transient_national()');
await hosp.end();
await nat.end();
process.exit(ko === 0 ? 0 : 1);
