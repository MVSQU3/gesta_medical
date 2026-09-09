import { Controller, Get, Post, Body, Param, Query, Req, Res, HttpStatus, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { operationOutcome } from '@dmpn/fhir-domain';
import { ClinicalAccessService } from '../access/clinical-access.service.js';
import { DeskGuard, type DeskRequest } from '../access/desk.guard.js';
import { ParcoursService, type EncounterClass } from './parcours.service.js';

/**
 * Routes du parcours de soin.
 *
 * ────────────────────────────────────────────────────────────────────────
 * PIÈGE ÉVITÉ ICI
 * ────────────────────────────────────────────────────────────────────────
 * `AccessGuard` ne peut PAS protéger ces routes : il déduit le patient du
 * chemin `/fhir/<Type>/<id>`, et laisse passer tout chemin qu'il ne sait pas
 * interpréter (pour que le contrôleur réponde 404). Le monter ici
 * contournerait donc le contrôle ABAC en silence.
 *
 * On authentifie donc avec `DeskGuard` — qui vérifie le jeton, le rôle et
 * trace —, puis on demande EXPLICITEMENT la décision clinique à
 * `ClinicalAccessService` pour chaque route touchant un dossier. C'est le
 * même code de décision que celui des routes FHIR, pas une copie.
 */
@Controller('parcours')
@UseGuards(DeskGuard)
export class ParcoursController {
  constructor(
    private readonly parcours: ParcoursService,
    private readonly access: ClinicalAccessService,
  ) {}

  /** Ouvre une venue. L'acte crée la relation de soin. */
  @Post('venues')
  async ouvrir(
    @Body()
    body: {
      patientResourceId?: string;
      classe?: EncounterClass;
      motif?: string;
      wardCode?: string;
      bedLabel?: string;
    },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    const identity = req.identity!;

    if (!body?.patientResourceId || !isUuid(body.patientResourceId)) {
      return this.erreur(res, HttpStatus.BAD_REQUEST, 'invalid', 'patientResourceId absent ou invalide.');
    }
    const classe = body.classe ?? 'AMB';
    if (!['IMP', 'AMB', 'EMER', 'OBSENC'].includes(classe)) {
      return this.erreur(res, HttpStatus.BAD_REQUEST, 'invalid', `Classe de venue « ${classe} » inconnue.`);
    }

    const autorise = await this.access.authorize({
      identity,
      patientRef: `Patient/${body.patientResourceId}`,
      action: 'write',
      auditAction: 'create',
      // L'ouverture EST l'acte qui établit la relation de soin. Borné : le
      // praticien se désigne lui-même participant (cf. parcours.service.ts).
      establishingCare: true,
      breakGlassReason: header(req, 'x-dmpn-break-glass'),
    });
    if (autorise.decision.effect === 'deny') {
      return this.erreur(res, HttpStatus.FORBIDDEN, 'forbidden', autorise.decision.reason);
    }

    const r = await this.parcours.ouvrir(
      {
        patientResourceId: body.patientResourceId,
        classe,
        motif: body.motif,
        wardCode: body.wardCode,
        bedLabel: body.bedLabel,
      },
      identity.practitionerId,
      identity.organizationId,
    );

    if (r.kind === 'lit-occupe') {
      // 409 et non 400 : la demande était valide, c'est l'état du service qui
      // s'y oppose. Le client doit proposer un autre lit, pas corriger sa saisie.
      return this.erreur(res, HttpStatus.CONFLICT, 'conflict', r.message);
    }
    if (r.kind === 'lit-introuvable') {
      return this.erreur(res, HttpStatus.NOT_FOUND, 'not-found', r.message);
    }

    res.status(HttpStatus.CREATED).json(r.venue);
  }

  /** Clôt une venue et libère le lit. */
  @Post('venues/:id/sortie')
  async clore(
    @Param('id') id: string,
    @Body() body: { motif?: string },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    const identity = req.identity!;
    if (!isUuid(id)) {
      return this.erreur(res, HttpStatus.NOT_FOUND, 'not-found', 'Venue introuvable.');
    }

    const patientRef = await this.parcours.patientRefDe(id);
    if (!patientRef) {
      return this.erreur(res, HttpStatus.NOT_FOUND, 'not-found', 'Venue introuvable.');
    }

    const autorise = await this.access.authorize({
      identity,
      patientRef,
      action: 'write',
      auditAction: 'update',
      resourceId: id,
      breakGlassReason: header(req, 'x-dmpn-break-glass'),
    });
    if (autorise.decision.effect === 'deny') {
      return this.erreur(res, HttpStatus.FORBIDDEN, 'forbidden', autorise.decision.reason);
    }

    const r = await this.parcours.clore(id, body?.motif ?? 'home', identity.practitionerId);

    if (r.kind === 'introuvable') {
      return this.erreur(res, HttpStatus.NOT_FOUND, 'not-found', 'Venue introuvable.');
    }
    if (r.kind === 'motif-inconnu') {
      return this.erreur(
        res,
        HttpStatus.BAD_REQUEST,
        'invalid',
        `Motif de sortie inconnu. Valeurs admises : ${r.motifs.join(', ')}.`,
      );
    }
    if (r.kind === 'deja-close') {
      // Reclore écraserait la date de sortie réelle, information médico-légale.
      return this.erreur(
        res,
        HttpStatus.CONFLICT,
        'conflict',
        `Venue déjà close le ${r.fin}. Une date de sortie ne se réécrit pas.`,
      );
    }

    res.status(HttpStatus.OK).json({
      encounterId: r.encounterId,
      fin: r.fin,
      litLibere: r.litLibere,
      // Le praticien doit savoir que son accès vient de changer de nature.
      avertissement:
        'La prise en charge est close. Votre accès au dossier bascule en fenêtre post-sortie.',
    });
  }

  /**
   * Tableau du service : qui est pris en charge, et où.
   *
   * Pas de contrôle ABAC par patient ici — ce serait absurde sur une liste.
   * La contrepartie, stricte : identité et logistique uniquement, **aucun
   * diagnostic**. Un tableau affiché dans un couloir ne doit pas exposer les
   * pathologies.
   */
  @Get('venues/actives')
  async actives(@Req() req: DeskRequest, @Res() res: Response): Promise<void> {
    const venues = await this.parcours.venuesActives(req.identity!.organizationId);
    res.status(HttpStatus.OK).json({ total: venues.length, venues });
  }

  /** Frise chronologique d'un dossier. Contrôle ABAC complet. */
  @Get('patients/:id/frise')
  async frise(
    @Param('id') id: string,
    @Query('limit') limit: string | undefined,
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!isUuid(id)) {
      return this.erreur(res, HttpStatus.NOT_FOUND, 'not-found', 'Patient introuvable.');
    }

    const autorise = await this.access.authorize({
      identity: req.identity!,
      patientRef: `Patient/${id}`,
      action: 'read',
      auditAction: 'read',
      // Une frise mélange des ressources de sensibilités différentes. On
      // applique le niveau le plus strict : mieux vaut qu'un praticien
      // habilité voie moins que ce à quoi il a droit.
      confidentiality: 'restricted',
      breakGlassReason: header(req, 'x-dmpn-break-glass'),
    });
    if (autorise.decision.effect === 'deny') {
      return this.erreur(res, HttpStatus.FORBIDDEN, 'forbidden', autorise.decision.reason);
    }

    const n = Number(limit ?? 100);
    const evenements = await this.parcours.frise(id, Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 100);

    res.status(HttpStatus.OK).json({
      total: evenements.length,
      motifAcces: autorise.decision.reason,
      evenements,
    });
  }

  // -----------------------------------------------------------------------


  private erreur(res: Response, status: number, code: string, diagnostics: string): void {
    res.status(status).json(operationOutcome([{ severity: 'error', code, diagnostics }]));
  }
}

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function header(req: DeskRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
