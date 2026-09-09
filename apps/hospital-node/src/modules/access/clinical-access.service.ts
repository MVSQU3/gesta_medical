import { Injectable } from '@nestjs/common';
import { evaluate, type Action, type Confidentiality, type Decision, type VerifiedIdentity } from '@dmpn/security';
import { CareContextService } from './care-context.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuditAction } from '../audit/chain.js';

/**
 * Décision d'accès clinique, tracée. Point d'entrée UNIQUE.
 *
 * ────────────────────────────────────────────────────────────────────────
 * POURQUOI CE SERVICE EXISTE
 * ────────────────────────────────────────────────────────────────────────
 * `AccessGuard` protège les routes FHIR en déduisant le patient du chemin
 * `/fhir/<Type>/<id>`. Cette déduction ne vaut QUE pour ce préfixe : monter
 * le même garde sur `/parcours` le contournerait en silence — un chemin
 * qu'il ne sait pas interpréter est laissé passer pour que le contrôleur
 * réponde 404.
 *
 * Plutôt que de dupliquer la logique dans chaque module (avec la dérive
 * garantie qui s'ensuit), la décision vit ici. Le garde et les contrôleurs
 * métier appellent le même code, donc une règle corrigée l'est partout.
 */

export interface ClinicalAccessRequest {
  readonly identity: VerifiedIdentity;
  /** Référence FHIR du patient : `Patient/<uuid>`. */
  readonly patientRef: string;
  readonly action: Action;
  readonly auditAction: AuditAction;
  readonly confidentiality?: Confidentiality | undefined;
  readonly ownerOrg?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly breakGlassReason?: string | undefined;
  /**
   * La requête ouvre une prise en charge : l'acte lui-même crée la relation
   * de soin. Voir `isOpeningEncounter` dans access.guard.ts.
   */
  readonly establishingCare?: boolean | undefined;
}

export interface ClinicalAccessResult {
  readonly decision: Decision;
  readonly patientNpi: string | undefined;
  readonly consentDegraded: boolean;
}

@Injectable()
export class ClinicalAccessService {
  constructor(
    private readonly careContext: CareContextService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Décide, et trace — quelle que soit l'issue.
   *
   * Un refus non tracé est aussi inutile qu'un accès non tracé : sans lui on
   * ne détecte ni les tentatives répétées, ni les droits mal attribués.
   */
  async authorize(req: ClinicalAccessRequest): Promise<ClinicalAccessResult> {
    const care = await this.careContext.resolve(
      req.identity.practitionerId,
      req.identity.organizationId,
      req.patientRef,
    );

    // L'exception est bornée : ouvrir une venue en se désignant soi-même
    // comme participant crée la relation de soin, sans surmonter ni une
    // opposition du patient ni le cloisonnement des données sensibles.
    const effectiveCare = req.establishingCare ? { ...care, hasActiveEncounter: true } : care;

    const decision = evaluate({
      subject: {
        practitionerId: req.identity.practitionerId,
        organizationId: req.identity.organizationId,
        roles: req.identity.roles,
      },
      action: req.action,
      resource: {
        patientNpi: care.patientNpi ?? 'inconnu',
        confidentiality: req.confidentiality ?? 'normal',
        ownerOrg: req.ownerOrg ?? req.identity.organizationId,
      },
      care: effectiveCare,
      ...(req.breakGlassReason ? { breakGlass: { invoked: true, reason: req.breakGlassReason } } : {}),
    });

    await this.audit.record({
      actor: req.identity.practitionerId,
      actorOrg: req.identity.organizationId,
      action: req.auditAction,
      outcome: decision.effect === 'deny' ? 'denied' : 'success',
      patientNpi: care.patientNpi,
      resourceId: req.resourceId,
      breakGlassReason:
        decision.effect === 'permit-break-glass' ? req.breakGlassReason : undefined,
      details: {
        motif: decision.reason,
        consentementDegrade: care.consentDegraded,
        ...(care.degradedReason ? { degradation: care.degradedReason } : {}),
        ...(req.establishingCare ? { priseEnChargeOuverte: true } : {}),
        // Rend visible en revue d'audit qu'un accès reposait sur la fenêtre
        // post-sortie plutôt que sur une prise en charge réelle.
        ...(care.recentlyDischarged && !care.hasActiveEncounter
          ? { suitesDeSortie: true }
          : {}),
      },
    });

    return {
      decision,
      patientNpi: care.patientNpi,
      consentDegraded: care.consentDegraded,
    };
  }
}
