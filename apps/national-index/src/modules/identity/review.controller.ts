import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { OfficerGuard, type NodeRequest } from '../access/node.guard.js';
import { ReviewService } from './review.service.js';

/**
 * Identitovigilance.
 *
 * ────────────────────────────────────────────────────────────────────────
 * UN GARDE PLUS ÉTROIT QUE POUR LE RESTE DU REGISTRE
 * ────────────────────────────────────────────────────────────────────────
 * `NodeGuard` laisse passer l'agent d'accueil : admettre un patient exige
 * d'interroger le registre. Ces routes-ci ne l'admettent pas.
 *
 * Fusionner deux identités nationales n'a pas la portée d'une admission :
 * une erreur met le dossier médical d'une personne dans celui d'une autre.
 * Cela relève d'un agent d'identitovigilance, formé pour ça, et de personne
 * d'autre.
 */
/*
 * PRÉFIXE DISTINCT, ET NON `/identity/reviews`.
 *
 * Monté sous `/identity`, ce contrôleur entrait en collision avec la route
 * générique `GET /identity/:npi` : Express résout dans l'ordre de
 * déclaration, et `/identity/reviews` était capté comme un NPI nommé
 * « reviews ». Réponse obtenue : « NPI « reviews » inconnu ».
 *
 * Réordonner les contrôleurs aurait suffi aujourd'hui et cassé de nouveau à
 * la première route ajoutée. Le même arbitrage a déjà été rendu pour le
 * serveur FHIR, monté sous `/fhir` (cf. CLAUDE.md §5.5) : un préfixe propre
 * fait disparaître la collision définitivement.
 *
 * Le nom dit aussi quelque chose de juste : l'identitovigilance n'est pas une
 * sous-partie du registre, c'est un autre métier, exercé par d'autres
 * personnes, avec un garde plus étroit.
 */
@Controller('identitovigilance')
@UseGuards(OfficerGuard)
export class ReviewController {
  constructor(private readonly reviews: ReviewService) {}

  /** File d'attente, les plus urgentes et les plus anciennes d'abord. */
  @Get()
  async liste(@Query('limite') limite: string | undefined, @Res() res: Response): Promise<void> {
    const n = Math.min(Number(limite ?? 50) || 50, 200);
    const file = await this.reviews.enAttente(n);

    // On joint les traits du candidat : une file qui n'affiche que des NPI
    // opaques est inexploitable. L'agent doit voir des personnes, pas des
    // identifiants — c'est sur des noms et des dates qu'il tranche.
    const enrichie = await Promise.all(
      file.map(async (r) => ({ ...r, traits: await this.reviews.traits(r.candidateNpi) })),
    );

    res.status(HttpStatus.OK).json({ total: enrichie.length, revues: enrichie });
  }

  /**
   * Fusionne le candidat dans l'identité désignée.
   *
   * `survivant` est fourni par l'agent, jamais déduit : l'ancienneté d'une
   * identité ne dit pas laquelle est la mieux documentée, et c'est cela qui
   * compte pour la suite des soins.
   */
  @Post(':id/fusion')
  async fusionner(
    @Param('id') id: string,
    @Body() body: { survivant?: string; justification?: string },
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!body?.survivant) {
      this.erreur(res, HttpStatus.BAD_REQUEST, 'Le NPI survivant doit être désigné explicitement.');
      return;
    }
    if (!this.justificationSuffisante(body.justification)) {
      this.erreur(
        res,
        HttpStatus.BAD_REQUEST,
        'Justification requise, au moins 10 caractères. Une fusion se motive : ' +
          'elle sera relue le jour où elle sera contestée.',
      );
      return;
    }

    const r = await this.reviews.fusionner(
      id,
      body.survivant,
      req.node!.practitionerId,
      req.node!.organizationId,
      body.justification!.trim(),
    );
    this.repondre(res, r);
  }

  /** Conclut que les identités sont distinctes, et le mémorise. */
  @Post(':id/rejet')
  async rejeter(
    @Param('id') id: string,
    @Body() body: { justification?: string },
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.justificationSuffisante(body?.justification)) {
      this.erreur(
        res,
        HttpStatus.BAD_REQUEST,
        'Justification requise, au moins 10 caractères. Elle sera conservée : ' +
          'elle empêche cette même revue de se rouvrir indéfiniment.',
      );
      return;
    }

    const r = await this.reviews.rejeter(
      id,
      req.node!.practitionerId,
      req.node!.organizationId,
      body!.justification!.trim(),
    );
    this.repondre(res, r);
  }

  /**
   * Défusionne.
   *
   * Hors de la file : on défusionne souvent longtemps après, quand un soignant
   * s'aperçoit que le dossier contient les données de deux personnes. La revue
   * d'origine est close depuis des mois.
   */
  @Post('defusion/:npi')
  async defusionner(
    @Param('npi') npi: string,
    @Body() body: { motif?: string },
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.justificationSuffisante(body?.motif)) {
      this.erreur(res, HttpStatus.BAD_REQUEST, 'Motif requis, au moins 10 caractères.');
      return;
    }

    const r = await this.reviews.defusionner(
      npi,
      req.node!.practitionerId,
      req.node!.organizationId,
      body!.motif!.trim(),
    );

    if (r.kind === 'introuvable') {
      this.erreur(res, HttpStatus.NOT_FOUND, `Aucune fusion active pour le NPI « ${npi} ».`);
      return;
    }

    res.status(HttpStatus.OK).json({
      npi,
      statut: 'défusionné',
      message:
        "L'identité redevient autonome. La trace de la fusion est conservée, inactive : " +
        'les accès journalisés pendant la période de fusion resteraient incompréhensibles sans elle.',
    });
  }

  // -----------------------------------------------------------------------

  /**
   * Même exigence que le bris de glace et le passage outre d'allergie.
   *
   * Dix caractères ne garantissent pas une bonne justification — rien ne le
   * peut. Ils écartent le « ok » réflexe, qui vide le dispositif de son sens
   * tout en donnant l'apparence d'une traçabilité.
   */
  private justificationSuffisante(v: string | undefined): boolean {
    return typeof v === 'string' && v.trim().length >= 10;
  }

  private repondre(res: Response, r: Awaited<ReturnType<ReviewService['fusionner']>>): void {
    switch (r.kind) {
      case 'merged':
        res.status(HttpStatus.OK).json({
          statut: 'fusionné',
          survivant: r.survivant,
          absorbe: r.absorbe,
          message:
            "L'identité absorbée n'est pas supprimée : elle pointe désormais vers le " +
            'survivant, et la fusion reste réversible.',
        });
        return;
      case 'rejected':
        res.status(HttpStatus.OK).json({
          statut: 'rejeté',
          message:
            'Identités jugées distinctes. La paire est mémorisée et ne sera plus ' +
            'soumise : ces deux NPI ne déclencheront plus de revue entre eux.',
        });
        return;
      case 'deja-resolue':
        // 409 et non 400 : la demande était valide, c'est l'état qui a changé.
        // Deux agents peuvent travailler la même file en même temps.
        res.status(HttpStatus.CONFLICT).json({
          message: `Cette revue a déjà été résolue (« ${r.status} »).`,
        });
        return;
      case 'cible-fusionnee':
        res.status(HttpStatus.CONFLICT).json({
          message:
            `Le NPI survivant désigné a lui-même été fusionné entre-temps. ` +
            `Le NPI courant est ${r.effectif} — reprendre la décision avec celui-ci.`,
        });
        return;
      case 'introuvable':
        this.erreur(res, HttpStatus.NOT_FOUND, 'Revue introuvable.');
        return;
    }
  }

  private erreur(res: Response, status: number, message: string): void {
    res.status(status).json({ message });
  }
}
