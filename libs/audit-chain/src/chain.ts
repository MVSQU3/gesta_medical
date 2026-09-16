/**
 * Calcul de la chaîne de hachage du journal d audit.
 *
 * Volontairement séparé du service NestJS : ce fichier ne contient que des
 * fonctions pures et des types, sans décorateur ni injection. Il est donc
 * exécutable et testable directement par Node, sans build ni framework —
 * ce qui compte pour du code dont la correction est une garantie de sécurité.
 */
import { createHash } from 'node:crypto';

export type AuditAction = 'read' | 'create' | 'update' | 'search' | 'export';
export type AuditOutcome = 'success' | 'denied' | 'error';

export interface AuditEntry {
  readonly actor: string;
  readonly actorOrg: string;
  readonly action: AuditAction;
  readonly outcome: AuditOutcome;
  readonly patientNpi?: string | undefined;
  readonly resourceId?: string | undefined;
  /** Renseigné uniquement en cas de bris de glace. */
  readonly breakGlassReason?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}

/**
 * Calcule le hachage d'une entrée à partir du précédent.
 *
 * La sérialisation est explicite et ordonnée, jamais `JSON.stringify` d'un
 * objet : l'ordre des clés d'un objet JavaScript n'est pas garanti stable
 * entre deux versions du moteur, ce qui invaliderait toute la chaîne
 * historique à la première mise à jour de Node.
 *
 * Chaque champ est PRÉFIXÉ DE SA LONGUEUR, jamais concaténé avec un
 * séparateur. Un séparateur suppose qu il n apparaît dans aucune valeur —
 * hypothèse fausse ici, la justification de bris de glace étant du texte
 * libre. Avec un espace comme séparateur, les entrées
 *     (actor="a b", org="c")   et   (actor="a", org="b c")
 * produiraient le MÊME hachage : deux accès distincts deviendraient
 * interchangeables dans la chaîne, ce qui ruine sa valeur probante.
 *
 * `details` est délibérément exclu du hachage : il sert au diagnostic et son
 * contenu peut évoluer. Ce qui est scellé, ce sont les faits imputables —
 * qui, quoi, sur qui, avec quel résultat.
 */
export function chainHash(prev: Buffer | null, entry: AuditEntry): Buffer {
  const fields = [
    entry.actor,
    entry.actorOrg,
    entry.action,
    entry.patientNpi ?? '',
    entry.resourceId ?? '',
    entry.outcome,
    entry.breakGlassReason ?? '',
  ];

  const hash = createHash('sha256').update(prev ?? Buffer.alloc(0));
  for (const field of fields) {
    const bytes = Buffer.from(field, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length).update(bytes);
  }
  return hash.digest();
}
