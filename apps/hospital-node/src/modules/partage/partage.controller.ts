import {
  Controller,
  Post,
  Body,
  Param,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { PeerGuard, type PeerRequest } from './peer.guard.js';
import { PartageService, type AssertionDemandeur } from './partage.service.js';
import { orgLocale } from './org-locale.js';

/**
 * Le guichet inter-établissement : ce que cet hôpital accepte de communiquer
 * à un confrère qui soigne le même patient ailleurs.
 *
 * ────────────────────────────────────────────────────────────────────────
 * POURQUOI UN POST, ALORS QU'ON LIT
 * ────────────────────────────────────────────────────────────────────────
 * La demande porte une affirmation — qui demande, à quel titre, pourquoi —
 * et éventuellement une justification de bris de glace en texte libre. Rien
 * de tout cela n'a sa place dans une URL : les URL se retrouvent dans les
 * journaux d'accès des serveurs mandataires, où le motif clinique d'une
 * consultation n'a rien à faire.
 *
 * ────────────────────────────────────────────────────────────────────────
 * PRÉFIXE PROPRE, ET AUCUN PARAMÈTRE QUI AVALE
 * ────────────────────────────────────────────────────────────────────────
 * `/partage`, distinct de `/fhir` : §5.12. Le chemin est entièrement
 * qualifié — type ET identifiant — donc aucune route frère ne peut être
 * capturée par un paramètre de premier niveau.
 */
@Controller('partage')
export class PartageController {
  constructor(private readonly partage: PartageService) {}

  @Post('documents/:resourceType/:resourceId')
  @UseGuards(PeerGuard)
  async servir(
    @Param('resourceType') resourceType: string,
    @Param('resourceId') resourceId: string,
    @Body() body: { npi?: string } & AssertionDemandeur,
    @Req() req: PeerRequest,
    @Res() res: Response,
  ): Promise<void> {
    const npi = (body?.npi ?? '').trim();

    /*
     * Un identifiant malformé est traité comme une ressource inexistante, et
     * NON comme une erreur de requête. Distinguer les deux redonnerait à
     * l'appelant l'oracle que `PartageService.localiser` lui refuse — et le
     * ferait ici, avant même d'avoir consigné quoi que ce soit.
     */
    if (!npi || !/^[0-9a-f-]{36}$/i.test(resourceId)) {
      res.status(HttpStatus.NOT_FOUND).json(this.introuvable());
      return;
    }

    /*
     * Un pair ne peut que LIRE. L'action n'est pas affirmable : elle est
     * fixée par la route.
     *
     * Écrire chez un confrère n'a aucun sens clinique — un compte rendu
     * rédigé à Bouaké appartient à Bouaké, et sera indexé depuis Bouaké.
     * Laisser la porte entrouverte ferait qu'un jour quelqu'un l'utiliserait
     * pour « corriger » un dossier distant, sans que l'établissement
     * détenteur en sache rien.
     */
    const issue = await this.partage.servir(
      req.peer!.organizationId,
      npi,
      resourceType,
      resourceId,
      body ?? {},
    );

    if (issue.type === 'introuvable') {
      res.status(HttpStatus.NOT_FOUND).json(this.introuvable());
      return;
    }

    if (issue.type === 'refuse') {
      // Un refus doit être MOTIVÉ (principe 5) : un message opaque pousse au
      // contournement — ici, à multiplier les bris de glace par dépit.
      res.status(HttpStatus.FORBIDDEN).json({
        message: issue.motif,
        detenteur: orgLocale(),
        recours:
          "Ce refus est consigné au registre des communications de l'établissement " +
          'détenteur. En cas de nécessité clinique immédiate, un bris de glace ' +
          'justifié reste possible et sera revu.',
      });
      return;
    }

    res.status(HttpStatus.OK).json({
      detenteur: orgLocale(),
      resource: issue.resource,
      ...(issue.brisDeGlace
        ? {
            brisDeGlace: true,
            avertissement:
              'Accès obtenu par bris de glace. Il est consigné des deux côtés et ' +
              'fera l’objet d’une revue.',
          }
        : {}),
      // Le destinataire doit savoir qu'il reçoit une COPIE pour le soin en
      // cours, pas un dossier qu'il devient libre de rediffuser. Le dire
      // n'empêche rien techniquement ; ne pas le dire laisserait croire que
      // rien n'est attendu.
      usage:
        "Copie communiquée pour la prise en charge affirmée. L'établissement " +
        'détenteur reste responsable de ce document ; il n’est pas versé au ' +
        'dossier du demandeur.',
    });
  }

  /** Une seule forme de 404, pour trois situations. Voir `localiser`. */
  private introuvable() {
    return {
      message:
        "Aucun document de ce type pour ce patient dans cet établissement. " +
        'Cette réponse ne distingue pas « patient inconnu », « document ' +
        'inexistant » et « document appartenant à un autre patient » : les ' +
        'distinguer ferait de cette voie un moyen de cartographier les dossiers.',
    };
  }
}
