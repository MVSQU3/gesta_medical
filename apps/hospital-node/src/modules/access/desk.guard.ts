import {
  Injectable,
  Inject,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { TokenError, type Role, type TokenVerifier, type VerifiedIdentity } from '@dmpn/security';
import { TOKEN_VERIFIER } from './token.provider.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Contrôle d'accès des routes du GUICHET.
 *
 * ────────────────────────────────────────────────────────────────────────
 * POURQUOI CE GARDE EXISTE, ALORS QUE `AccessGuard` FAIT DÉJÀ LE TRAVAIL
 * ────────────────────────────────────────────────────────────────────────
 * `AccessGuard` exige que toute requête soit bornée à un patient identifié.
 * C'est la bonne règle pour le clinique — elle empêche l'extraction de masse.
 *
 * Mais l'accueil cherche un patient qu'il ne connaît pas encore : impossible
 * de borner une recherche à l'identité qu'on essaie précisément de trouver.
 * L'œuf et la poule.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE QUI REND CETTE EXCEPTION ACCEPTABLE
 * ────────────────────────────────────────────────────────────────────────
 * Une contrainte stricte, à ne jamais relâcher : les routes protégées par ce
 * garde ne renvoient QUE des traits d'identité — nom, prénom, date de
 * naissance, numéro de dossier. Jamais un diagnostic, jamais un traitement,
 * jamais un résultat d'examen.
 *
 * Un nom et une date de naissance ne sont pas un dossier médical. Le jour où
 * une route sous ce garde renverrait une donnée clinique, l'exception
 * deviendrait une faille — et c'est la première chose à vérifier en revue de
 * code sur ce module.
 *
 * Tout accès reste authentifié, limité aux rôles d'accueil, et audité comme
 * une recherche : une exfiltration d'annuaire resterait visible.
 */

/** Rôles autorisés au guichet. L'accueil administratif en fait partie. */
const DESK_ROLES: ReadonlySet<Role> = new Set<Role>([
  'admin-clerk',
  'identity-officer',
  'physician',
  'nurse',
  'midwife',
]);

export interface DeskRequest extends Request {
  identity?: VerifiedIdentity;
}

@Injectable()
export class DeskGuard implements CanActivate {
  constructor(
    @Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<DeskRequest>();

    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) {
      throw new UnauthorizedException('Jeton d’accès absent.');
    }

    let identity: VerifiedIdentity;
    try {
      identity = await this.verifier.verify(header.slice(7).trim());
    } catch (err) {
      if (err instanceof TokenError) throw new UnauthorizedException('Jeton d’accès invalide.');
      throw err;
    }
    req.identity = identity;

    const allowed = identity.roles.some((r) => DESK_ROLES.has(r));

    // Tracé dans les deux cas. Une recherche au guichet reste un accès à des
    // données personnelles : sans trace, une exfiltration progressive de
    // l'annuaire des patients passerait inaperçue.
    await this.audit.record({
      actor: identity.practitionerId,
      actorOrg: identity.organizationId,
      action: 'search',
      outcome: allowed ? 'success' : 'denied',
      details: {
        portee: 'guichet',
        chemin: req.path,
        // La requête elle-même est tracée : c'est ce qui permet de repérer un
        // balayage alphabétique de la base.
        recherche: typeof req.query['q'] === 'string' ? req.query['q'] : undefined,
      },
    });

    if (!allowed) {
      throw new ForbiddenException("Rôle non habilité aux fonctions d'accueil.");
    }
    return true;
  }
}
