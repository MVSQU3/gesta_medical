import {
  Controller,
  Get,
  Post,
  Put,
  Param,
  Query,
  Body,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  isSupportedResourceType,
  operationOutcome,
  searchBundle,
  SUPPORTED_RESOURCE_TYPES,
} from '@dmpn/fhir-domain';
import { FhirRepository, type WriteContext } from './fhir.repository.js';
import { AccessGuard, type AuthenticatedRequest } from '../access/access.guard.js';

/**
 * Contrôleur FHIR générique.
 *
 * ────────────────────────────────────────────────────────────────────────
 * DÉCISION : un seul contrôleur pour toutes les ressources.
 * ────────────────────────────────────────────────────────────────────────
 * `GET /Observation/:id` et `GET /Condition/:id` empruntent le même code.
 *
 * L'alternative — un module NestJS par ressource — donnerait un typage plus
 * fin par endpoint, mais douze fois le même code à maintenir aujourd'hui, et
 * cent quarante-cinq fois à terme. Surtout, activer un nouveau type d'examen
 * deviendrait un ticket de développement alors que c'est, ici, une entrée
 * dans une liste.
 *
 * Le coût assumé : la validation métier propre à une ressource n'a pas sa
 * place ici. Elle ira dans une couche de profilage FHIR dédiée
 * (`StructureDefinition`), qui est de toute façon la bonne façon de la faire
 * en FHIR — pas dans des `if` éparpillés par contrôleur.
 */
/**
 * Base FHIR montee sous /fhir.
 *
 * PIEGE : une route generique `@Get(':resourceType/:id')` montee a la racine
 * capture TOUS les chemins de deux segments — /admission/search inclus, qui
 * serait alors traite comme une ressource FHIR nommee « admission ».
 * Prefixer la base FHIR supprime cette collision, et c est de toute facon la
 * convention des serveurs FHIR (le client configure une base URL).
 */
@Controller('fhir')
@UseGuards(AccessGuard)
export class FhirController {
  constructor(private readonly repo: FhirRepository) {}

  /** Déclaration des capacités réelles du serveur. */
  @Get('metadata')
  metadata(): Record<string, unknown> {
    return {
      resourceType: 'CapabilityStatement',
      status: 'active',
      date: new Date().toISOString(),
      kind: 'instance',
      fhirVersion: '4.0.1',
      format: ['application/fhir+json'],
      rest: [
        {
          mode: 'server',
          resource: SUPPORTED_RESOURCE_TYPES.map((type) => ({
            type,
            interaction: [
              { code: 'read' },
              { code: 'vread' },
              { code: 'search-type' },
              { code: 'create' },
              { code: 'update' },
            ],
          })),
        },
      ],
    };
  }

  @Get(':resourceType/:id')
  async read(
    @Param('resourceType') resourceType: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.guardType(resourceType, res)) return;

    const found = await this.repo.read(resourceType, id);
    if (!found) {
      this.fail(res, HttpStatus.NOT_FOUND, 'not-found', `${resourceType}/${id} introuvable.`);
      return;
    }
    // L'ETag permet à un client de détecter qu'il écrase une version qu'il
    // n'a pas lue — la base du verrouillage optimiste FHIR.
    res.setHeader('ETag', `W/"${found.versionId}"`);
    this.send(res, HttpStatus.OK, found.content);
  }

  @Get(':resourceType/:id/_history')
  async history(
    @Param('resourceType') resourceType: string,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.guardType(resourceType, res)) return;

    const versions = await this.repo.history(resourceType, id);
    if (versions.length === 0) {
      this.fail(res, HttpStatus.NOT_FOUND, 'not-found', `${resourceType}/${id} introuvable.`);
      return;
    }
    this.send(res, HttpStatus.OK, {
      resourceType: 'Bundle',
      type: 'history',
      total: versions.length,
      entry: versions.map((v) => ({
        resource: v.content,
        response: { etag: `W/"${v.versionId}"`, lastModified: v.lastUpdated },
      })),
    });
  }

  @Get(':resourceType')
  async search(
    @Param('resourceType') resourceType: string,
    @Query() query: Record<string, unknown>,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.guardType(resourceType, res)) return;

    const outcome = await this.repo.search(resourceType, normalizeQuery(query));

    // Le dépôt renvoie soit un résultat, soit les problèmes de construction
    // de requête — qui sont des erreurs client, donc un 400.
    if ('ok' in outcome && outcome.ok === false) {
      res.status(HttpStatus.BAD_REQUEST).json(operationOutcome(outcome.issues));
      return;
    }
    if (!('resources' in outcome)) return;

    this.send(res, HttpStatus.OK, searchBundle(outcome.total, outcome.resources));
  }

  @Post(':resourceType')
  async create(
    @Param('resourceType') resourceType: string,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.guardType(resourceType, res)) return;
    if (!this.guardBody(resourceType, body, res)) return;

    const created = await this.repo.create(resourceType, body, writeContext(req));
    res.setHeader('Location', `/${resourceType}/${created.id}`);
    res.setHeader('ETag', `W/"${created.versionId}"`);
    this.send(res, HttpStatus.CREATED, created.content);
  }

  @Put(':resourceType/:id')
  async update(
    @Param('resourceType') resourceType: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.guardType(resourceType, res)) return;
    if (!this.guardBody(resourceType, body, res)) return;

    const updated = await this.repo.update(resourceType, id, body, writeContext(req));
    if (!updated) {
      this.fail(res, HttpStatus.NOT_FOUND, 'not-found', `${resourceType}/${id} introuvable.`);
      return;
    }
    res.setHeader('ETag', `W/"${updated.versionId}"`);
    this.send(res, HttpStatus.OK, updated.content);
  }

  // -----------------------------------------------------------------------

  private guardType(resourceType: string, res: Response): boolean {
    if (isSupportedResourceType(resourceType)) return true;
    this.fail(
      res,
      HttpStatus.NOT_FOUND,
      'not-supported',
      `Type de ressource « ${resourceType} » non servi par ce serveur. ` +
        `Servis : ${SUPPORTED_RESOURCE_TYPES.join(', ')}.`,
    );
    return false;
  }

  /**
   * Le corps doit se déclarer du même type que l'URL. La base impose déjà
   * cette cohérence par contrainte ; on la vérifie ici pour rendre un 400
   * intelligible plutôt qu'une erreur de contrainte en 500.
   */
  private guardBody(resourceType: string, body: unknown, res: Response): boolean {
    if (!body || typeof body !== 'object') {
      this.fail(res, HttpStatus.BAD_REQUEST, 'structure', 'Corps de requête absent ou non JSON.');
      return false;
    }
    const declared = (body as Record<string, unknown>)['resourceType'];
    if (declared !== resourceType) {
      this.fail(
        res,
        HttpStatus.BAD_REQUEST,
        'invariant',
        `Le corps déclare « ${String(declared)} » alors que l'URL vise « ${resourceType} ».`,
      );
      return false;
    }
    return true;
  }

  private fail(res: Response, status: number, code: string, diagnostics: string): void {
    res
      .status(status)
      .type('application/fhir+json')
      .json(operationOutcome([{ severity: 'error', code, diagnostics }]));
  }

  private send(res: Response, status: number, payload: unknown): void {
    res.status(status).type('application/fhir+json').json(payload);
  }
}

/**
 * Express expose chaque paramètre en `string` ou `string[]` selon qu'il
 * apparaît une ou plusieurs fois. On uniformise en tableau pour que le
 * constructeur de requête n'ait qu'une forme à traiter.
 */
function normalizeQuery(query: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(query)) {
    if (Array.isArray(v)) out[k] = v.map(String);
    else if (v != null) out[k] = [String(v)];
  }
  return out;
}

/**
 * Contexte d'écriture, construit à partir du jeton VÉRIFIÉ.
 *
 * `AccessGuard` s'exécute avant le contrôleur et dépose l'identité sur la
 * requête. Elle ne peut donc plus être falsifiée par un simple en-tête HTTP :
 * c'est ce qui rend l'historique des versions et le journal d'audit
 * réellement imputables à une personne.
 */
function writeContext(req: AuthenticatedRequest): WriteContext {
  const identity = req.identity;
  if (!identity) {
    // Ne peut survenir que si le garde a été retiré du contrôleur. On échoue
    // bruyamment plutôt que d'écrire une donnée clinique sans auteur.
    throw new Error("Identité absente : AccessGuard n'a pas été appliqué.");
  }
  return {
    actor: identity.practitionerId,
    organizationId: identity.organizationId,
    patientNpi: req.patientNpi,
  };
}
