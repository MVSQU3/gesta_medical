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
import { PublisherGuard, NodeGuard, type NodeRequest } from '../access/node.guard.js';
import { RegistryService, type PointeurEntrant } from './registry.service.js';

/**
 * Registre national de pointeurs.
 *
 * Deux usages, deux gardes :
 *   - DÉPOSER un pointeur est le fait du nœud lui-même (`PublisherGuard`) ;
 *   - CONSULTER les pointeurs d'un patient est le fait d'un soignant qui
 *     cherche un dossier ailleurs (`NodeGuard`).
 *
 * Préfixe distinct de `/identity`, comme `/identitovigilance` : dès qu'un
 * contrôleur expose un paramètre de premier niveau, aucun autre chemin ne doit
 * vivre sous le même préfixe (cf. CLAUDE.md §5.12).
 */
@Controller('registre')
export class RegistryController {
  constructor(private readonly registre: RegistryService) {}

  /**
   * Dépose un lot de pointeurs pour un patient.
   *
   * Par LOT, et non un par un : un nœud qui reprend après une coupure de
   * plusieurs heures a des centaines de pointeurs en attente, sur une liaison
   * qui ne supporte pas des centaines d'allers-retours.
   */
  @Post('documents')
  @UseGuards(PublisherGuard)
  async publier(
    @Body() body: { npi?: string; pointeurs?: PointeurEntrant[] },
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!body?.npi || !Array.isArray(body.pointeurs) || body.pointeurs.length === 0) {
      res.status(HttpStatus.BAD_REQUEST).json({
        message: 'Champs « npi » et « pointeurs » (non vide) requis.',
      });
      return;
    }

    // Borne le lot : un nœud fautif ne doit pas pouvoir immobiliser une
    // transaction nationale pendant des minutes. Au-delà, il réémet.
    if (body.pointeurs.length > 200) {
      res.status(HttpStatus.PAYLOAD_TOO_LARGE).json({
        message: 'Au plus 200 pointeurs par lot. Découper l’envoi.',
      });
      return;
    }

    const r = await this.registre.publier(body.npi, req.node!.organizationId, body.pointeurs);

    // 207 quand une partie seulement est passée. Un 200 masquerait les rejets
    // et le nœud marquerait comme publiés des pointeurs qui ne le sont pas —
    // c'est-à-dire perdrait silencieusement des documents.
    const code = r.rejetes.length === 0 ? HttpStatus.OK : HttpStatus.MULTI_STATUS;

    res.status(code).json({
      acceptes: r.acceptes,
      rejetes: r.rejetes,
      ...(r.rejetes.length > 0
        ? {
            message:
              'Certains pointeurs ont été refusés. Les conserver dans la file : ' +
              'un rejet n’est pas une publication.',
          }
        : {}),
    });
  }

  /**
   * Où trouver les dossiers d'un patient.
   *
   * Ne rend que des références. Obtenir le contenu est une démarche distincte,
   * auprès de l'établissement détenteur, soumise à SON contrôle d'accès — le
   * national n'a ni le contenu, ni le pouvoir de l'accorder.
   */
  @Get('patients/:npi/documents')
  @UseGuards(NodeGuard)
  async pointeurs(
    @Param('npi') npi: string,
    @Res() res: Response,
  ): Promise<void> {
    const pointeurs = await this.registre.pointeurs(npi);

    res.status(HttpStatus.OK).json({
      npi,
      total: pointeurs.length,
      documents: pointeurs,
      avertissement:
        "Ce registre indique OÙ chercher, jamais ce que contiennent les documents. " +
        "L'accès au contenu se demande à l'établissement détenteur.",
    });
  }
}
