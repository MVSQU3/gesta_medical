/**
 * Génère un jeton d'accès de développement, à coller dans Postman.
 *
 * Postman ne sait pas signer un jeton RS256 (son environnement de script n'a
 * pas de RSA). On en génère donc un ici, et on le colle dans la variable
 * `token` de la collection.
 *
 *   node infra/dev/token.mjs                       # médecin, 8 h
 *   node infra/dev/token.mjs --role admin-clerk    # agent d'accueil
 *   node infra/dev/token.mjs --practitioner pr-diallo --expires 30d
 *
 * ⚠ Ces jetons ne valent QUE contre la clé locale de `.dev-keys.json`.
 * Ils sont inutilisables ailleurs, et c'est voulu.
 */
import * as jose from 'jose';
import fs from 'node:fs';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

if (!fs.existsSync('.dev-keys.json')) {
  console.error("Clés absentes. Lancer d'abord : npm run dev:keys");
  process.exit(1);
}

const keys = JSON.parse(fs.readFileSync('.dev-keys.json', 'utf8'));
const privateKey = await jose.importJWK(keys.privateKeyJwk, 'RS256');

const roles = arg('role', 'physician').split(',');
const practitioner = arg('practitioner', 'pr-kouame');
const org = arg('org', 'CHU-COCODY');
const expires = arg('expires', '8h');

const token = await new jose.SignJWT({
  practitioner_id: practitioner,
  organization_id: org,
  roles,
})
  .setProtectedHeader({ alg: 'RS256' })
  .setSubject(`dev-${practitioner}`)
  .setIssuer(keys.issuer)
  .setAudience(keys.audience)
  .setIssuedAt()
  .setExpirationTime(expires)
  .sign(privateKey);

// Le jeton seul sur stdout, pour pouvoir faire `TOKEN=$(npm run -s dev:token)`.
// Tout le contexte part sur stderr.
console.error(`praticien : ${practitioner}`);
console.error(`rôles     : ${roles.join(', ')}`);
console.error(`établiss. : ${org}`);
console.error(`validité  : ${expires}`);
console.error('');
console.log(token);
