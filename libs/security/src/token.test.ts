import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import * as jose from 'jose';
import { createTokenVerifier, TokenError, type TokenVerifier } from './token.ts';

const ISSUER = 'https://auth.sante.gouv.ci/realms/dmpn';
const AUDIENCE = 'dmpn-hospital-node';

let privateKey: CryptoKey;
let publicPem: string;
let verifier: TokenVerifier;

before(async () => {
  const pair = await jose.generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  publicPem = await jose.exportSPKI(pair.publicKey);
  verifier = await createTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    publicKeyPem: publicPem,
  });
});

/** Fabrique un jeton valide, que chaque test dégrade ensuite à sa façon. */
async function sign(
  claims: Record<string, unknown> = {},
  opts: { issuer?: string; audience?: string; expiresIn?: string } = {},
): Promise<string> {
  return new jose.SignJWT({
    practitioner_id: 'pr-kouame',
    organization_id: 'CHU-COCODY',
    roles: ['physician'],
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject('user-42')
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? '10m')
    .sign(privateKey);
}

async function refused(token: string): Promise<TokenError> {
  try {
    await verifier.verify(token);
  } catch (err) {
    assert.ok(err instanceof TokenError, `TokenError attendu, reçu ${err}`);
    return err;
  }
  throw new Error('le jeton aurait dû être refusé');
}

test('un jeton valide produit une identité exploitable', async () => {
  const id = await verifier.verify(await sign());
  assert.equal(id.subjectId, 'user-42');
  assert.equal(id.practitionerId, 'pr-kouame');
  assert.equal(id.organizationId, 'CHU-COCODY');
  assert.deepEqual(id.roles, ['physician']);
  assert.ok(id.expiresAt > new Date());
});

// -------------------------------------------------------------------------
// Les quatre attaques classiques
// -------------------------------------------------------------------------

test("attaque 1 — `alg: none` : le jeton n'est plus signé du tout", async () => {
  // Jeton fabriqué à la main, sans signature.
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      sub: 'attaquant',
      iss: ISSUER,
      aud: AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 600,
      practitioner_id: 'pr-x',
      organization_id: 'CHU-COCODY',
      roles: ['physician'],
    }),
  ).toString('base64url');
  await refused(`${header}.${body}.`);
});

test('attaque 2 — confusion RS/HS : signer avec la clé publique', async () => {
  // La clé publique est publique : si HS256 était accepté, n'importe qui
  // pourrait s'en servir comme secret partagé pour forger un jeton.
  const forged = await new jose.SignJWT({
    practitioner_id: 'pr-x',
    organization_id: 'CHU-COCODY',
    roles: ['physician'],
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('attaquant')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(publicPem));
  await refused(forged);
});

test('attaque 3 — jeton expiré : un vol ne vaut pas à vie', async () => {
  const err = await refused(await sign({}, { expiresIn: '-2m' }));
  assert.equal(err.reason, 'expired');
});

test('la tolérance d’horloge est bornée à 30 s, et c’est délibéré', async () => {
  // Les horloges des serveurs hospitaliers dérivent, souvent sans NTP fiable.
  // Sans tolérance, des jetons parfaitement légitimes seraient rejetés.
  // Avec une tolérance trop large, un jeton volé reste utilisable d'autant
  // plus longtemps. 30 s couvre la dérive réelle sans offrir de marge utile
  // à un attaquant.
  await verifier.verify(await sign({}, { expiresIn: '-10s' }));

  const strict = await createTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    publicKeyPem: publicPem,
    clockToleranceSec: 0,
  });
  const staleToken = await sign({}, { expiresIn: '-10s' });
  await assert.rejects(() => strict.verify(staleToken));
});

test('attaque 4a — émetteur inattendu', async () => {
  await refused(await sign({}, { issuer: 'https://auth.attaquant.example' }));
});

test('attaque 4b — jeton émis pour une autre application', async () => {
  await refused(await sign({}, { audience: 'autre-application' }));
});

test('signature invalide : une clé étrangère ne passe pas', async () => {
  const autre = await jose.generateKeyPair('RS256', { extractable: true });
  const token = await new jose.SignJWT({
    practitioner_id: 'pr-x',
    organization_id: 'CHU-COCODY',
    roles: ['physician'],
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setSubject('attaquant')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime('10m')
    .sign(autre.privateKey);
  await refused(token);
});

// -------------------------------------------------------------------------
// Exigences propres au domaine médical
// -------------------------------------------------------------------------

test("un jeton sans practitioner_id est refusé : l'auteur serait intraçable", async () => {
  const err = await refused(await sign({ practitioner_id: undefined }));
  assert.equal(err.reason, 'claims');
  assert.match(err.message, /traçable/);
});

test("un jeton sans organization_id est refusé", async () => {
  const err = await refused(await sign({ organization_id: undefined }));
  assert.equal(err.reason, 'claims');
});

test('les rôles inconnus sont ignorés et n’élargissent aucun droit', async () => {
  const id = await verifier.verify(
    await sign({ roles: ['physician', 'administrateur-facturation', 'root'] }),
  );
  assert.deepEqual(id.roles, ['physician']);
});

test('un jeton sans aucun rôle connu produit une identité sans droit', async () => {
  const id = await verifier.verify(await sign({ roles: ['comptable'] }));
  assert.deepEqual(id.roles, []);
});

test('une configuration sans clé ni JWKS est refusée au démarrage', async () => {
  await assert.rejects(
    () => createTokenVerifier({ issuer: ISSUER, audience: AUDIENCE }),
    /jwksUri|publicKeyPem/,
  );
});
