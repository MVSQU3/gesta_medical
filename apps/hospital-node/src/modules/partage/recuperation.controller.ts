import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { DeskGuard, type DeskRequest } from '../access/desk.guard.js';
import { RecuperationService, type Pointeur } from './recuperation.service.js';

/**
 * Ce que voit un praticien de CETTE maison quand il cherche un dossier
 * soigné ailleurs.
 *
 * Deux temps, délibérément séparés :
 *   1. `GET /partage/dossier/:npi` — où sont les dossiers (le registre) ;
 *   2. `POST /partage/recuperer`  — aller en chercher un (le détenteur).
 *
 * Les séparer plutôt que de tout rapatrier d'un coup n'est pas une commodité
 * d'API : c'est ce qui rend la demande DÉLIBÉRÉE. Un praticien voit d'abord
 * ce qui existe, puis décide — et chaque décision laisse une trace nominative
 * chez le confrère. Un rapatriement automatique ferait de chaque consultation
 * une aspiration de dossier, et noierait les traces utiles dans le bruit.
 *
 * Aucun paramètre de premier niveau sous ce préfixe : pas de collision
 * possible avec `/partage/documents/...` (cf. §5.12).
 */
@Controller('partage')
export class RecuperationController {
  constructor(private readonly recup: RecuperationService) {}

  @Get('dossier/:npi')
  @UseGuards(DeskGuard)
  async dossier(@Param('npi') npi: string, @Res() res: Response): Promise<void> {
    const r = await this.recup.pointeurs(npi);

    if (!r) {
      // Le national injoignable n'est pas une panne du soin. Le dire
      // explicitement évite que le praticien conclue « ce patient n'a rien
      // ailleurs » — conclusion fausse et potentiellement dangereuse.
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        message:
          "Le registre national est injoignable. Cela ne signifie PAS que ce " +
          "patient n'a pas de dossier ailleurs : cela signifie qu'on ne peut pas " +
          'le savoir en ce moment.',
      });
      return;
    }

    res.status(HttpStatus.OK).json({
      npi,
      total: r.total,
      documents: r.documents,
      note:
        'Le registre dit où chercher. Un type « masqué » signale un document à ' +
        "confidentialité renforcée : son existence est connue, pas sa nature.",
    });
  }

  @Post('recuperer')
  @UseGuards(DeskGuard)
  async recuperer(
    @Body() body: { npi?: string; pointeur?: Pointeur; motif?: string; brisDeGlace?: string },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    const npi = (body?.npi ?? '').trim();
    const motif = (body?.motif ?? '').trim();

    if (!npi || !body?.pointeur?.resourceId || !body.pointeur.resourceType) {
      res.status(HttpStatus.BAD_REQUEST).json({
        message: 'Champs « npi » et « pointeur » (tel que rendu par /partage/dossier) requis.',
      });
      return;
    }

    /*
     * Le motif est OBLIGATOIRE, et substantiel.
     *
     * Il n'autorise rien : la décision se prend sur le rôle et la relation de
     * soin. Il sert la personne qui, dans deux ans, relira le registre des
     * communications de l'établissement détenteur — et le patient qui demande
     * pourquoi son dossier psychiatrique est parti à l'autre bout du pays.
     *
     * Même seuil que la justification de bris de glace et que la fusion
     * d'identité : dix caractères. Une exigence de forme, pas de fond — mais
     * elle empêche le « ok » réflexe, et c'est tout ce qu'une machine peut
     * faire ici.
     */
    if (motif.length < 10) {
      res.status(HttpStatus.BAD_REQUEST).json({
        message:
          'Un motif substantiel est requis. Il est transmis à l’établissement ' +
          'détenteur, consigné chez lui, et opposable.',
      });
      return;
    }

    const r = await this.recup.recuperer(
      req.identity!,
      npi,
      body.pointeur,
      motif,
      body.brisDeGlace,
    );

    switch (r.type) {
      case 'refuse-localement':
        res.status(HttpStatus.FORBIDDEN).json({ message: r.motif, origine: 'cet établissement' });
        return;
      case 'injoignable':
        res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ message: r.motif });
        return;
      case 'refuse-par-le-detenteur':
        res.status(HttpStatus.FORBIDDEN).json({
          message: r.motif,
          origine: r.detenteur,
          // Dire QUI a refusé n'est pas cosmétique : sans cela, le praticien
          // réclame à son propre service informatique un droit que seul le
          // détenteur peut accorder.
          recours: `Ce refus vient de « ${r.detenteur} ». Le recours s'exerce auprès de lui.`,
        });
        return;
      case 'obtenu':
        res.status(HttpStatus.OK).json({
          detenteur: r.detenteur,
          resource: r.resource,
          ...(r.brisDeGlace ? { brisDeGlace: true } : {}),
          usage:
            `Copie communiquée par « ${r.detenteur} » pour la prise en charge en ` +
            "cours. Elle n'est pas versée au dossier de cet établissement : le " +
            'détenteur en reste responsable.',
        });
        return;
    }
  }
}
