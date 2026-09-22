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
 * Garde du relevé d'accès — strictement plus étroit que tous les autres.
 *
 * ════════════════════════════════════════════════════════════════════════
 * POURQUOI PAS `DeskGuard`
 * ════════════════════════════════════════════════════════════════════════
 * `DeskGuard` laisse passer médecins, infirmiers et accueil, parce que ses
 * routes ne rendent que des traits d'identité — un nom et une date de
 * naissance ne sont pas un dossier médical.
 *
 * Un relevé d'accès, si. Il dit quel praticien a consulté quel patient, quand,
 * et à quel titre. On y lit donc QUI soigne une personne — c'est-à-dire, par
 * déduction, de l'information clinique : savoir qu'un psychiatre a consulté un
 * dossier en dit autant que le dossier lui-même.
 *
 * Ouvrir cette route aux rôles de soin ferait du dispositif conçu pour
 * protéger le patient l'outil le plus commode pour surveiller ses confrères.
 * C'est le genre de retournement qu'on ne voit qu'une fois qu'il a servi.
 *
 * ════════════════════════════════════════════════════════════════════════
 * ET LA CONTREPARTIE
 * ════════════════════════════════════════════════════════════════════════
 * Ce garde n'est pas la protection : la protection, c'est que toute
 * production de relevé est elle-même AUDITÉE, nominativement, sous le NPI
 * concerné. Un délégué qui consulterait les relevés de ses voisins laisse
 * exactement la trace qu'il est chargé de faire respecter.
 *
 * Voir `ReleveService.produire`.
 */

export interface PrivacyRequest extends Request {
  identity?: VerifiedIdentity;
}

@Injectable()
export class PrivacyGuard implements CanActivate {
  constructor(@Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<PrivacyRequest>();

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

    if (!identity.roles.includes('privacy-officer')) {
      throw new ForbiddenException(
        "Seul le délégué à la protection des données produit un relevé d'accès. " +
          "Un relevé dit qui soigne une personne : l'ouvrir aux rôles de soin en " +
          'ferait un moyen de surveiller ses confrères.',
      );
    }

    req.identity = identity;
    return true;
  }
}
