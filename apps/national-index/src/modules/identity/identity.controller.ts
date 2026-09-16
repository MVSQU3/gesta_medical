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
import type { IdentityTraits } from '@dmpn/contracts';
import { NodeGuard, type NodeRequest } from '../access/node.guard.js';
import { IdentityService } from './identity.service.js';
import { NationalAuditService } from '../audit/audit.service.js';

/**
 * API de l'index national, appelée par les NŒUDS HOSPITALIERS.
 *
 * Aucune route ne renvoie de donnée clinique — cette base n'en contient pas.
 * Elle rend des identités et des pointeurs, rien d'autre.
 */
@Controller('identity')
@UseGuards(NodeGuard)
export class IdentityController {
  constructor(
    private readonly identity: IdentityService,
    private readonly audit: NationalAuditService,
  ) {}

  /**
   * Attribue ou retrouve un NPI à partir de traits d'identité.
   *
   * Le verbe est POST bien que l'opération soit idempotente : elle crée une
   * ressource dans le cas général, et le corps porte des données d'identité
   * qui n'ont rien à faire dans une URL — une requête se retrouve dans les
   * journaux du serveur, dans ceux du proxy, et dans l'historique.
   */
  @Post('resolve')
  async resolve(
    @Body() body: { traits?: IdentityTraits; localNumber?: string },
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    const org = req.node!.organizationId;

    if (!body?.traits?.familyName) {
      // Volontairement NON journalisé ici. `national_audit.npi` est NOT NULL :
      // ce journal est le registre de QUI A CONSULTÉ QUELLE IDENTITÉ, pas un
      // log applicatif. Une requête malformée ne touche aucune personne — elle
      // n'a donc rien à y faire, et la contrainte de la base le dit mieux que
      // n'importe quel commentaire.
      //
      // Le volume de requêtes malformées reste visible dans les journaux
      // d'exploitation du serveur, qui est leur place.
      res.status(HttpStatus.BAD_REQUEST).json({
        message: 'Le nom de famille est le seul trait obligatoire.',
      });
      return;
    }

    // La trace est écrite par le service, DANS la transaction qui crée
    // l'identité. La journaliser ici, après coup, laisserait exister une
    // identité nationale sans trace si l'écriture d'audit échouait — c'est
    // arrivé pendant le développement.
    const issue = await this.identity.resolve({
      traits: body.traits,
      requesterOrg: org,
      localNumber: body.localNumber,
    });

    // 200 quand rien n'a été créé, 201 sinon. La distinction compte pour un
    // nœud qui rejoue : elle lui dit si sa tentative précédente avait abouti.
    const code = issue.kind === 'existing' || issue.kind === 'matched'
      ? HttpStatus.OK
      : HttpStatus.CREATED;

    res.status(code).json(this.presenter(issue));
  }

  /** Traits courants d'une identité, fusions résolues. */
  @Get(':npi')
  async lire(
    @Param('npi') npi: string,
    @Req() req: NodeRequest,
    @Res() res: Response,
  ): Promise<void> {
    const org = req.node!.organizationId;
    const identite = await this.identity.lire(npi);

    await this.audit.record({
      requesterOrg: org,
      action: 'read',
      outcome: identite ? 'success' : 'error',
      patientNpi: npi,
    });

    if (!identite) {
      res.status(HttpStatus.NOT_FOUND).json({ message: `NPI « ${npi} » inconnu.` });
      return;
    }

    res.status(HttpStatus.OK).json({
      ...identite,
      // Dire explicitement qu'une fusion a eu lieu, plutôt que de rendre
      // silencieusement un autre NPI que celui demandé. Un nœud qui reçoit
      // une réponse pour un identifiant qu'il n'a pas demandé, sans
      // explication, a toutes les raisons de croire à un bug.
      ...(identite.npi !== identite.effectiveNpi
        ? { fusion: `Ce NPI a été fusionné dans ${identite.effectiveNpi}.` }
        : {}),
    });
  }

  // -----------------------------------------------------------------------

  /**
   * Met en forme la décision.
   *
   * Le cas « review » mérite une attention particulière : le NPI est bien
   * créé et utilisable immédiatement — le patient est devant le guichet. Le
   * message dit au nœud que le dossier est SUSPECTÉ de doublon, sans le
   * bloquer, et sans lui révéler l'identité des candidats : ce serait
   * divulguer les traits de tiers à un établissement qui ne les soigne pas.
   */
  private presenter(issue: Awaited<ReturnType<IdentityService['resolve']>>): unknown {
    switch (issue.kind) {
      case 'existing':
        return { npi: issue.npi, statut: 'connu', message: 'Identifiant déjà rattaché.' };
      case 'matched':
        return {
          npi: issue.npi,
          statut: 'rapproché',
          score: issue.score,
          message: 'Patient reconnu, aucun nouveau NPI créé.',
        };
      case 'created':
        return { npi: issue.npi, statut: 'créé', message: 'Nouvelle identité nationale.' };
      case 'review':
        return {
          npi: issue.npi,
          statut: 'créé-sous-revue',
          reviewId: issue.reviewId,
          candidats: issue.candidates.length,
          message:
            'NPI créé et utilisable. Un doublon possible a été signalé à ' +
            "l'identitovigilance ; aucune fusion n'a lieu sans décision humaine.",
        };
    }
  }
}
