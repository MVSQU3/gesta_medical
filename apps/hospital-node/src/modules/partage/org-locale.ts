import { Logger } from '@nestjs/common';

/**
 * L'identifiant de CET établissement, tel que l'annuaire national le connaît.
 *
 * ────────────────────────────────────────────────────────────────────────
 * POURQUOI UN FICHIER POUR UNE VARIABLE
 * ────────────────────────────────────────────────────────────────────────
 * Parce que la valeur par défaut est le danger. Écrite en ligne avec un
 * `?? 'local'`, elle se recopie à chaque usage, ne prévient jamais, et finit
 * par s'afficher à un praticien sous la forme « document communiqué par
 * local » — ou pire, par se retrouver dans le registre des communications
 * d'un confrère comme nom de l'établissement détenteur.
 *
 * C'est la leçon de §5.8, transposée : une valeur dérivée d'une configuration
 * se résout à UN endroit, et dit quand elle manque.
 *
 * Le nœud démarre quand même. Refuser de démarrer parce que le partage
 * inter-établissement n'est pas configuré empêcherait de soigner pour une
 * fonctionnalité qui n'est pas celle du soin — exactement l'arbitrage rendu
 * pour la synchronisation.
 */
let averti = false;

export function orgLocale(): string {
  const id = process.env['DMPN_ORG_ID']?.trim();
  if (id) return id;

  if (!averti) {
    averti = true;
    new Logger('Partage').warn(
      "DMPN_ORG_ID n'est pas défini : cet établissement ne sait pas sous quel nom " +
        "il est enrôlé à l'annuaire national. Les documents qu'il communique seront " +
        'identifiés comme « etablissement-non-configure » chez le destinataire.',
    );
  }
  return 'etablissement-non-configure';
}
