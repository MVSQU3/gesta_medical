import type { Provider } from '@nestjs/common';
import { createTokenVerifier, type TokenVerifier } from '@dmpn/security';

export const TOKEN_VERIFIER = Symbol('TOKEN_VERIFIER');

/**
 * Construit le verificateur de jetons au demarrage.
 *
 * En production, DMPN_JWKS_URI pointe le realm Keycloak. En developpement,
 * DMPN_DEV_PUBLIC_KEY porte une cle publique PEM, ce qui permet de tourner
 * sans Keycloak SANS relacher la verification : la signature, l emetteur,
 * le destinataire et l expiration restent tous verifies. Il n existe aucun
 * mode qui desactive le controle — un tel mode finit toujours en production.
 */
export const tokenVerifierProvider: Provider = {
  provide: TOKEN_VERIFIER,
  useFactory: async (): Promise<TokenVerifier> => {
    const issuer = process.env['DMPN_ISSUER'];
    const audience = process.env['DMPN_AUDIENCE'];

    if (!issuer || !audience) {
      throw new Error(
        'DMPN_ISSUER et DMPN_AUDIENCE sont obligatoires : sans emetteur ni ' +
          'destinataire attendus, un jeton valide emis par nimporte qui serait accepte.',
      );
    }

    const jwksUri = process.env['DMPN_JWKS_URI'];
    const publicKeyPem = process.env['DMPN_DEV_PUBLIC_KEY']?.replace(/\n/g, '\n');

    return createTokenVerifier({
      issuer,
      audience,
      ...(jwksUri ? { jwksUri } : {}),
      ...(publicKeyPem ? { publicKeyPem } : {}),
    });
  },
};
