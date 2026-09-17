import {
  Injectable,
  Inject,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { TokenError, type Role, type TokenVerifier, type VerifiedIdentity } from '@dmpn/security';
import { TOKEN_VERIFIER } from './token.provider.js';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { organization } from '../../db/schema.js';

/**
 * Contrôle d'accès de l'index national.
 *
 * ────────────────────────────────────────────────────────────────────────
 * CE QUI CHANGE PAR RAPPORT AU NŒUD HOSPITALIER
 * ────────────────────────────────────────────────────────────────────────
 * Côté hôpital, la question est « ce praticien soigne-t-il CE patient ? ».
 * Ici elle n'a pas de sens : l'index ne détient aucune donnée clinique et ne
 * sait pas qui soigne qui — c'est même le principe de l'architecture fédérée.
 *
 * La question devient « cet établissement est-il habilité à interroger le
 * registre national d'identité ? ». On authentifie donc un NŒUD, pas un
 * soignant : l'appelant est un serveur hospitalier agissant pour le compte
 * d'un guichet.
 *
 * ────────────────────────────────────────────────────────────────────────
 * IL N'Y A PAS DE BRIS DE GLACE ICI, ET C'EST DÉLIBÉRÉ
 * ────────────────────────────────────────────────────────────────────────
 * Le bris de glace existe côté hôpital parce qu'une urgence vitale peut
 * exiger l'accès immédiat à un dossier. Rien de tel ne s'applique à
 * l'attribution d'un identifiant : un nœud n'a jamais besoin de forcer
 * l'accès au registre pour sauver quelqu'un — il peut admettre sans NPI et
 * régulariser plus tard, c'est précisément ce que prévoit le mode hors ligne.
 *
 * Ajouter un bris de glace ici n'ouvrirait donc aucune porte utile, et en
 * ouvrirait une sur le fichier de population.
 */

/**
 * Rôles autorisés à interroger le registre.
 *
 * Volontairement étroit. `identity-officer` traite l'identitovigilance ;
 * `admin-clerk` admet au guichet. Aucun rôle purement clinique n'y figure :
 * un médecin n'interroge pas le registre national, son nœud le fait pour lui
 * au moment de l'admission.
 */
const NODE_ROLES: ReadonlySet<Role> = new Set<Role>([
  'admin-clerk',
  'identity-officer',
  // Le nœud lui-même, pour déposer ses pointeurs. PublisherGuard resserre
  // ensuite à ce seul rôle sur les routes du registre.
  'node-publisher',
]);

export interface NodeIdentity {
  readonly organizationId: string;
  readonly practitionerId: string;
  readonly roles: readonly Role[];
}

export interface NodeRequest extends Request {
  node?: NodeIdentity;
}

@Injectable()
export class NodeGuard implements CanActivate {
  constructor(
    @Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier,
    @Inject(DRIZZLE) private readonly db: Db,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<NodeRequest>();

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

    if (!identity.roles.some((r) => NODE_ROLES.has(r))) {
      throw new ForbiddenException(
        "Rôle non habilité à interroger le registre national d'identité.",
      );
    }

    // ── L'ENRÔLEMENT DANS L'ANNUAIRE EST L'HABILITATION ──────────────────
    // Un jeton valide ne suffit pas : l'établissement doit être accrédité au
    // national. La base l'impose déjà par une clé étrangère depuis le journal
    // d'audit — aucune opération n'étant possible sans trace, un établissement
    // inconnu ne peut rien faire.
    //
    // Mais il l'apprenait par une erreur 500 sur une contrainte de clé
    // étrangère, message illisible pour l'exploitant du nœud. Un refus doit
    // être MOTIVÉ (principe 5 du projet) : un message opaque pousse au
    // contournement, et ici il enverrait chercher la panne au mauvais endroit.
    const org = await this.db
      .select({ active: organization.active, name: organization.name })
      .from(organization)
      .where(eq(organization.id, identity.organizationId))
      .limit(1);

    if (!org[0]) {
      throw new ForbiddenException(
        `L'établissement « ${identity.organizationId} » n'est pas enrôlé dans ` +
          `l'annuaire national. Son enrôlement relève de la tutelle.`,
      );
    }
    if (!org[0].active) {
      // Radié, pas inconnu : la distinction compte pour l'exploitant, et la
      // ligne de l'annuaire est conservée pour que les traces d'audit
      // antérieures restent lisibles.
      throw new ForbiddenException(
        `L'établissement « ${identity.organizationId} » est radié de l'annuaire national.`,
      );
    }

    req.node = {
      organizationId: identity.organizationId,
      practitionerId: identity.practitionerId,
      roles: identity.roles,
    };
    return true;
  }
}

/**
 * Garde du PUBLIEUR — le processus de synchronisation d'un établissement.
 *
 * Ce rôle n'est porté par aucune personne. Il désigne le nœud lui-même quand
 * il dépose ses pointeurs, et ne donne accès à aucune donnée clinique ni au
 * registre d'identité.
 *
 * Rôle séparé plutôt que réutilisation d'`admin-clerk` : un jeton volé au
 * publieur — il vit sur un serveur, pas dans la poche d'un agent, donc il est
 * long et peu surveillé — ne doit pas ouvrir le fichier de population.
 */
@Injectable()
export class PublisherGuard extends NodeGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const autorise = await super.canActivate(context);
    if (!autorise) return false;

    const req = context.switchToHttp().getRequest<NodeRequest>();
    if (!req.node?.roles.includes('node-publisher')) {
      throw new ForbiddenException(
        "Seul le processus de synchronisation d'un établissement peut déposer " +
          'des pointeurs au registre national.',
      );
    }
    return true;
  }
}

/**
 * Garde de l'identitovigilance — strictement plus étroit que `NodeGuard`.
 *
 * `NodeGuard` laisse passer l'agent d'accueil, parce qu'admettre un patient
 * exige d'interroger le registre. Fusionner deux identités nationales est
 * d'un autre ordre : une erreur met le dossier médical d'une personne dans
 * celui d'une autre, et aucune formation d'accueil ne prépare à cette
 * décision.
 *
 * Il hérite de `NodeGuard` — donc l'authentification, l'enrôlement de
 * l'établissement et sa radiation restent vérifiés exactement de la même
 * façon. Seul le jeu de rôles se resserre. Réécrire ces contrôles ici aurait
 * garanti qu'ils divergent un jour.
 */
@Injectable()
export class OfficerGuard extends NodeGuard {
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const autorise = await super.canActivate(context);
    if (!autorise) return false;

    const req = context.switchToHttp().getRequest<NodeRequest>();
    if (!req.node?.roles.includes('identity-officer')) {
      throw new ForbiddenException(
        "Seul un agent d'identitovigilance peut résoudre une revue : une fusion " +
          "erronée place le dossier médical d'une personne dans celui d'une autre.",
      );
    }
    return true;
  }
}
