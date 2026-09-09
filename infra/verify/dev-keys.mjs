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
console.log('Clés de développement écrites dans .dev-keys.json');
console.log('\nLancer le serveur avec :');
console.log('  DMPN_ISSUER=' + out.issuer);
console.log('  DMPN_AUDIENCE=' + out.audience);
console.log('  DMPN_DEV_PUBLIC_KEY (contenu de publicKeyPem)');
