# DMPN — Dossier Médical Partagé National

Système national de dossier médical pour hôpitaux publics, **architecture fédérée**.
Backend NestJS · PostgreSQL · Drizzle · HL7 FHIR R4 · Frontend Angular (pas encore commencé).

> Ce fichier existe pour qu'une session repartant de zéro ne reperde ni les décisions
> déjà arbitrées, ni les pièges déjà payés. **Lire la section « Pièges » avant de coder.**
>
> Pour simplement lancer l'application : [DEMARRAGE.md](DEMARRAGE.md).
> Pour l'essayer à la main : `infra/dev/DMPN.postman_collection.json`.

---

## 1. Décisions verrouillées — ne pas rouvrir sans raison

Ces choix ont été arbitrés explicitement avec l'utilisateur. Tout le reste en découle.

| Décision | Pourquoi |
|---|---|
| **Topologie fédérée** + index national | Les données cliniques restent dans l'établissement producteur. Le national ne connaît que *qui* a des données et *où*. Une panne nationale n'arrête aucun hôpital. |
| **HL7 FHIR R4 natif** | Le modèle du domaine *est* FHIR. Pas de couche de traduction. |
| **Monolithe modulaire**, pas microservices | Un hôpital régional n'a ni équipe Kubernetes ni astreinte SRE. `hospital-node` doit se déployer en une commande. |
| **Pays cible : CÔTE D'IVOIRE** | Acté le 2026-09-09. Connectivité intermittente, état civil incomplet. **Tout doit fonctionner hors ligne.** |
| **Drizzle** pour l'accès aux données | Constructeur de requêtes typé, pas un ORM. Voir §5 pour la limite absolue sur drizzle-kit. |
| **Append-only** sur le clinique | Une donnée n'est jamais modifiée ni supprimée, elle est *amendée*. C'est ce qui rend la synchro hors ligne **sans conflit d'écriture** — donc sans CRDT. |

### Principes non négociables

1. **Aucune donnée clinique dans l'index national.** Uniquement des pointeurs.
2. **Le NPI est immuable et opaque.** Aucune signification encodée dedans.
3. **Jamais de fusion d'identité irréversible.** Toute fusion est un lien réversible.
4. **Le bris de glace existe.** Sans lui, les équipes partagent les mots de passe et
   la traçabilité s'effondre.
5. **Un refus doit être motivé.** Un message opaque pousse au contournement.

---

### Conventions nationales (Côte d'Ivoire)

| Élément | Valeur |
|---|---|
| Préfixe du NPI | `CI-` (la regex en base reste générique : `^[A-Z]{2}-`) |
| Système d'identifiant NPI | `https://sante.gouv.ci/npi` — **c'est ce que `CareContextService.findNpi()` interroge** |
| Émetteur OIDC | `https://auth.sante.gouv.ci/realms/dmpn` |
| Établissements de démo | `CHU-COCODY` (Abidjan), `CHU-BOUAKE` |
| Pièce d'identité | `CNI` |
| Fuseau | UTC+0, sans heure d'été — `fhir_instant()` reste exact (voir §5.4) |

Les patronymes des jeux d'essai sont ivoiriens (Kouassi, N'Guessan, Kouamé, Konan, Koné, Yao).
**N'Guessan contient une apostrophe, et c'est délibéré** : c'est un cas de test réaliste qui
casse toute chaîne SQL ou JavaScript mal échappée.

---

## 2. Environnement local (spécifique à cette machine)

- **PostgreSQL 18 installé mais ABSENT du PATH.** Préfixer :
  `export PATH="/c/Program Files/PostgreSQL/18/bin:$PATH"`
- **Pas de Docker.** Le `docker-compose.yml` existe pour plus tard.
- Bases : `dmpn_hospital` et `dmpn_national`, **séparées volontairement** (la séparation
  fédérée traduite en infrastructure : aucune jointure possible entre clinique et identité).
- Rôle : `dmpn` / mot de passe `dmpn_dev_only` (développement uniquement).
- Clés de dev : `npm run dev:keys` génère `.dev-keys.json`, `.dev-env.sh` et
  `.dev-env.ps1` (les trois gitignorés). Les deux fichiers d'environnement sont
  **réécrits à chaque appel** — voir §5.8.
- **Deux terminaux coexistent sur cette machine.** PowerShell est celui par défaut, mais
  `npm run db:verify:api` appelle `bash`. Charger l'environnement dans le terminal
  d'où l'on lance : `. ./.dev-env.ps1` (PowerShell) ou `source .dev-env.sh` (Git Bash).
- Node 24 : exécute TypeScript nativement (voir pièges §5).

```bash
export PATH="/c/Program Files/PostgreSQL/18/bin:$PATH"
npm run dev:keys          # écrit aussi PGPASSWORD dans les fichiers d'environnement
source .dev-env.sh        # PowerShell : . ./.dev-env.ps1
npm run hospital          # http://localhost:3000
npm run national          # http://localhost:3100 (autre terminal)
npm run verify            # les 11 suites, 398 vérifications — les DEUX serveurs doivent tourner
```

---

## 3. Carte du dépôt

```
apps/
  hospital-node/          NestJS — déployé par établissement, autonome hors ligne
    src/db/               pool pg, provider Drizzle, schema.ts (DESCRIPTION du SQL)
    src/modules/fhir/     CRUD + recherche FHIR générique      → base /fhir
    src/modules/access/   AccessGuard (ABAC) + DeskGuard (guichet)
    src/modules/audit/    journal à chaîne de hachage
    src/modules/identity/ admission, recherche guichet, file NPI → base /admission
    src/modules/parcours/  venues, lits, sortie, frise            → base /parcours
    src/modules/prescription/ ordonnances + contrôle d'allergie     → base /prescriptions
    src/modules/sync/     publieur qui vide sync_outbox vers le national (aucune route)
    src/modules/partage/  partage inter-établissement, les DEUX sens → base /partage
    src/modules/releve/   relevé d'accès rendu au patient              → base /releve
  national-index/         MPI : attribution du NPI, rapprochement, identitovigilance
    src/modules/identity/ POST /identity/resolve · GET /identity/:npi   → port 3100
                          /identitovigilance — file, fusion, rejet, défusion
    public/index.html     console d'identitovigilance, servie par l'app (même origine)
    src/modules/access/   NodeGuard — authentifie un NŒUD, pas un soignant
    src/modules/audit/    journal national, MÊME chaîne que l'hôpital (@dmpn/audit-chain)
  web/                    Angular — PAS ENCORE COMMENCÉ
libs/
  audit-chain/            chaînage par hachage — PARTAGÉ hôpital ET national
  contracts/              DTOs partagés (Npi, IdentityTraits…)
  fhir-domain/            validation de recherche FHIR, types, OperationOutcome
  clinical-safety/        contrôle d'allergie — fonction PURE, rejouable a posteriori
  mpi-matching/           moteur de rapprochement — PARTAGÉ local ET national
  security/               vérification JWT, politique ABAC
infra/
  migrations/hospital/    001 FHIR · 002 admin · 003 consentement · 004 admission · 005 parcours
                          006 prescription · 007 reset (registre reference_table)
                          008 patient_ref conforme FHIR (subject OU patient)
                          009 outbox alimentée par DÉCLENCHEUR, plus par l'application
                          010 partage inter-établissement (registre des SORTIES)
                          seed_reference.sql — données de PARAMÉTRAGE, à rejouer après tout nettoyage
  migrations/national/    001 MPI · 002 annuaire/registre/consentement
                          003 reset (registre reference_table côté national)
                          004 identitovigilance (justification, paires distinctes)
                          seed_reference.sql — ANNUAIRE des établissements accrédités
  verify/                 scripts de vérification comportementale
docs/DATA-MODEL.md        modèle de données complet (34 tables : 21 hospitalier + 13 national)
ARCHITECTURE.md           décisions structurantes, topologie, feuille de route
docs/tableau-de-bord.html tableau de bord publié (Artifact, même URL à chaque màj)
```

### Routes montées

| Base | Garde | Contenu |
|---|---|---|
| `/fhir/*` | `AccessGuard` | Ressources cliniques. **Toute requête doit être bornée à un patient.** |
| `/fhir/metadata` | aucun | CapabilityStatement, public |
| `/admission/*` | `DeskGuard` | Guichet. **Traits d'identité UNIQUEMENT, jamais de clinique.** |
| `/parcours/*` | `DeskGuard` + `ClinicalAccessService` | Parcours de soin. ABAC demandé **explicitement** par route (voir §5.5). |
| `/prescriptions/*` | `DeskGuard` + `ClinicalAccessService` | Ordonnances. Contrôle d'allergie bloquant, passage outre justifié et journalisé. |
| `/partage/documents/:type/:id` | `PeerGuard` + `ClinicalAccessService` | Ce qu'on DONNE à un confrère. **La même porte que pour ses propres médecins.** |
| `/partage/dossier/:npi`, `/partage/recuperer` | `DeskGuard` + `ClinicalAccessService` | Ce qu'on DEMANDE ailleurs. **Le nœud n'affirme que ce qu'il a lui-même vérifié.** |
| `/releve/:npi` | `PrivacyGuard` | Relevé d'accès du patient. **Rôle `privacy-officer` seul — aucun rôle de soin.** Sa production est elle-même auditée. |

**Index national — port 3100, base `dmpn_national`**

| Base | Garde | Contenu |
|---|---|---|
| `/identity/resolve` | `NodeGuard` | Attribution ou rapprochement du NPI. **Idempotent** sur `(établissement, n° de dossier)`. |
| `/identity/:npi` | `NodeGuard` | Traits courants, fusions résolues. **Aucune donnée clinique.** |
| `/identitovigilance/*` | `OfficerGuard` | File, fusion, rejet, défusion. **Rôle `identity-officer` seul** — pas l'accueil. |
| `/registre/documents` | `PublisherGuard` | Dépôt de POINTEURS par un nœud. **Rôle `node-publisher` seul.** |
| `/registre/patients/:npi/documents` | `NodeGuard` | Où trouver les dossiers d'un patient. **Jamais leur contenu.** |

---

## 4. État réel

**398 vérifications, toutes exécutées** (jamais déclaratives) : 85 tests TypeScript ·
19 garanties SQL · 19 API FHIR · 20 contrôle d'accès · 29 admission · 28 parcours ·
30 prescription · 60 index national et identitovigilance · 22 synchronisation ·
48 partage inter-établissement · 38 relevé d'accès.

| Fait | Pas fait |
|---|---|
| Schéma complet (34 tables), vérifié sur PostgreSQL 18 | Profils FHIR formels (`StructureDefinition`) |
| Serveur FHIR : CRUD, recherche, historique, capacités (`subject` **et** `patient`) | Frontend Angular (rien) |
| Authentification OIDC + ABAC + bris de glace | Publication réelle de l’outbox vers le national |
| Audit à chaîne de hachage | Synchronisation réelle vers le national (outbox écrite, pas publiée) |
| Admission, recherche guichet, détection de doublons, file NPI | Frise patient inter-établissement |
| Parcours : venue, lit, sortie, frise, fenêtre post-sortie | Table de réactions croisées **non validée par un pharmacien** |
| Prescription + contrôle d'allergie gradué, passage outre tracé | Interactions médicamenteuses, posologie, adaptation rénale |
| **Index national : NPI, rapprochement, annuaire** | Résolution des pointeurs inter-établissements (`document_index` vide) |
| **Identitovigilance : file, fusion réversible, rejet mémorisé** | Frontend Angular pour les soignants (phase 4, rien) |
| **Console d'identitovigilance** — http://localhost:3100/ | Authentification réelle de la console (jeton collé à la main) |
| **Synchronisation réelle** : pointeurs publiés, type masqué si sensible | Authentification mutuelle mTLS entre nœuds (`cert_thumbprint` inexploité) |
| **Partage inter-établissement** : le contenu circule de nœud à nœud, le national ne relaie jamais | Écran (le relevé est une API ; la remise au patient reste un acte humain) |
| **Relevé d'accès** : qui a consulté, ce qui est sorti, refus compris — et l'état de la chaîne d'audit | Relevé inter-établissement (chaque hôpital rend le sien, par construction) |
| | **Aucun test automatisé sur la console** — les 289 vérifications ne couvrent que l'API |
| Collection Postman + guide de démarrage | |

---

## 5. PIÈGES — lire avant de coder

### 5.1 Node exécute TypeScript, mais ne le *transforme* pas

Node 24 fait du *type stripping*, pas de la compilation. Il **refuse** :
- les **décorateurs** (`@Injectable()`) ;
- les **propriétés de paramètre** (`constructor(private readonly x: T)`) — l'idiome NestJS.

**Conséquence :** tout code dont on veut tester la logique avec `node --test` doit vivre
dans un fichier **sans framework**. C'est pourquoi ces fichiers sont séparés de leurs services :

- `modules/audit/chain.ts` (calcul de hachage) ← séparé de `audit.service.ts`
- `modules/fhir/search-plan.ts` (traduction en Drizzle) ← séparé de `fhir.repository.ts`

Ces fichiers purs doivent aussi importer en **`.ts`**, pas `.js` (`rewriteRelativeImportExtensions`
réécrit à l'émission). Un fichier compilé-seulement importe en `.js`.

### 5.2 `paths` de tsconfig est une résolution de COMPILATION uniquement

À l'exécution, Node ne connaît pas `@dmpn/fhir-domain`. La résolution passe par les
**symlinks npm workspaces**, donc chaque lib consommée doit être une **vraie dépendance**
déclarée dans le `package.json`, et le consommateur doit **neutraliser l'alias** :

```jsonc
"paths": {}   // sinon tsc compile les sources de la lib hors de son rootDir (TS6059)
```

Appliqué dans `apps/hospital-node/tsconfig.json` et `libs/mpi-matching/tsconfig.json`.
Ordre de build : `npm run build:libs` **avant** l'app (contracts → mpi-matching → …).

### 5.3 drizzle-kit ne doit JAMAIS générer le DDL

Le schéma est écrit à la main en SQL. Il contient des objets que drizzle-kit **ne sait pas
exprimer et supprimerait en silence** :

- `RULE` neutralisant `DELETE` sur le clinique et `UPDATE`/`DELETE` sur l'audit ;
- trigger d'historisation des versions ;
- contrainte `EXCLUDE` (double-booking de lit impossible) ;
- vue récursive `patient_effective_npi` ;
- index partiels et GIN `jsonb_path_ops`.

`apps/hospital-node/src/db/schema.ts` **décrit** la base, il ne la crée pas.
`npm run db:verify:drift` échoue si les deux divergent — testé, il détecte vraiment.

### 5.4 Pièges PostgreSQL rencontrés

| Symptôme | Cause | Correctif appliqué |
|---|---|---|
| `l'expression de génération n'est pas immuable` | `texte::timestamptz` dépend du fuseau de session | fonction `fhir_instant()` : `::timestamp AT TIME ZONE 'UTC'` |
| `42P08 text versus uuid` | PostgreSQL n'infère **qu'un seul type par paramètre** ; `$1` utilisé comme uuid *et* text | passer l'identifiant **deux fois**, `$1::uuid` et `$4::text` |
| `erreur de syntaxe près de « ( »` sur `PRIMARY KEY` | les expressions sont interdites en PK | clé surrogate + `CREATE UNIQUE INDEX` sur l'expression |
| `unaccent` refusé en colonne générée | non marqué IMMUTABLE | wrapper `unaccent_immutable()` avec `::regdictionary` |
| Migrations non jouées par Docker | `initdb` **ne descend pas** dans les sous-dossiers | monter `./migrations/hospital` explicitement |

**`TRUNCATE` contourne les `RULE`.** L'append-only n'est garanti au niveau SQL que contre
`DELETE`. En production, le rôle applicatif ne doit être **ni propriétaire des tables ni
détenteur de TRUNCATE** (un propriétaire peut aussi supprimer la RULE). Les scripts de
vérification utilisent `TRUNCATE` pour leur nettoyage, précisément parce que `DELETE` ne fait rien.

### 5.5 Pièges NestJS / Express

- **`@UseGuards(X)` instancie le garde dans le module du CONTRÔLEUR**, pas dans celui qui le
  déclare. Il faut exporter le garde **et toutes ses dépendances** (`AccessModule` réexporte
  `TOKEN_VERIFIER` et `AuditModule`). Sinon : échec d'injection au démarrage, avec un message
  qui pointe le module consommateur.
- **Une route générique de premier niveau avale tout.** `@Get(':resourceType/:id')` monté à la
  racine capturait `/admission/search`. La base FHIR est donc sous **`/fhir`** — convention des
  vrais serveurs FHIR, et la collision disparaît définitivement.
- **Express écrase l'ETag** par un hachage du corps. `app.set('etag', false)` : en FHIR l'ETag
  doit porter `version_id` (verrouillage optimiste).
- **L'œuf et la poule du contrôle d'accès.** Deux fois le même piège :
  1. Le guichet cherche un patient qu'il ne connaît pas encore → impossible de borner la
     requête à ce patient. D'où `DeskGuard`, dont l'exception n'est acceptable que parce
     que ces routes ne renvoient **que des traits d'identité**.
  2. Ouvrir une venue EST l'acte qui crée la relation de soin → exiger une venue
     préexistante pour en créer une rendait le système inutilisable (découvert en
     préparant la collection Postman). `isOpeningEncounter()` autorise cette création,
     **bornée** : le praticien doit se désigner lui-même comme participant.
- **Le pool PostgreSQL est fourni une seule fois** par `DatabaseModule` (`@Global`). Déclarer
  `pgPoolProvider` dans plusieurs modules ouvrirait un pool par module.

### 5.6 Données de référence : ne jamais lister les exceptions dans les scripts

Chaque script de vérification vidait la base avec une liste d'exceptions écrite en dur.
Cinq scripts, cinq copies. Ajouter le formulaire médicamenteux aurait obligé à éditer les
cinq — et en oublier un vidait le formulaire, avec un échec au message trompeur
(« médicament absent du formulaire »).

La connaissance « cette table est du paramétrage » appartient à la table, pas aux scripts.
Elle est donc **inscrite en base** : registre `reference_table` + fonction
`dmpn_reset_transient()` (migration 007). Une nouvelle table de référence s'enregistre
dans sa propre migration ; aucun script n'a plus rien à savoir.

### 5.7 Piège cryptographique : la chaîne d'audit

- **Sous concurrence, une chaîne de hachage naïve se scinde en silence** : deux transactions
  lisent le même « dernier hachage ». `SELECT … FOR UPDATE` ne suffit pas (lecture fantôme).
  → `pg_advisory_xact_lock` sérialise les écritures d'audit.
- **La sérialisation doit être préfixée par longueur**, jamais concaténée avec un séparateur.
  La justification de bris de glace est du texte libre : avec un espace comme séparateur,
  `("a b","c")` et `("a","b c")` produisent le même hachage — deux accès interchangeables.

### 5.8 Un fichier dérivé ne se tient jamais à la main

`.dev-env.sh` a été écrit à la main une fois, puis `npm run dev:keys` a régénéré la
paire de clés sans le toucher. La clé **publique** exportée ne correspondait donc plus à
la clé **privée** qui signe les jetons : le serveur démarrait normalement et rejetait
ensuite *toutes* les requêtes par un `401`, sans que rien n'oriente vers la cause. Le
guide de démarrage décrivait pourtant une commande qui ne produisait pas ce fichier.

`dev-keys.mjs` écrit désormais lui-même `.dev-env.sh` **et** `.dev-env.ps1`. Règle
générale, valable au-delà de ce cas : si une valeur se déduit d'une autre, elle est
produite par le même script, jamais recopiée.

Corollaire à connaître : **`npm run dev:keys` invalide tous les jetons déjà émis.** Un
`401` soudain sur une collection Postman qui marchait vient presque toujours de là.

### 5.9 FHIR ne nomme pas le patient de la même façon partout

`Observation`, `Condition` et `Encounter` portent **`subject`**.
`AllergyIntolerance` et `Immunization` portent **`patient`**. Le projet n'a
longtemps lu que `subject`, à **deux** endroits :

1. la colonne générée `patient_ref` (migration 001) ;
2. la résolution de cible de `AccessGuard` pour les écritures.

Conséquences, dans cet ordre : une `AllergyIntolerance` **conforme** était refusée
par un `403 « requête non bornée »` ; et si on la contournait, elle n'était rattachée
à aucun patient — le contrôle d'allergie répondait alors *« statut allergique INCONNU »*
et laissait passer l'amoxicilline chez un allergique à la pénicilline.

Le mode de défaillance le plus dangereux possible pour ce module : **silencieux, et du
côté permissif.** Corrigé par la migration 008 (`COALESCE` des deux chemins) et dans
le garde.

**Ce qui l'avait masqué mérite plus d'attention que le bug lui-même.**
`infra/verify/prescription.mjs` créait ses allergies par `INSERT` SQL direct, avec
`subject`. Les 29 vérifications passaient au vert en contournant exactement la chaîne
qu'elles prétendaient éprouver. Un test qui n'emprunte pas le chemin réel n'atteste de
rien : il vérifie l'idée qu'on se fait du système, pas le système. Les allergies
passent désormais par `POST /fhir/AllergyIntolerance`.

Corollaire pour la suite : toute ressource FHIR ajoutée doit être vérifiée **par
l'API**, dans sa forme conforme — pas insérée en base par commodité de test.

### 5.10 Une colonne générée impose SON expression, à la casse près

`identity_traits.family_norm` vaut `upper(unaccent_immutable(family_name))` —
en **MAJUSCULES**. Le pré-filtrage des candidats comparait contre `lower(...)`.
`'N' <> 'n'` : le filtre ne remontait **jamais aucun candidat**.

Conséquence : l'index national répondait `201` avec un NPI tout neuf à chaque
appel, y compris pour une personne déjà enregistrée — il **fabriquait des
doublons à l'échelle nationale**, ce qu'il existe précisément pour empêcher.
Aucune erreur, aucune alerte, une réponse d'apparence normale.

Règle : toute requête qui compare à une colonne générée doit **reproduire son
expression à l'identique**. Interroger `information_schema.columns` pour la
lire (`generation_expression`) plutôt que la supposer.

Le test qui l'attrape est dans `infra/verify/national-index.mjs` : *« la même
personne dans un autre hôpital est RECONNUE »*.

### 5.11 L'audit n'a pas le même arbitrage des deux côtés

| | Transaction | Pourquoi |
|---|---|---|
| **Hôpital** | SÉPARÉE | Refuser un soin parce que l'audit est indisponible serait pire que soigner sans trace. |
| **National** | LIÉE à l'écriture | Créer une identité sur le fichier de population sans trace est inacceptable — et rien d'urgent n'en dépend : le nœud sait admettre sans NPI et rejouer. |

Rencontré pour de vrai : l'audit a échoué APRÈS la création, l'identité est
restée en base sans trace, et l'appelant a reçu une erreur lui laissant croire
que rien n'avait eu lieu. `NationalAuditService.recordIn(tx, …)` rend cet état
impossible.

**Corollaire :** `national_audit.npi` est `NOT NULL`. Ce journal est le registre
de *qui a consulté quelle identité*, pas un log applicatif — une requête
malformée n'y a pas sa place, et la contrainte le dit mieux qu'un commentaire.

### 5.12 La collision de routes revient dès qu'on ajoute une route

Déjà payée pour FHIR (§5.5), repayée telle quelle pour l'identitovigilance.
`GET /identity/reviews` était capté par `GET /identity/:npi` — Express résout
dans l'ordre de déclaration — et répondait *« NPI « reviews » inconnu »*.

Réordonner les contrôleurs corrige le symptôme du jour et casse de nouveau à
la route suivante. Le remède structurel est le même qu'alors : **un préfixe
propre**. D'où `/identitovigilance`, et non `/identity/reviews`.

Règle : dès qu'un contrôleur expose un paramètre de premier niveau
(`:npi`, `:id`, `:resourceType`), aucun autre chemin ne doit vivre sous le
même préfixe.

### 5.13 Ne pas faire dire à une table plus qu'elle ne fait

`identity_not_duplicate` mémorise les paires qu'un agent a jugées distinctes,
pour éviter que la même revue se rouvre indéfiniment — la fatigue d'alerte,
transposée de la prescription à l'identité.

**Mais sa portée est plus étroite qu'il n'y paraît, et le code le dit.** Le NPI
comparé au moment d'une revue vient d'être créé : il ne peut figurer dans
aucune paire antérieure. Le filtre ne mord donc PAS sur une première admission.
Il protège la réévaluation d'une identité **déjà connue** — mise à jour de
traits, reprise de dossier, futur dédoublonnage par lot.

Le cas « la même personne revient » est traité ailleurs, par la clé
d'idempotence `(établissement, n° de dossier)`.

La première version des commentaires promettait davantage. Un commentaire qui
surestime ce que fait le code est pire qu'absent : il fait renoncer à écrire la
protection qui manque.

### 5.14 Un écran qui masque une divergence pousse à l'erreur

La console compare sept traits ; `ReviewService.traits()` n'en renvoyait que
cinq. Le lieu de naissance s'affichait donc « non comparable » alors qu'il
était renseigné des deux côtés — et qu'il DIFFÉRAIT : « Abidjan » contre
« Bouaké ».

Sur un écran dont le rôle est de décider si deux dossiers désignent la même
personne, masquer un trait divergent pousse exactement à la fusion erronée
qu'on cherche à éviter. Et l'agent n'avait aucun moyen de s'en apercevoir :
rien ne distingue « non renseigné » de « non demandé ».

Le défaut n'était visible qu'à l'écran, jamais dans les tests d'API. Une
vérification le verrouille désormais : *« la file fournit TOUS les traits que
la console compare »*.

Règle générale : quand deux listes de champs doivent coïncider et vivent dans
deux fichiers, quelque chose doit échouer bruyamment lorsqu'elles divergent.

### 5.15 Un chemin d'écriture parallèle perd les garanties du chemin partagé

`FhirRepository.create()` inscrivait le pointeur dans `sync_outbox`. Mais le
module parcours écrit ses `Encounter` par un `INSERT` direct, dans la
transaction qui affecte aussi le lit — il contournait donc le seul endroit qui
alimentait l'outbox.

Conséquence : **toutes les venues ouvertes par la voie normale n'étaient jamais
publiées au national.** Sans erreur, sans alerte. Le registre national serait
resté vide de la moitié de ce qu'il devait contenir.

C'est la même famille que §5.9 — un chemin qui n'emprunte pas la voie commune
perd, sans le dire, ce que cette voie garantit.

Exposer la méthode d'enfilement pour que parcours l'appelle aurait corrigé le
symptôme du jour ; le module suivant serait retombé dans le même trou. **La
garantie appartient donc à la base** (migration 009) : un déclencheur sur
`fhir_resource`, qu'aucun chemin d'écriture ne peut contourner — au même titre
que les `RULE` append-only et la contrainte `EXCLUDE` des lits.

La liste des types publiés vit dans la table `nationally_indexed_type`, pas
dans la fonction : c'est du paramétrage (§5.6).

### 5.16 Ce que le national ne doit pas savoir ne doit jamais lui parvenir

Le masquage des documents sensibles — sérologie VIH, psychiatrie, IVG,
addictologie, génétique — est fait par le **NŒUD, avant émission**, pas par le
national à l'affichage.

Masquer à la lecture aurait été plus simple, et faux : le type serait
**stocké** nationalement. Il fuiterait au premier bug d'affichage, à la
première requête d'un administrateur de base, à la première sauvegarde
exportée.

Le national apprend qu'un document existe, jamais lequel. Le praticien voit
qu'il y a quelque chose et doit demander l'accès à l'établissement détenteur,
qui applique son propre ABAC.

Un filet côté national **refuse** un pointeur sensible qui arriverait avec son
type en clair : c'est le signe d'un nœud défaillant, et ce qui est stocké ne se
dé-stocke pas.

*Arbitrage rendu par l'utilisateur le 2026-09-17 : « existence seule, type
masqué », contre « type détaillé pour tout » et « ne rien indexer de sensible ».*

### 5.17 Un écran muet est pire qu'un refus

La console d'identitovigilance restait bloquée sur « chargement… », sans un
mot, pendant que l'utilisateur attendait. `charger()` n'attrapait rien : la
moindre exception de `fetch` laissait l'écran figé pour toujours.

Le projet impose partout qu'un **refus soit motivé** (principe 5). Un écran qui
ne dit rien du tout est en dessous de ça : l'utilisateur ne peut ni
comprendre, ni contourner, ni signaler utilement. Il croit que le logiciel est
lent alors qu'il est cassé.

Trois protections désormais, dans `public/index.html` :

- `api()` transforme toute exception en `{ status: 0, erreur }` — une panne
  réseau devient une réponse exploitable, jamais une exception perdue ;
- `window.onerror` et `onunhandledrejection` affichent à l'écran ce qui, sinon,
  n'existerait que dans la console du navigateur — c'est-à-dire nulle part,
  pour l'agent qui utilise l'outil ;
- la forme du jeton est vérifiée avant l'appel (trois segments) : un collage
  incomplet se diagnostique tout de suite, au lieu de produire un `401`
  inexplicable.

**La console n'a aucun test automatisé.** C'est l'utilisateur qui a trouvé
cette panne. Les 289 vérifications ne couvrent que l'API.

### 5.18 Une valeur qui décide d'une action SORTANTE ne se prend jamais dans l'entrée

`/partage/dossier/:npi` rend les pointeurs du registre national, adresse du
détenteur comprise. Le client renvoyait ce pointeur tel quel à
`/partage/recuperer`, et le service suivait l'adresse qu'il y trouvait.

C'était une **falsification de requête côté serveur**. Il suffisait de poster
un pointeur portant une adresse choisie pour faire émettre par le nœud, avec
son propre jeton, l'identité du praticien, le NPI du patient et le motif
clinique — vers n'importe quel serveur. Le journal d'audit aurait montré une
consultation parfaitement régulière.

L'annuaire national est la **seule** source de l'adresse d'un confrère. Un
pointeur présenté par l'appelant n'est qu'une désignation : il dit QUOI on
demande, jamais À QUI on le demande.

Même famille que §5.9 et §5.15 : un chemin qui a l'air de suivre la voie
commune, mais qui prend sa décision ailleurs.

Le test qui l'attrape : *« une adresse fournie par l'appelant n'est jamais
suivie »*.

### 5.19 Une confiance qu'on ne peut pas vérifier ne doit pas tout ouvrir

La politique laissait un `physician` lever seul le cloisonnement
`very-restricted`. C'est défendable quand la prise en charge est **constatée**
dans cette base : la relation de soin est le vrai contrôle, le rôle n'en est
que la qualification.

Pour une demande venue d'ailleurs, cette relation est seulement **affirmée**.
Le laisser passer vidait de son sens tout le masquage national (§5.16) :
l'index refuse de nommer un document sensible, et il suffisait d'une
déclaration invérifiable pour l'obtenir en entier.

`CareContext.asserted` porte désormais la distinction, **dans la politique
pure** — pas dans le module de partage, qui aurait alors sa propre règle. Une
prise en charge affirmée exige un bris de glace pour le cloisonnement
renforcé. Ce n'est pas un refus : c'est l'obligation de dire pourquoi.

Trouvé par un test qui échouait — et dont la première réaction aurait été de
corriger l'attente plutôt que le code.

### 5.20 Un test dont le résultat dépend du minutage ne prouve rien

La vérification du partage interrogeait le registre national juste après avoir
créé les documents, en tenant pour acquis que le publieur les avait déjà
remontés. Elle passait au vert quand les assertions précédentes avaient été
assez lentes, et rouge sinon — huit échecs en cascade, tous faux.

Un test intermittent est pire qu'absent : on apprend à l'ignorer, puis on le
désactive, et le jour où il dit vrai personne ne l'écoute. On **attend la
condition**, on ne l'espère pas.

### 5.21 `db.execute<T>()` est une ASSERTION de type, pas une validation

Le paramètre générique dit à TypeScript ce qu'on **croit** recevoir. Rien ne
le confronte au réel — ni à la compilation, ni à l'exécution.

Déclarer `occurred_at: Date` a donc suffi à faire compiler `.toISOString()`,
et à produire un `500` à la première requête : cette voie rend la colonne
`timestamptz` telle que le pilote la livre, sans le décodage que Drizzle
applique à ses `select()` typés. Le typage était juste ; la réalité, non.

Règle : sur `execute`, traiter le type déclaré comme une hypothèse. Admettre
les deux formes plutôt que parier sur celle du jour, ou passer par un
`select()` typé quand c'est possible.

Corollaire, plus général : un `as` et un générique de requête sont la même
chose — une affirmation du développeur. Le compilateur les croit ; il ne les
vérifie pas.

### 5.22 Les jetons de développement portent TOUS le même praticien

`infra/dev/token.mjs` met `pr-kouame` par défaut. Un test qui prenait un
jeton `--role nurse` croyait éprouver « soignant sans prise en charge » : ce
n'était que le médecin qui venait d'ouvrir la venue, sous un autre rôle.
L'accès passait, et la vérification passait au vert **en ne vérifiant rien**.

Le rôle change, l'identité non. Dès qu'un test porte sur la RELATION DE SOIN
— et non sur l'habilitation — il faut nommer le praticien :
`--practitioner inf-bamba`.

Même famille que §5.9 : un test qui n'emprunte pas le chemin réel n'atteste
de rien, il confirme l'idée qu'on se fait du système.

### 5.23 Piège outillage (Bash sous Windows) — l'antislash mangé, deux fois

- Les heredocs et `node -e "…"` contenant du **texte français accentué**, des `$`,
  des backticks ou des apostrophes se font massacrer par le shell. Symptômes vus :
  `unexpected EOF`, échappements mangés, **octet NUL injecté dans un fichier source**.
  → Préférer l'outil `Write`, ou un script `.mjs` écrit dans un fichier puis exécuté.

- **Cas vécu, coûteux :** un correctif écrit par heredoc a produit `/s+/g` au lieu
  de `/\s+/g`. L'antislash avait disparu en chemin. La console supprimait donc
  **toutes les lettres « s »** du jeton avant de l'envoyer — neuf caractères — et le
  serveur répondait `401`. Rien, ni à l'écran ni dans les journaux, ne pouvait
  mettre sur la voie ; il a fallu comparer la longueur du champ (659) à celle de
  la variable (650) pour comprendre.

  **Deux règles qui en découlent :**
  1. Quand une classe de caractères suffit, l'écrire en clair —
     `[ \t\r\n]` plutôt que `\s`. Elle traverse sans dommage
     n'importe quelle couche d'échappement.
  2. Après tout correctif appliqué par script, **relire le fichier produit**
     (`grep` sur la ligne modifiée), pas seulement le message « corrigé ».

- `grep -c "^ℹ …"` échoue sur les caractères multi-octets : un `grep` qui ne matche
  pas fait échouer toute la chaîne `&&`. Ne pas confondre avec un échec de test.
- `psql … | head` masque le code retour de `psql`. Toujours tester `$?` séparément.


---

## 6. Conventions du projet

- **Commentaires et tests en français.** Les commentaires expliquent *pourquoi*, pas *quoi* —
  en particulier les arbitrages cliniques et les alternatives écartées.
- **Les vérifications testent le comportement, pas la présence.** On ne vérifie pas qu'une
  table existe : on vérifie que la contrainte **mord**. Un script qui ne peut pas échouer
  ne vaut rien (le détecteur de dérive a été testé en y injectant une colonne fictive).
- **Chaque script de vérification est rejouable** et nettoie ses données.
- **Frontières de modules** : un module n'importe jamais en profondeur dans un autre.
- Convention de commit : rien n'est committé sans demande explicite de l'utilisateur.
  **Commit initial `475fbbb` sur `master` (socle complet). Aucun dépôt distant configuré
  à ce jour — `git push` échouera tant qu'un `origin` n'est pas ajouté.**
  Les commits suivants se font sur une branche dédiée, pas sur `master`.

### Façon de travailler attendue (demandée explicitement)

L'utilisateur veut **comprendre le code au fur et à mesure**, au niveau **« décisions et
pièges »** : annoncer l'intention et le raisonnement **avant** d'écrire, expliquer les
alternatives écartées et les pièges du domaine médical, **sans** paraphraser le code ligne à
ligne ni expliquer les mécanismes de la stack. Livrer par tranches compréhensibles plutôt
qu'en gros blocs. Le tableau de bord `docs/tableau-de-bord.html` est republié à la **même URL**
à chaque étape.

---

## 7. Arbitrages en attente — ce sont des décisions politiques, pas techniques

Ces constantes sont isolées et commentées. Elles devraient être validées par la tutelle,
pas par un développeur :

| Constante | Valeur | Où |
|---|---|---|
| Péremption du cache de consentement | **7 jours** | `care-context.service.ts` |
| Seuil de rapprochement automatique | **18** | `libs/mpi-matching/src/matching.ts` |
| Seuil de revue manuelle | **8** | idem |
| Tolérance d'horloge des jetons | **30 s** | `libs/security/src/token.ts` |
| **Fenêtre d'accès post-sortie** | **30 jours** | table `access_policy_setting` (en base, pas en dur) |
| **Blocage d'une prescription** | criticité `high` uniquement | `libs/clinical-safety` |
| **Réactions croisées** | **aucune validée** | table `allergy_cross_reactivity` |

**Décision de conception liée :** clore une venue fait basculer l'accès du praticien de
« prise en charge en cours » vers la fenêtre post-sortie. Sans cette fenêtre, les équipes
cesseraient de clore les venues pour garder l'accès — et l'hôpital perdrait la vision de
ses lits occupés EN PLUS de sa traçabilité. Une règle qu'on contourne est pire qu'absente.

**⚠ À FAIRE VALIDER PAR UN PHARMACIEN.** La table `allergy_cross_reactivity` est un point
de départ technique, pas une base de connaissance pharmacologique. `validated_by` est NULL
sur toutes ses lignes, et le code en tient compte : **une règle non validée alerte, elle ne
bloque jamais**. Bloquer une prescription sur une base que personne n'a relue ferait porter
au médecin une décision dont le système ne répond pas. Ne pas présenter ce dispositif comme
une aide à la décision clinique certifiée.

**Décision de conception liée :** quand le consentement est inconnu ou périmé, l'accès est
**accordé mais marqué dégradé** dans l'audit. Refuser un soin sur une panne réseau est le pire
des trois comportements possibles. Ce compromis est documenté dans `003_consent_cache.sql`.

---

## 8. Suite logique

1. **Faire valider les réactions croisées** par un pharmacien, puis passer `validated_by` —
   c'est ce qui permettra aux croisements de bloquer, pas seulement d'alerter.
   Ensuite : interactions médicamenteuses, posologie, adaptation à la fonction rénale.
2. **Authentification mutuelle entre nœuds.** `organization.cert_thumbprint`
   attend depuis la migration 002. Aujourd'hui la racine de confiance d'un
   appel de nœud à nœud est la seule signature du jeton national : suffisant
   en développement, insuffisant sur un réseau ouvert.
3. **Revue des bris de glace.** Ils sont tracés, indexés, et rendus au patient
   dans son relevé — mais rien ne les met sous les yeux de quelqu'un. Un
   dispositif dont la contrepartie est « ce sera revu » doit avoir un endroit
   où cette revue a lieu, sinon la promesse est fausse.
4. **Frontend Angular** (PWA, consultation hors ligne).

> Rappel de séquencement, délibéré : le partage inter-établissement arrive en **phase 3**.
> Un système national qui ne rend d'abord aucun service localement n'est jamais adopté
> par les soignants — et sans adoption, l'index national reste vide.
