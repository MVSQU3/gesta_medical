import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Req,
  Res,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { operationOutcome } from '@dmpn/fhir-domain';
import { DeskGuard, type DeskRequest } from '../access/desk.guard.js';
import { ClinicalAccessService } from '../access/clinical-access.service.js';
import { PrescriptionService } from './prescription.service.js';

/**
 * Prescription médicamenteuse.
 *
 * `DeskGuard` authentifie ; la décision ABAC est demandée EXPLICITEMENT à
 * chaque route via `ClinicalAccessService`, comme dans le module parcours.
 * Réutiliser `AccessGuard` ici le contournerait en silence : sa résolution
 * de cible suppose le préfixe `/fhir` (cf. CLAUDE.md §5.5).
 */
@Controller('prescriptions')
@UseGuards(DeskGuard)
export class PrescriptionController {
  constructor(
    private readonly prescriptions: PrescriptionService,
    private readonly access: ClinicalAccessService,
  ) {}

  /**
   * Contrôle sans prescrire.
   *
   * Destiné à l'interface, pour alerter pendant la saisie plutôt qu'à la
   * validation finale. Une alerte qui arrive quand tout est déjà saisi
   * n'informe plus : elle agace, et c'est ainsi qu'on apprend à cliquer sans lire.
   */
  @Get('verifier')
  async verifier(
    @Query('patient') patient: string | undefined,
    @Query('medicament') medicament: string | undefined,
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!patient || !medicament) {
      this.fail(res, HttpStatus.BAD_REQUEST, 'required', 'Paramètres « patient » et « medicament » requis.');
      return;
    }

    const patientRef = patient.includes('/') ? patient : `Patient/${patient}`;

    const autorise = await this.access.authorize({
      identity: req.identity!,
      patientRef,
      action: 'read',
      auditAction: 'read',
    });
    if (autorise.decision.effect === 'deny') {
      this.fail(res, HttpStatus.FORBIDDEN, 'forbidden', autorise.decision.reason);
      return;
    }

    const safety = await this.prescriptions.check(patientRef, medicament);
    if (!safety) {
      this.fail(res, HttpStatus.NOT_FOUND, 'not-found', `Médicament « ${medicament} » absent du formulaire.`);
      return;
    }

    res.status(HttpStatus.OK).json(this.presenter(safety));
  }

  /**
   * Prescrire.
   *
   * Répond 409 avec les alertes si une alerte bloquante n'a pas été levée.
   * Comme pour la détection de doublon à l'admission, le 409 n'est pas une
   * erreur : c'est une question posée au prescripteur. Rien n'est écrit
   * tant qu'il n'a pas tranché.
   */
  @Post()
  async prescrire(
    @Body()
    body: {
      patient?: string;
      medicament?: string;
      posologie?: string;
      venue?: string;
      justification?: string;
    },
    @Req() req: DeskRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!body?.patient || !body?.medicament || !body?.posologie) {
      this.fail(
        res,
        HttpStatus.BAD_REQUEST,
        'required',
        'Champs « patient », « medicament » et « posologie » requis.',
      );
      return;
    }

    const patientRef = body.patient.includes('/') ? body.patient : `Patient/${body.patient}`;

    const autorise = await this.access.authorize({
      identity: req.identity!,
      patientRef,
      action: 'write',
      auditAction: 'create',
    });
    if (autorise.decision.effect === 'deny') {
      this.fail(res, HttpStatus.FORBIDDEN, 'forbidden', autorise.decision.reason);
      return;
    }

    const outcome = await this.prescriptions.prescribe(
      {
        patientRef,
        medicationCode: body.medicament,
        dosage: body.posologie,
        encounterRef: body.venue ? `Encounter/${body.venue}` : undefined,
        overrideJustification: body.justification,
      },
      {
        actor: req.identity!.practitionerId,
        organizationId: req.identity!.organizationId,
        patientNpi: autorise.patientNpi,
      },
    );

    if (outcome.kind === 'unknown-medication') {
      this.fail(
        res,
        HttpStatus.NOT_FOUND,
        'not-found',
        `Médicament « ${body.medicament} » absent du formulaire. La prescription en texte libre n'est pas possible : sans code, aucun contrôle d'allergie ne peut s'appliquer.`,
      );
      return;
    }

    if (outcome.kind === 'blocked') {
      res.status(HttpStatus.CONFLICT).json({
        message: 'Alerte d’allergie bloquante. Vérifiez avant de prescrire.',
        ...this.presenter(outcome.safety),
        pourPrescrireQuandMeme:
          'Rejouer la requête avec « justification » : au moins 10 caractères, conservés et revus.',
      });
      return;
    }

    res.status(HttpStatus.CREATED).json({
      resourceId: outcome.resourceId,
      ...this.presenter(outcome.safety),
    });
  }

  // -----------------------------------------------------------------------

  /**
   * Met en forme le résultat du contrôle.
   *
   * Le statut allergique inconnu est remonté comme un message explicite, et
   * non comme un simple booléen enfoui : « aucune allergie enregistrée » se
   * lit trop facilement comme « patient sans allergie ». Un patient admis
   * inconscient a zéro enregistrement.
   */
  private presenter(safety: {
    alerts: readonly unknown[];
    blocked: boolean;
    allergyStatusUnknown: boolean;
  }): Record<string, unknown> {
    return {
      alertes: safety.alerts,
      bloquant: safety.blocked,
      statutAllergique: safety.allergyStatusUnknown
        ? 'INCONNU — aucune allergie renseignée pour ce patient. Cela ne signifie pas qu’il n’en a pas.'
        : 'renseigné',
    };
  }

  private fail(res: Response, status: number, code: string, diagnostics: string): void {
    res
      .status(status)
      .type('application/fhir+json')
      .json(operationOutcome([{ severity: 'error', code, diagnostics }]));
  }
}
