/**
 * Génère une paire de clés de développement pour signer des jetons localement.
 *
 * Permet de tourner sans Keycloak SANS relâcher la vérification : la
 * signature, l'émetteur, le destinataire et l'expiration restent tous
 * contrôlés. Il n'existe aucun mode qui désactive le contrôle d'accès — un
 * tel mode finit invariablement par être activé en production.
 *
 * La clé privée produite ici ne doit JAMAIS servir ailleurs qu'en local :
 * le fichier est ignoré par git.
 */
import * as jose from 'jose';
import fs from 'node:fs';

const { publicKey, privateKey } = await jose.generateKeyPair('RS256', { extractable: true });

const out = {
  issuer: 'https://auth.sante.gouv.ci/realms/dmpn',
  audience: 'dmpn-hospital-node',
  publicKeyPem: await jose.exportSPKI(publicKey),
  privateKeyJwk: await jose.exportJWK(privateKey),
};

fs.writeFileSync('.dev-keys.json', JSON.stringify(out, null, 2));

/*
 * Les fichiers d'environnement sont RÉÉCRITS ici, à chaque génération.
 *
 * Ils étaient tenus à la main auparavant : régénérer les clés laissait
 * derrière une clé publique périmée, et le serveur rejetait alors tous les
 * jetons par un 401 sans rapport apparent avec la cause. Une valeur dérivée
 * d'une autre ne doit jamais être recopiée à la main.
 *
 * Deux formats parce que les deux terminaux existent sur la machine : Git
 * Bash n'exécute pas un .ps1, PowerShell ne connaît pas `source`.
 */
const bash = [
  `export DMPN_ISSUER="${out.issuer}"`,
  `export DMPN_AUDIENCE="${out.audience}"`,
  `export DMPN_DEV_PUBLIC_KEY="${out.publicKeyPem.trim()}"`,
  'export PGPASSWORD=dmpn_dev_only',
  '',
].join('\n');
fs.writeFileSync('.dev-env.sh', bash);

// La clé PEM est multiligne : le here-string est le seul littéral PowerShell
// qui la porte sans échappement. Son '@ final doit être en colonne 0, d'où
// l'absence d'indentation ci-dessous.
const ps = `$env:DMPN_ISSUER = "${out.issuer}"
$env:DMPN_AUDIENCE = "${out.audience}"
$env:DMPN_DEV_PUBLIC_KEY = @'
${out.publicKeyPem.trim()}
'@
$env:PGPASSWORD = "dmpn_dev_only"
`;
fs.writeFileSync('.dev-env.ps1', ps);

console.log('Clés écrites dans .dev-keys.json');
console.log('Environnement écrit dans .dev-env.sh et .dev-env.ps1');
console.log('');
console.log('Charger l\'environnement, puis lancer le serveur :');
console.log('  Git Bash    : source .dev-env.sh && npm run hospital');
console.log('  PowerShell  : . ./.dev-env.ps1 ; npm run hospital');
console.log('');
console.log('Les jetons déjà émis deviennent invalides : la clé a changé.');
