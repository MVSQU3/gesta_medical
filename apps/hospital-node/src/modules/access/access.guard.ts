import {
  Injectable,
  Inject,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import {
  evaluate,
  TokenError,
  type Action,
  type Confidentiality,
  type TokenVerifier,
  type VerifiedIdentity,
} from '@dmpn/security';
import { isSupportedResourceType } from '@dmpn/fhir-domain';
import { DRIZZLE, type Db } from '../../db/drizzle.provider.js';
import { fhirResource } from '../../db/schema.js';
import { TOKEN_VERIFIER } from './token.provider.js';
import { ClinicalAccessService } from './clinical-access.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuditAction } from '../audit/chain.js';

/**
 * Garde d'accès : identité, relation de soin, consentement, sensibilité.
 *
 * Il s'exécute AVANT le contrôleur FHIR et rend une décision motivée, tracée
 * dans le journal d'audit — que l'accès soit accordé ou refusé. Un refus non
 * tracé est aussi inutile qu'un accès non tracé : on ne peut détecter ni les
 * tentatives répétées, ni les droits mal attribués.
 */

/** Décoré sur la requête pour que le contrôleur n'ait plus à deviner l'auteur. */
export interface AuthenticatedRequest extends Request {
  identity?: VerifiedIdentity;
  patientNpi?: string | undefined;
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier,
    @Inject(DRIZZLE) private readonly db: Db,
    private readonly access: ClinicalAccessService,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();

    // La déclaration de capacités est publique : un client doit pouvoir
    // savoir à quoi il parle avant de s'authentifier. Elle ne révèle aucune
    // donnée patient.
    if (req.path === '/fhir/metadata') return true;

    // ---- 1. Qui êtes-vous ? --------------------------------------------
    const identity = await this.authenticate(req);
    req.identity = identity;

    // ---- 2. Ce que la requête ne peut pas atteindre ---------------------
    // Un type de ressource non servi, ou un identifiant syntaxiquement
    // invalide, ne peut désigner aucune donnée patient : il n'y a rien à
    // protéger. Le contrôleur répondra 404.
    //
    // Refuser en 403 confondrait « interdit » et « n'existe pas », ce qui
    // rend l'API illisible pour un intégrateur — et n'apporte aucune
    // sécurité : la liste des types servis est déjà publique sur /metadata.
    if (!this.canAddressData(req)) return true;

    // ---- 3. De quel patient s'agit-il ? --------------------------------
    const action = toAction(req.method);
    // L’audit distingue création et modification là où la politique ABAC ne
    // connaît que « écrire » : savoir si une donnée a été créée ou réécrite
    // est essentiel à la relecture d’un dossier contesté.
    const auditAction = toAuditAction(req.method);
    const target = await this.resolveTarget(req);

    // Ressource inexistante : on laisse le controleur repondre 404. Refuser en
    // 403 revelerait quels identifiants existent, ce qui est en soi une fuite.
    if (target === RESOURCE_ABSENT) return true;

    if (!target) {
      // Une recherche sans patient balaierait tout l'établissement. On la
      // refuse par défaut : dans un dossier médical, une requête non bornée
      // est une extraction, pas une consultation.
      await this.audit.record({
        actor: identity.practitionerId,
        actorOrg: identity.organizationId,
        action: auditAction,
        outcome: 'denied',
        details: { raison: 'requête non bornée à un patient', chemin: req.path },
      });
      throw new ForbiddenException(
        "Cette requête doit être bornée à un patient (paramètre « patient » ou « subject »).",
      );
    }

    // Ouvrir une venue EST l acte qui cree la relation de soin. Exiger une
    // venue preexistante pour en creer une rendrait le systeme inutilisable :
    // aucun praticien ne pourrait jamais prendre un patient en charge.
    const establishingCare = isOpeningEncounter(req, identity.practitionerId);

    // ---- 4. Décision, déléguée au service partagé ----------------------
    // La même logique sert aux routes FHIR et aux contrôleurs métier : une
    // règle corrigée l'est partout, sans risque de dérive entre deux copies.
    const { decision, patientNpi } = await this.access.authorize({
      identity,
      patientRef: target.patientRef,
      action,
      auditAction,
      confidentiality: target.confidentiality,
      ownerOrg: target.ownerOrg,
      resourceId: target.resourceId,
      breakGlassReason: readHeader(req, 'x-dmpn-break-glass'),
      establishingCare,
    });

    req.patientNpi = patientNpi;

    if (decision.effect === 'deny') {
      throw new ForbiddenException(decision.reason);
    }
    return true;
  }

  /**
   * La requête peut-elle atteindre une donnée patient ?
   *
   * Faux pour un type de ressource non servi et pour un identifiant qui n'est
   * pas un UUID : dans les deux cas la réponse correcte est 404, rendue par
   * le contrôleur, pas un refus d'autorisation.
   */
  private canAddressData(req: Request): boolean {
    const segments = req.path.split('/').filter(Boolean).slice(1);
    const resourceType = segments[0];
    if (!resourceType || !isSupportedResourceType(resourceType)) return false;

    const id = segments[1];
    if (id !== undefined && !/^[0-9a-f-]{36}$/i.test(id)) return false;

    return true;
  }

  private async authenticate(req: Request): Promise<VerifiedIdentity> {
    const header = readHeader(req, 'authorization');
    if (!header?.toLowerCase().startsWith('bearer ')) {
      throw new UnauthorizedException('Jeton d’accès absent.');
    }
    try {
      return await this.verifier.verify(header.slice(7).trim());
    } catch (err) {
      // On ne renvoie pas le détail au client : distinguer « signature
      // invalide » de « revendication manquante » aide surtout un attaquant
      // à affiner ses essais. Le détail va dans le journal serveur.
      if (err instanceof TokenError) {
        throw new UnauthorizedException('Jeton d’accès invalide.');
      }
      throw err;
    }
  }

  /**
   * Détermine le patient concerné et la sensibilité de la donnée visée.
   *
   * Trois cas : lecture d'une ressource existante (on interroge la base),
   * recherche (le patient vient des paramètres), écriture (il vient du corps).
   */
  private async resolveTarget(req: Request): Promise<Target | typeof RESOURCE_ABSENT | null> {
    // Chemin : /fhir/<Type>/<id> — on ignore le prefixe de base.
    const segments = req.path.split('/').filter(Boolean).slice(1);
    const resourceId = segments[1];

    if (resourceId && /^[0-9a-f-]{36}$/i.test(resourceId)) {
      const rows = await this.db
        .select({
          patientRef: fhirResource.patientRef,
          ownerOrg: fhirResource.ownerOrg,
          confidentiality: sql<string>`COALESCE(${fhirResource.content} #>> '{meta,security,0,code}', 'normal')`,
        })
        .from(fhirResource)
        .where(and(eq(fhirResource.id, resourceId), eq(fhirResource.deleted, false)))
        .limit(1);
      const row = rows[0];
      if (!row?.patientRef) return RESOURCE_ABSENT;
      return {
        patientRef: row.patientRef,
        confidentiality: row.confidentiality as Confidentiality,
        ownerOrg: row.ownerOrg,
        resourceId,
      };
    }

    const fromQuery = firstValue(req.query['patient']) ?? firstValue(req.query['subject']);
    if (fromQuery) {
      return {
        patientRef: fromQuery.includes('/') ? fromQuery : `Patient/${fromQuery}`,
        // La sensibilité varie d'une ressource à l'autre dans un résultat de
        // recherche. On applique le niveau le plus strict au filtrage, quitte
        // à ce qu'un praticien habilité voie moins que ce à quoi il a droit —
        // l'erreur va dans le bon sens.
        confidentiality: 'restricted',
      };
    }

    // FHIR R4 ne nomme pas le sujet de la même façon partout : Observation,
    // Condition et Encounter portent « subject », mais AllergyIntolerance et
    // Immunization portent « patient ». Ne lire que « subject » rejetait une
    // ressource pourtant conforme par un 403 « requête non bornée », que rien
    // ne permettait de relier au vrai problème.
    const body = req.body as Record<string, unknown> | undefined;
    const sujet =
      (body?.['subject'] as { reference?: string } | undefined) ??
      (body?.['patient'] as { reference?: string } | undefined);
    if (sujet?.reference) {
      return {
        patientRef: sujet.reference,
        confidentiality:
          (readPath(body, ['meta', 'security', '0', 'code']) as Confidentiality) ?? 'normal',
      };
    }

    return null;
  }
}

/**
 * Distingue « la ressource visée n existe pas » de « la requête ne vise aucun
 * patient ». Les deux donnaient null, donc la lecture d un identifiant inconnu
 * repondait 403 « requete non bornee » au lieu de 404.
 */
const RESOURCE_ABSENT = Symbol('resource-absent');

interface Target {
  readonly patientRef: string;
  readonly confidentiality: Confidentiality;
  readonly ownerOrg?: string;
  readonly resourceId?: string;
}

/**
 * La requête ouvre-t-elle une prise en charge au nom du demandeur ?
 *
 * Vrai uniquement pour la création d'un `Encounter` actif dont le praticien
 * demandeur est lui-même participant. Un praticien ne peut donc pas s'ouvrir
 * un accès en déclarant une venue au nom d'un confrère.
 */
function isOpeningEncounter(req: Request, practitionerId: string): boolean {
  if (req.method !== 'POST') return false;

  const body = req.body as Record<string, unknown> | undefined;
  if (body?.['resourceType'] !== 'Encounter') return false;

  const status = body['status'];
  if (status !== 'in-progress' && status !== 'arrived' && status !== 'triaged') return false;

  const participants = body['participant'];
  if (!Array.isArray(participants)) return false;

  return participants.some((p: unknown) => {
    const ref = (p as { individual?: { reference?: unknown } })?.individual?.reference;
    return ref === `Practitioner/${practitionerId}`;
  });
}

function toAction(method: string): Action {
  switch (method) {
    case 'POST':
    case 'PUT':
    case 'PATCH':
      return 'write';
    case 'GET':
      return 'read';
    default:
      return 'read';
  }
}

/** Action au sens de la politique d'accès : lire ou écrire. */
function toAuditAction(method: string): AuditAction {
  switch (method) {
    case 'POST':
      return 'create';
    case 'PUT':
    case 'PATCH':
      return 'update';
    default:
      return 'read';
  }
}

function readHeader(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function firstValue(v: unknown): string | undefined {
  if (Array.isArray(v)) return v.length > 0 ? String(v[0]) : undefined;
  return v != null ? String(v) : undefined;
}

function readPath(obj: unknown, path: readonly string[]): unknown {
  let cur: any = obj;
  for (const key of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}
