/**
 * Réexport de la chaîne de hachage, désormais partagée.
 *
 * Le calcul vit dans `@dmpn/audit-chain` parce que l'index national tient le
 * MÊME journal inaltérable. Recopier ce fichier aurait garanti qu'une faille
 * corrigée d'un côté survive de l'autre — et celle-ci en a déjà eu une
 * (sérialisation par séparateur, entrées interchangeables).
 *
 * Ce fichier subsiste pour que les imports internes au module restent
 * inchangés ; il n'ajoute aucune logique.
 */
export * from '@dmpn/audit-chain';
