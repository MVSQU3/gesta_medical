import {
  Injectable,
  Inject,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { TokenError, type TokenVerifier, type VerifiedIdentity } from '@dmpn/security';
import { TOKEN_VERIFIER } from '../access/token.provider.js';

/**
 * Authentifie un NŒUD PAIR — l'établissement d'en face, pas un soignant.
 *
 * ════════════════════════════════════════════════════════════════════════
 * CE GARDE N'AUTORISE RIEN
 * ════════════════════════════════════════════════════════════════════════
 * Il établit une seule chose : l'appelant est un nœud accrédité du réseau
 * national. C'est un préalable, pas une décision. La décision d'accès se
 * prend ensuite dans `PartageService`, par le MÊME `ClinicalAccessService`
 * qui protège les médecins de la maison.
 *
 * Cette séparation est volontaire. Un garde qui renverrait `true` en laissant
 * croire que l'accès est acquis ferait du contrôleur le seul rempart — et il
 * suffirait d'y ajouter une route pour ouvrir le dossier.
 *
 * ════════════════════════════════════════════════════════════════════════
 * CE QUI TIENT LIEU D'ANNUAIRE ICI
 * ════════════════════════════════════════════════════════════════════════
 * Côté national, `NodeGuard` vérifie l'enrôlement en base : l'annuaire des
 * établissements y vit. Un nœud hospitalier ne l'a pas, et ne doit pas
 * l'avoir — il n'a pas à connaître la liste des hôpitaux du pays pour
 * soigner les siens.
 *
 * Sa racine de confiance est donc la SIGNATURE : le jeton est émis par
 * l'émetteur national, pour cette audience, avec une durée de vie courte.
 * Un établissement radié cesse d'obtenir des jetons — la radiation se
 * propage par l'expiration, pas par une réplication d'annuaire que personne
 * ne garantirait à jour sur deux cents nœuds.
 *
 * Conséquence assumée et bornée : une radiation met au plus la durée de vie
 * d'un jeton à devenir effective ici.
 */

export interface PeerRequest extends Request {
  /** Le nœud demandeur, authentifié. PAS le praticien : celui-là est affirmé. */
  peer?: {
    readonly organizationId: string;
    readonly subjectId: string;
  };
}

@Injectable()
export class PeerGuard implements CanActivate {
  constructor(@Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PeerRequest>();

    const header = req.headers['authorization'];
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) {
      throw new UnauthorizedException('Jeton de nœud absent.');
    }

    let identity: VerifiedIdentity;
    try {
      identity = await this.verifier.verify(header.slice(7).trim());
    } catch (err) {
      if (err instanceof TokenError) throw new UnauthorizedException('Jeton de nœud invalide.');
      throw err;
    }

    if (!identity.roles.includes('node-requester')) {
      throw new ForbiddenException(
        "Cette voie est réservée aux demandes d'un nœud accrédité agissant pour " +
          "l'un de ses praticiens. Un jeton personnel s'adresse à /fhir.",
      );
    }

    req.peer = {
      organizationId: identity.organizationId,
      subjectId: identity.subjectId,
    };
    return true;
  }
}
