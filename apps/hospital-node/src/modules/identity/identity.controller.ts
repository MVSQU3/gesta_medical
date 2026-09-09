import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Param,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { IdentityTraits } from '@dmpn/contracts';
import { operationOutcome } from '@dmpn/fhir-domain';
import { DeskGuard, type DeskRequest } from '../access/desk.guard.js';
import { IdentityService } from './identity.service.js';

/**
 * Routes du guichet.
 *
 * ⚠ RÈGLE ABSOLUE POUR CE FICHIER : aucune réponse ne contient de donnée
 * clinique. Uniquement des traits d'identité et des numéros de dossier.
 * C'est la condition qui autorise ces routes à échapper au bornage patient
 * (voir `DeskGuard`). Ajouter ici un champ clinique transformerait une
 * exception raisonnée en faille.
 */
@Controller('admission')
@UseGuards(DeskGuard)
export class IdentityController {
  constructor(private readonly identity: IdentityService) {}

  /** Recherche d'un patient au guichet, tolérante aux fautes de frappe. */
  @Get('search')
  async search(@Query('q') q: string | undefined, @Res() res: Response): Promise<void> {
    if (!q || q.trim().length < 2) {
      res
        .status(HttpStatus.BAD_REQUEST)
        .json(
          operationOutcome([
            {
              severity: 'error',
              code: 'invalid',
              diagnostics: 'La recherche demande au moins deux caractères.',
            },
          ]),
        );
      return;
    }

    const results = await this.identity.deskSearch(q);
    res.status(HttpStatus.OK).json({ total: results.length, results });
  }

  /**
   * Admet un patient.
   *
   * Répond 409 avec les candidats si une ressemblance forte est détectée et
   * que l'agent n'a pas encore tranché. Le 409 n'est pas une erreur : c'est
   * une question posée à l'agent. Rejouer la requête avec `confirmNew: true`
   * crée le dossier et journalise ce qui avait été proposé.
   */
  @Post()
  async admit(
    @Body() body: { traits?: IdentityTraits; confirmNew?: boolean },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    const identity = req.identity!;
    const traits = body?.traits;

    if (!traits?.familyName || traits.familyName.trim().length === 0) {
      res.status(HttpStatus.BAD_REQUEST).json(
        operationOutcome([
          {
            severity: 'error',
            code: 'required',
            diagnostics:
              'Le nom de famille est le seul trait obligatoire. Tous les autres peuvent manquer.',
          },
        ]),
      );
      return;
    }

    const outcome = await this.identity.admit(
      { traits, confirmNew: body.confirmNew },
      identity.practitionerId,
      identity.organizationId,
    );

    if (outcome.kind === 'duplicates') {
      res.status(HttpStatus.CONFLICT).json({
        message:
          'Des dossiers ressemblants existent. Vérifiez avant de créer un nouveau patient.',
        candidates: outcome.candidates,
        // On dit explicitement comment passer outre : un message qui décrit un
        // blocage sans donner la sortie pousse à contourner le système.
        pourCreerQuandMeme: 'Rejouer la requête avec « confirmNew »: true',
      });
      return;
    }

    res.status(HttpStatus.CREATED).json(outcome.patient);
  }

  /** Dossiers locaux non encore rattachés à un NPI national. */
  @Get('pending-npi')
  async pending(@Res() res: Response): Promise<void> {
    const queue = await this.identity.pendingNpiQueue();
    res.status(HttpStatus.OK).json({
      total: queue.length,
      // Une file qui grossit indéfiniment signale une coupure réseau durable
      // que personne ne verrait autrement.
      patients: queue,
    });
  }

  /** Rattache un NPI, une fois le rapprochement national effectué. */
  @Post(':id/npi')
  async attachNpi(
    @Param('id') id: string,
    @Body() body: { npi?: string },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    const npi = body?.npi;
    if (!npi || !/^[A-Z]{2}-[0-9a-f-]{36}$/.test(npi)) {
      res.status(HttpStatus.BAD_REQUEST).json(
        operationOutcome([
          {
            severity: 'error',
            code: 'invalid',
            diagnostics: 'NPI absent ou de format invalide.',
          },
        ]),
      );
      return;
    }

    const done = await this.identity.attachNpi(id, npi, req.identity!.practitionerId);
    if (!done) {
      res.status(HttpStatus.NOT_FOUND).json(
        operationOutcome([
          { severity: 'error', code: 'not-found', diagnostics: 'Dossier local introuvable.' },
        ]),
      );
      return;
    }
    res.status(HttpStatus.OK).json({ id, npi, npiStatus: 'matched' });
  }
}
