/**
 * Vérification comportementale de l'index national.
 *
 * On ne vérifie pas que les tables existent : on vérifie que le service
 * REFUSE ce qu'il doit refuser, RAPPROCHE ce qu'il doit rapprocher, et
 * surtout qu'il NE FUSIONNE PAS de lui-même dans le doute.
 *
 * Prérequis : `npm run national` dans un autre terminal.
 */
import { Client } from 'pg';
import { execSync } from 'node:child_process';

const BASE = process.env.BASE_NATIONAL ?? 'http://localhost:3100';

let ok = 0;
let ko = 0;

function check(nom, attendu, obtenu) {
  const bon = JSON.stringify(attendu) === JSON.stringify(obtenu);
  if (bon) { ok++; console.log(`  OK    ${nom}`); }
  else { ko++; console.log(`  ECHEC ${nom} — attendu ${JSON.stringify(attendu)}, obtenu ${JSON.stringify(obtenu)}`); }
}

function checkVrai(nom, condition) { check(nom, true, Boolean(condition)); }

function jeton(args = '') {
  return execSync(`npm run -s dev:token -- ${args}`, { encoding: 'utf8' })
    .trim()
    .split(String.fromCharCode(10))
    .pop()
    .trim();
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
  database: 'dmpn_national',
  user: 'dmpn',
  password: process.env.PGPASSWORD,
});
await db.connect();

console.log(`Vérification de l'index national — ${BASE}\n`);

// Table rase, en préservant l'annuaire des établissements : c'est une table
// de référence, et la vider retirerait à tous les nœuds leur habilitation.
await db.query(
  'TRUNCATE identity_not_duplicate, patient_identifier, identity_traits, identity_review, identity_link, patient_identity, national_audit CASCADE',
);

const cocody = jeton('--role admin-clerk --org CHU-COCODY');
const bouake = jeton('--role admin-clerk --org CHU-BOUAKE');

// -------------------------------------------------------------------------
// Habilitation : l'enrôlement dans l'annuaire EST le droit d'accès
// -------------------------------------------------------------------------
const sansJeton = await call('/identity/resolve', {
  method: 'POST',
  body: { traits: { familyName: 'Kone' } },
});
check('sans jeton, aucun accès au registre', 401, sansJeton.status);

const clinique = await call('/identity/resolve', {
  token: jeton('--role physician --org CHU-COCODY'),
  method: 'POST',
  body: { traits: { familyName: 'Kone' } },
});
check('un rôle purement clinique ne lit pas le registre', 403, clinique.status);

const inconnu = await call('/identity/resolve', {
  token: jeton('--role admin-clerk --org CLINIQUE-FANTOME'),
  method: 'POST',
  body: { traits: { familyName: 'Kone' } },
});
check('un établissement non enrôlé est refusé', 403, inconnu.status);
checkVrai(
  'et le refus dit POURQUOI, au lieu d’une erreur de contrainte',
  /enrôlé/i.test(inconnu.json?.message ?? ''),
);

const radie = await call('/identity/resolve', {
  token: jeton('--role admin-clerk --org CSU-RADIE'),
  method: 'POST',
  body: { traits: { familyName: 'Kone' } },
});
check('un établissement radié est refusé', 403, radie.status);
checkVrai(
  'et « radié » est distingué de « inconnu »',
  /radié/i.test(radie.json?.message ?? ''),
);

// -------------------------------------------------------------------------
// Attribution
// -------------------------------------------------------------------------
const awa = {
  familyName: 'NGuessan',
  givenName: 'Awa',
  birthDate: '1988-04-12',
  gender: 'female',
  motherName: 'Kouame Adjoua',
};

const creation = await call('/identity/resolve', {
  token: cocody,
  method: 'POST',
  body: { traits: awa, localNumber: 'DOSSIER-1' },
});
check('une première admission crée une identité', 201, creation.status);
const npi = creation.json?.npi;
checkVrai('le NPI porte le préfixe pays et est opaque', /^CI-[0-9a-f-]{36}$/.test(npi ?? ''));
// L'opacité se vérifie sur ce qui pourrait RÉELLEMENT fuiter : aucun des
// traits fournis ne doit se retrouver dans l'identifiant.
//
// Une version antérieure de ce test cherchait la lettre « f » pour prouver
// que le sexe n'était pas encodé. Un uuid est en hexadécimal : il contient
// « f » une fois sur deux. Le test échouait au hasard et ne prouvait rien —
// un test qui ne peut pas expliquer son échec ne vaut pas mieux qu'absent.
checkVrai(
  "le NPI n'encode aucun trait du patient",
  !String(npi).includes('1988') &&
    !String(npi).toLowerCase().includes('nguessan') &&
    !String(npi).toLowerCase().includes('awa'),
);
checkVrai(
  'et sa partie variable est bien un uuid v4',
  /^CI-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(npi ?? ''),
);

const sansNom = await call('/identity/resolve', {
  token: cocody,
  method: 'POST',
  body: { traits: { givenName: 'Awa' } },
});
check('le nom de famille reste obligatoire', 400, sansNom.status);

// -------------------------------------------------------------------------
// Idempotence — un nœud hors ligne REJOUE, c'est la norme
// -------------------------------------------------------------------------
const rejeu = await call('/identity/resolve', {
  token: cocody,
  method: 'POST',
  body: { traits: awa, localNumber: 'DOSSIER-1' },
});
check('rejouer la même admission ne crée rien', 200, rejeu.status);
check('et rend exactement le même NPI', npi, rejeu.json?.npi);

const combien = await db.query('SELECT count(*)::int AS n FROM patient_identity');
check('une seule identité en base après le rejeu', 1, combien.rows[0].n);

// -------------------------------------------------------------------------
// Rapprochement — LE test qui aurait attrapé le bug de casse
// -------------------------------------------------------------------------
// La colonne générée `family_norm` est en MAJUSCULES. Une version antérieure
// pré-filtrait contre `lower(...)` : le filtre ne remontait jamais aucun
// candidat, et le service créait un NPI à chaque appel en répondant 201.
// Silencieux, et du côté qui fabrique des doublons nationaux.
const ailleurs = await call('/identity/resolve', {
  token: bouake,
  method: 'POST',
  body: {
    traits: { ...awa, familyName: "N'Guessan", motherName: 'Kouamé Adjoua' },
    localNumber: 'BKE-77',
  },
});
check('la même personne dans un autre hôpital est RECONNUE', 200, ailleurs.status);
check("et ne reçoit pas un second NPI", npi, ailleurs.json?.npi);
checkVrai('le score du rapprochement est rendu', typeof ailleurs.json?.score === 'number');

const toujoursUne = await db.query('SELECT count(*)::int AS n FROM patient_identity');
check('toujours une seule identité nationale', 1, toujoursUne.rows[0].n);

const deuxDossiers = await db.query('SELECT count(*)::int AS n FROM patient_identifier');
check('mais deux dossiers locaux rattachés au même NPI', 2, deuxDossiers.rows[0].n);

// -------------------------------------------------------------------------
// Zone grise — le principe central : dans le doute, ON NE FUSIONNE PAS
// -------------------------------------------------------------------------
const doute = await call('/identity/resolve', {
  token: bouake,
  method: 'POST',
  body: {
    traits: { familyName: 'Nguessan', givenName: 'Awa', birthDate: '1988', gender: 'female' },
    localNumber: 'BKE-78',
  },
});
check('un homonyme partiel crée une identité distincte', 201, doute.status);
checkVrai('le NPI est DIFFÉRENT : aucune fusion automatique', doute.json?.npi !== npi);
checkVrai('une revue d’identitovigilance est ouverte', Boolean(doute.json?.reviewId));

const revue = await db.query(
  "SELECT status, priority, jsonb_array_length(suggestions) AS n FROM identity_review WHERE id = $1",
  [doute.json.reviewId],
);
check('la revue est en attente', 'pending', revue.rows[0]?.status);
checkVrai('elle conserve les candidats tels que présentés', revue.rows[0]?.n >= 1);
checkVrai('elle porte une priorité exploitable', revue.rows[0]?.priority >= 1 && revue.rows[0]?.priority <= 9);

const apresDoute = await db.query(
  "SELECT count(*)::int AS n FROM identity_link WHERE link_type = 'merged'",
);
check('AUCUNE fusion n’a été créée par la machine', 0, apresDoute.rows[0].n);

// -------------------------------------------------------------------------
// Lecture
// -------------------------------------------------------------------------
const lu = await call(`/identity/${npi}`, { token: cocody });
check("l'identité se relit par son NPI", 200, lu.status);
check('avec ses traits courants', 'NGuessan', lu.json?.traits?.familyName);
check("et son statut provisoire tant qu'aucune pièce n'a été vue", 'provisional', lu.json?.status);

const absent = await call('/identity/CI-00000000-0000-4000-8000-000000000000', { token: cocody });
check('un NPI inconnu répond 404', 404, absent.status);

// -------------------------------------------------------------------------
// Journal : aucune écriture non tracée
// -------------------------------------------------------------------------
const trace = await db.query('SELECT count(*)::int AS n FROM national_audit');
checkVrai('chaque opération a laissé une trace', trace.rows[0].n >= 5);

const orphelines = await db.query(`
  SELECT count(*)::int AS n FROM patient_identity p
  WHERE NOT EXISTS (SELECT 1 FROM national_audit a WHERE a.npi = p.npi)
`);
check('aucune identité créée sans trace', 0, orphelines.rows[0].n);

// Les RULE sont si strictes que PostgreSQL refuse jusqu'à la clause
// RETURNING sur ces ordres (erreur 0A000) : il n'y a littéralement rien à
// retourner, l'ordre n'atteint jamais la table. On compare donc l'état avant
// et après, ce qui prouve mieux : non seulement l'ordre ne fait rien, mais
// aucune donnée n'a bougé.
const avant = await db.query('SELECT count(*)::int AS n, count(*) FILTER (WHERE outcome = $1)::int AS d FROM national_audit', ['denied']);

await db.query("UPDATE national_audit SET outcome = 'denied'");
const apresUpdate = await db.query('SELECT count(*) FILTER (WHERE outcome = $1)::int AS d FROM national_audit', ['denied']);
check("le journal national résiste à UPDATE", avant.rows[0].d, apresUpdate.rows[0].d);

await db.query('DELETE FROM national_audit');
const apresDelete = await db.query('SELECT count(*)::int AS n FROM national_audit');
check('et à DELETE : aucune ligne perdue', avant.rows[0].n, apresDelete.rows[0].n);

// -------------------------------------------------------------------------
// Identitovigilance — résoudre la file
// -------------------------------------------------------------------------
const agent = jeton('--role identity-officer --org CHU-COCODY');

// L'agent d'accueil admet des patients ; il ne fusionne pas des identités
// nationales. Une fusion erronée place le dossier médical d'une personne dans
// celui d'une autre — ce n'est pas la même décision, ni le même métier.
const guichetInterdit = await call('/identitovigilance', { token: cocody });
check("l'agent d'accueil ne résout pas les revues", 403, guichetInterdit.status);

const file = await call('/identitovigilance', { token: agent });
check("l'agent d'identitovigilance voit la file", 200, file.status);
checkVrai('la revue ouverte plus haut y figure', (file.json?.total ?? 0) >= 1);
checkVrai(
  'la file montre des PERSONNES, pas seulement des NPI opaques',
  Boolean(file.json?.revues?.[0]?.traits?.familyName),
);

const revueId = doute.json.reviewId;
const survivant = npi;

// Même exigence que le bris de glace et le passage outre d'allergie.
const sansJusti = await call(`/identitovigilance/${revueId}/fusion`, {
  token: agent,
  method: 'POST',
  body: { survivant },
});
check('une fusion sans justification est refusée', 400, sansJusti.status);

const justiCourte = await call(`/identitovigilance/${revueId}/fusion`, {
  token: agent,
  method: 'POST',
  body: { survivant, justification: 'ok' },
});
check('une justification « ok » ne suffit pas', 400, justiCourte.status);

const sansSurvivant = await call(`/identitovigilance/${revueId}/fusion`, {
  token: agent,
  method: 'POST',
  body: { justification: 'Piece d identite presentee, meme personne.' },
});
check('le NPI survivant doit être désigné explicitement', 400, sansSurvivant.status);

const fusion = await call(`/identitovigilance/${revueId}/fusion`, {
  token: agent,
  method: 'POST',
  body: {
    survivant,
    justification: "Piece d identite presentee au guichet, confirmee par le nom de la mere.",
  },
});
check('la fusion justifiée aboutit', 200, fusion.status);

// ── Une fusion est un LIEN, jamais une suppression ────────────────────────
const absorbe = doute.json.npi;
const survitEncore = await db.query('SELECT count(*)::int AS n FROM patient_identity WHERE npi = $1', [absorbe]);
check("l'identité absorbée n'est PAS supprimée", 1, survitEncore.rows[0].n);

const resolu = await call(`/identity/${absorbe}`, { token: cocody });
check('elle résout désormais vers le survivant', survivant, resolu.json?.effectiveNpi);
checkVrai('et la réponse DIT qu\'il y a eu fusion', Boolean(resolu.json?.fusion));

// Rattacher un dossier à un NPI mort le rendrait invisible : la base l'interdit.
let refuseParLaBase = false;
try {
  await db.query('INSERT INTO patient_identifier (npi, system, value) VALUES ($1, $2, $3)', [
    absorbe, 'CHU-BOUAKE', 'TEST-NPI-MORT',
  ]);
} catch {
  refuseParLaBase = true;
}
checkVrai('rattacher un dossier à un NPI fusionné est refusé PAR LA BASE', refuseParLaBase);

// Une revue déjà tranchée ne se retranche pas : deux agents peuvent travailler
// la même file en même temps.
const reFusion = await call(`/identitovigilance/${revueId}/fusion`, {
  token: agent,
  method: 'POST',
  body: { survivant, justification: 'Tentative de double resolution volontaire.' },
});
check('une revue déjà résolue répond 409', 409, reFusion.status);

// ── Défusion : réversible, et tracée ──────────────────────────────────────
const sansMotif = await call(`/identitovigilance/defusion/${absorbe}`, {
  token: agent,
  method: 'POST',
  body: {},
});
check('une défusion sans motif est refusée', 400, sansMotif.status);

const defusion = await call(`/identitovigilance/defusion/${absorbe}`, {
  token: agent,
  method: 'POST',
  body: { motif: 'Erreur signalee par le service : deux patients distincts.' },
});
check('la défusion motivée aboutit', 200, defusion.status);

const apresDefusion = await db.query(
  `SELECT (SELECT status FROM patient_identity WHERE npi = $1) AS statut,
          (SELECT count(*)::int FROM identity_link WHERE source_npi = $1 AND active) AS actives,
          (SELECT count(*)::int FROM identity_link WHERE source_npi = $1) AS total`,
  [absorbe],
);
check("l'identité redevient autonome", 'provisional', apresDefusion.rows[0].statut);
check('aucune fusion active ne subsiste', 0, apresDefusion.rows[0].actives);
check(
  'mais la TRACE de la fusion est conservée',
  1,
  apresDefusion.rows[0].total,
);

const undo = await db.query(
  'SELECT undone_by, undo_reason FROM identity_link WHERE source_npi = $1',
  [absorbe],
);
checkVrai(
  'on ne défait pas une fusion anonymement',
  Boolean(undo.rows[0]?.undone_by) && Boolean(undo.rows[0]?.undo_reason),
);

// ── Rejet : la décision est MÉMORISÉE ─────────────────────────────────────
// Sans cette mémoire, la même paire reviendrait en revue, et l'agent finirait
// par valider sans lire. C'est la fatigue d'alerte, celle-là même qui gouverne
// le contrôle d'allergie.
const troisieme = await call('/identity/resolve', {
  token: bouake,
  method: 'POST',
  body: {
    traits: {
      familyName: 'Nguessan',
      givenName: 'Awa',
      birthDate: '1988',
      gender: 'male',
      birthPlace: 'Abidjan',
      phone: '+225 07 00 00 00',
    },
    localNumber: 'BKE-99',
  },
});
checkVrai('une nouvelle zone grise ouvre une revue', Boolean(troisieme.json?.reviewId));

// ── La console compare SEPT traits : la file doit les fournir tous ───────
// Une version antérieure n'en renvoyait que cinq. La console affichait alors
// « non comparable » pour le lieu de naissance, alors qu'il était renseigné
// des deux côtés et qu'il DIFFÉRAIT. Sur un écran qui décide de fusions,
// masquer un trait divergent pousse exactement à l'erreur qu'on veut éviter.
const fileComplete = await call('/identitovigilance', { token: agent });
const revueTest = (fileComplete.json?.revues ?? []).find(
  (r) => r.candidateNpi === troisieme.json.npi,
);
const COMPARES = [
  'familyName', 'givenName', 'birthDate', 'gender', 'birthPlace', 'motherName', 'phone',
];
const fournis = Object.keys(revueTest?.traits ?? {});
check(
  'la file fournit TOUS les traits que la console compare',
  [],
  COMPARES.filter((c) => !fournis.includes(c)),
);
check('dont le lieu de naissance, renseigné', 'Abidjan', revueTest?.traits?.birthPlace);

const rejet = await call(`/identitovigilance/${troisieme.json.reviewId}/rejet`, {
  token: agent,
  method: 'POST',
  body: { justification: 'Deux personnes distinctes : pieces d identite differentes.' },
});
check('le rejet aboutit', 200, rejet.status);

const memoire = await db.query(
  'SELECT count(*)::int AS n FROM identity_not_duplicate WHERE npi_a = $1 OR npi_b = $1',
  [troisieme.json.npi],
);
checkVrai('la paire est mémorisée comme DISTINCTE', memoire.rows[0].n >= 1);

const ordonnee = await db.query('SELECT count(*)::int AS n FROM identity_not_duplicate WHERE npi_a >= npi_b');
check('les paires sont stockées ordonnées, jamais en double sens', 0, ordonnee.rows[0].n);

const effacement = await db.query('DELETE FROM identity_not_duplicate');
check('une décision d’identitovigilance ne s’efface pas', 0, effacement.rowCount);

// -------------------------------------------------------------------------
console.log(`\n  ${ok} réussite(s), ${ko} échec(s)`);
await db.query(
  'TRUNCATE identity_not_duplicate, patient_identifier, identity_traits, identity_review, identity_link, patient_identity, national_audit CASCADE',
);
await db.end();
process.exit(ko === 0 ? 0 : 1);
