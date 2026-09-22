import { Controller, Get, Param, Req, Res, HttpStatus, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { PrivacyGuard, type PrivacyRequest } from './privacy.guard.js';
import { ReleveService } from './releve.service.js';

/**
 * Le relevé d'accès, produit à la demande du patient.
 *
 * Une seule route, et rien d'autre ne vivra sous ce préfixe : `:npi` est un
 * paramètre de premier niveau, et §5.12 a déjà été payé deux fois. Le jour
 * où il faudra une seconde route ici, elle ira sous un préfixe à elle.
 */
@Controller('releve')
export class ReleveController {
  constructor(private readonly releve: ReleveService) {}

  @Get(':npi')
  @UseGuards(PrivacyGuard)
  async produire(
    @Param('npi') npi: string,
    @Req() req: PrivacyRequest,
    @Res() res: Response,
  ): Promise<void> {
    /*
     * Un NPI malformé est refusé AVANT toute lecture, et sans écrire d'audit
     * sous une valeur qui n'identifie personne : le journal d'audit est le
     * registre de qui a consulté quel patient, pas un log applicatif. La
     * même règle qu'au national (§5.11, `national_audit.npi` NOT NULL).
     */
    if (!/^[A-Z]{2}-[0-9a-f-]{36}$/i.test(npi)) {
      res.status(HttpStatus.BAD_REQUEST).json({
        message: 'NPI malformé. Un relevé se produit pour une personne identifiée.',
      });
      return;
    }

    const r = await this.releve.produire(req.identity!, npi);

    /*
     * Une chaîne rompue ne fait PAS échouer la production.
     *
     * Refuser le relevé priverait le patient de l'information au moment
     * précis où elle compte le plus. On la rend, en disant qu'elle n'est plus
     * garantie — et le `207` le signale à tout automate qui l'agrégerait,
     * plutôt que de laisser un drapeau se perdre dans un corps JSON.
     */
    const code = r.integrite.etat === 'intacte' ? HttpStatus.OK : HttpStatus.MULTI_STATUS;

    res.status(code).json({
      ...r,
      ...(r.integrite.etat === 'rompue'
        ? {
            alerte:
              "La chaîne d'intégrité du journal est rompue : le contenu de ce relevé " +
              "ne peut plus être garanti. C'est un incident de sécurité à signaler, " +
              "pas une anomalie d'affichage.",
          }
        : {}),
    });
  }
}
