/**
 * Vérification des jetons d'accès (OIDC).
 *
 * ────────────────────────────────────────────────────────────────────────
 * DÉCISION : on ne réécrit pas la vérification JWT à la main.
 * ────────────────────────────────────────────────────────────────────────
 * Un vérificateur JWT artisanal est l'un des morceaux de code les plus
 * régulièrement exploités de l'industrie. Les quatre fautes classiques :
 *
 *   1. accepter `alg: none` — le jeton n'est alors plus signé du tout ;
 *   2. accepter `alg: HS256` sur une clé publique RSA — l'attaquant signe
 *      ses propres jetons avec la clé publique, qui est publique ;
 *   3. vérifier la signature mais oublier `exp` — un jeton volé vaut à vie ;
 *   4. ne pas vérifier `iss` / `aud` — un jeton émis par un autre service,
 *      ou pour une autre application, est accepté.
 *
 * On délègue donc à `jose`, et on force explicitement les quatre garde-fous
 * ci-dessus plutôt que de se fier aux valeurs par défaut.
 */

import type { Role } from './access-policy.ts';

/** Identité établie à partir d'un jeton vérifié. Jamais construite autrement. */
export interface VerifiedIdentity {
  /** `sub` du jeton : la clé de jointure avec l'annuaire local. */
  readonly subjectId: string;
  readonly practitionerId: string;
  readonly organizationId: string;
  readonly roles: readonly Role[];
  readonly expiresAt: Date;
}

export interface TokenVerifierConfig {
  /** Émetteur attendu. Un jeton d'un autre émetteur est rejeté. */
  readonly issuer: string;
  /** Destinataire attendu. Un jeton émis pour une autre application est rejeté. */
  readonly audience: string;
  /** Point JWKS de l'émetteur (production). */
  readonly jwksUri?: string;
  /** Clé publique en PEM — pour les tests et le développement hors Keycloak. */
  readonly publicKeyPem?: string;
  /**
   * Tolérance d'horloge, en secondes. Volontairement faible : une tolérance
   * large prolonge la durée de vie utile d'un jeton volé.
   */
  readonly clockToleranceSec?: number;
}

export type TokenErrorReason = 'invalid' | 'expired' | 'claims';

export class TokenError extends Error {
  // Champ déclaré explicitement plutôt qu'en propriété de paramètre : cette
  // dernière est une syntaxe que TypeScript doit *transformer*, pas seulement
  // effacer, donc incompatible avec l'exécution directe des sources par Node.
  readonly reason: TokenErrorReason;

  constructor(message: string, reason: TokenErrorReason) {
    super(message);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

export interface TokenVerifier {
  verify(rawToken: string): Promise<VerifiedIdentity>;
}

const ALLOWED_ALGORITHMS = ['RS256', 'RS512', 'ES256', 'ES512'];

const KNOWN_ROLES: ReadonlySet<string> = new Set<Role>([
  'physician',
  'nurse',
  'midwife',
  'pharmacist',
  'lab-technician',
  'admin-clerk',
  'identity-officer',
  'node-publisher',
  'node-requester',
  'privacy-officer',
]);

/**
 * `jose` est distribuée en ESM pur, alors que cette bibliothèque est compilée
 * en CommonJS pour NestJS. On la charge par import dynamique : le
 * comportement est explicite et ne dépend pas d'une subtilité
 * d'interopérabilité entre formats de modules.
 */
async function loadJose() {
  return import('jose');
}

export async function createTokenVerifier(
  config: TokenVerifierConfig,
): Promise<TokenVerifier> {
  const jose = await loadJose();

  if (!config.jwksUri && !config.publicKeyPem) {
    throw new Error(
      'Configuration invalide : fournir jwksUri (production) ou publicKeyPem (développement).',
    );
  }

  // Le JWKS distant est mis en cache et rafraîchi par `jose` lui-même, avec
  // limitation de débit : une rotation de clé chez l'émetteur ne provoque
  // donc pas une tempête de requêtes depuis chaque nœud hospitalier.
  const keyResolver = config.jwksUri
    ? jose.createRemoteJWKSet(new URL(config.jwksUri))
    : await jose.importSPKI(config.publicKeyPem!, 'RS256');

  return {
    async verify(rawToken: string): Promise<VerifiedIdentity> {
      let payload: Record<string, unknown>;

      try {
        const result = await jose.jwtVerify(rawToken, keyResolver as never, {
          issuer: config.issuer,
          audience: config.audience,
          // Liste blanche explicite : ferme `none` et la confusion RS/HS.
          algorithms: ALLOWED_ALGORITHMS,
          clockTolerance: config.clockToleranceSec ?? 30,
          requiredClaims: ['sub', 'exp', 'iss', 'aud'],
        });
        payload = result.payload as Record<string, unknown>;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const expired = /exp/i.test(message) && /claim/i.test(message);
        throw new TokenError(
          `Jeton refusé : ${message}`,
          expired ? 'expired' : 'invalid',
        );
      }

      return toIdentity(payload);
    },
  };
}

/**
 * Projette les revendications en identité applicative.
 *
 * Tout est obligatoire et validé. Un jeton correctement signé mais dont
 * l'établissement manque n'est pas exploitable : on ne peut ni décider d'un
 * accès, ni tracer l'auteur. Le rejeter vaut mieux que de lui inventer une
 * valeur par défaut, qui deviendrait un trou silencieux dans l'audit.
 */
function toIdentity(payload: Record<string, unknown>): VerifiedIdentity {
  const subjectId = asString(payload['sub']);
  const practitionerId = asString(payload['practitioner_id']);
  const organizationId = asString(payload['organization_id']);

  if (!subjectId) throw new TokenError('Jeton sans `sub`.', 'claims');
  if (!practitionerId) {
    throw new TokenError('Jeton sans `practitioner_id` : auteur non traçable.', 'claims');
  }
  if (!organizationId) {
    throw new TokenError('Jeton sans `organization_id` : établissement inconnu.', 'claims');
  }

  const rawRoles = Array.isArray(payload['roles']) ? payload['roles'] : [];

  // Les rôles inconnus sont ignorés, pas rejetés : l'émetteur peut porter des
  // rôles destinés à d'autres applications. En revanche, ignorer un rôle ne
  // doit jamais élargir un droit — la politique d'accès refuse par défaut.
  const roles = rawRoles
    .map((r) => String(r))
    .filter((r): r is Role => KNOWN_ROLES.has(r));

  const exp = typeof payload['exp'] === 'number' ? payload['exp'] : 0;

  return {
    subjectId,
    practitionerId,
    organizationId,
    roles,
    expiresAt: new Date(exp * 1000),
  };
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
