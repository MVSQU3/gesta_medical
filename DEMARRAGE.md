# Démarrer l'application

De zéro à un serveur qui répond, en cinq étapes. Comptez cinq minutes.

> Machine de développement actuelle : Windows, PostgreSQL 18 installé **hors PATH**,
> pas de Docker. Les commandes ci-dessous en tiennent compte.

> **Quel terminal ?** Les deux marchent, mais pas avec la même syntaxe. Chaque étape
> qui diffère est donnée dans les deux. Si vous hésitez, prenez **PowerShell** : c'est
> celui qui s'ouvre par défaut sur cette machine.

---

## 0. Prérequis

| Outil | Version | Vérifier |
|---|---|---|
| Node | ≥ 20 (24 recommandé) | `node -v` |
| PostgreSQL | 18 | `psql --version` |
| npm | ≥ 10 | `npm -v` |

**PostgreSQL n'est pas dans le PATH sur cette machine.** À faire dans chaque terminal :

PowerShell :

```powershell
$env:Path = "C:\Program Files\PostgreSQL\18\bin;" + $env:Path
```

Git Bash :

```bash
export PATH="/c/Program Files/PostgreSQL/18/bin:$PATH"
```

Pour l'ajouter définitivement (session utilisateur, sans droits administrateur) :

```bash
powershell -NoProfile -Command "[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';C:\Program Files\PostgreSQL\18\bin', 'User')"
```

---

## 1. Installer les dépendances

```bash
npm install
```

---

## 2. Créer les bases (une seule fois)

Avec le compte superutilisateur — il vous demandera **votre** mot de passe `postgres` :

```bash
psql -U postgres -h localhost -c "CREATE ROLE dmpn LOGIN PASSWORD 'dmpn_dev_only';" -c "CREATE DATABASE dmpn_hospital OWNER dmpn;" -c "CREATE DATABASE dmpn_national OWNER dmpn;"
```

**Deux bases séparées, volontairement.** C'est la séparation fédérée traduite en
infrastructure : le nœud hospitalier et l'index national ne doivent *jamais* pouvoir
faire une jointure entre le clinique et l'identité. Si c'est physiquement possible,
quelqu'un finira par le faire.

---

## 3. Appliquer les migrations

Le mot de passe de la base est fourni par l'environnement chargé à l'étape 4. Si vous
migrez avant, posez-le à la main — PowerShell : `$env:PGPASSWORD = "dmpn_dev_only"`,
Git Bash : `export PGPASSWORD=dmpn_dev_only`.

```bash
npm run db:migrate
```

Puis vérifier que les contraintes **mordent** réellement :

```bash
npm run db:verify
```

Ce script ne vérifie pas que les tables existent : il vérifie qu'une donnée clinique
ne peut pas être supprimée, que l'audit résiste à une réécriture, qu'un lit ne peut pas
être attribué deux fois, qu'une pièce d'identité ne peut pas désigner deux patients.

---

## 4. Générer les clés de développement

```bash
npm run dev:keys
```

Cette commande écrit trois fichiers, tous gitignorés :

| Fichier | Rôle |
|---|---|
| `.dev-keys.json` | la paire de clés ; `npm run dev:token` y prend la clé **privée** pour signer |
| `.dev-env.sh` | l'environnement pour **Git Bash** (clé publique, émetteur, destinataire, `PGPASSWORD`) |
| `.dev-env.ps1` | le même, pour **PowerShell** |

Les deux fichiers d'environnement sont **régénérés à chaque fois**, jamais tenus à la
main. C'est délibéré : ils contiennent la clé publique dérivée de la clé privée. Tant
qu'ils étaient édités à la main, régénérer les clés laissait derrière une clé publique
périmée — et le serveur rejetait alors **tous** les jetons par un `401` dont rien
n'indiquait la cause.

Corollaire : **relancer `npm run dev:keys` invalide tous les jetons déjà émis.** Si vos
requêtes Postman se mettent brutalement à répondre `401`, c'est la première chose à
regarder — il suffit de redemander un jeton.

**Il n'existe aucun mode qui désactive l'authentification.** En développement on signe
avec une clé locale, mais la signature, l'émetteur, le destinataire et l'expiration
restent tous vérifiés. Un drapeau « désactiver l'auth en dev » finit invariablement
activé en production.

---

## 5. Lancer le serveur

Il faut **charger l'environnement dans le terminal, puis lancer** — les deux dans la
même fenêtre, car les variables ne survivent pas d'un terminal à l'autre.

PowerShell (le point isolé en tête est indispensable : il exécute le fichier *dans*
la session courante ; sans lui les variables disparaissent avec le sous-processus) :

```powershell
. ./.dev-env.ps1 ; npm run hospital
```

Git Bash :

```bash
source .dev-env.sh && npm run hospital
```

Le serveur écoute sur **http://localhost:3000**. La première commande compile les
bibliothèques avant de démarrer : comptez une trentaine de secondes, c'est normal.

**Laissez ce terminal ouvert** — c'est le serveur. Tout le reste (jetons, vérifications,
Postman) se fait dans une **seconde** fenêtre, où il faut recharger l'environnement de
la même façon.

| Base | Contenu |
|---|---|
| `/fhir/*` | Ressources cliniques FHIR |
| `/fhir/metadata` | Capacités du serveur — **seule route publique** |
| `/admission/*` | Guichet : admission, recherche, file NPI |
| `/parcours/*` | Venues, lits, sortie, frise du patient |
| `/prescriptions/*` | Ordonnances, avec contrôle d'allergie |

Test rapide :

```bash
curl http://localhost:3000/fhir/metadata
```

### L'index national, en plus

Le nœud hospitalier fonctionne seul — c'est tout l'intérêt de l'architecture fédérée.
L'index national n'est nécessaire que pour attribuer des NPI et rapprocher les identités
entre établissements. Dans une **troisième** fenêtre :

```bash
. ./.dev-env.ps1 ; npm run national
```

Il écoute sur **http://localhost:3100** et utilise la base `dmpn_national`.

| Base | Contenu |
|---|---|
| `/identity/resolve` | Attribue ou retrouve un NPI à partir de traits d'identité |
| `/identity/:npi` | Traits courants — **jamais de donnée clinique** |
| `/identitovigilance` | File des doublons suspectés, fusion, rejet, défusion |

**La console d'identitovigilance s'ouvre sur http://localhost:3100/** — servie par
l'application elle-même, sans étape de construction. Collez-y un jeton obtenu par
`npm run dev:token -- --role identity-officer --org CHU-COCODY`. Le jeton n'est
gardé qu'en mémoire : il disparaît au rechargement, ce qui est voulu sur un poste
partagé.

**Un établissement doit être enrôlé dans l'annuaire national** pour l'interroger. Les
trois établissements de démonstration viennent de `seed_reference.sql` ; un jeton
portant un autre `--org` sera refusé, avec un message qui le dit.

### Activer la synchronisation

Le nœud hospitalier publie ses pointeurs au national seulement si on le lui dit.
Dans le terminal du **nœud**, avant `npm run hospital` :

```powershell
$env:DMPN_NATIONAL_URL = "http://localhost:3100"
$env:DMPN_NODE_TOKEN = (npm run -s dev:token -- --role node-publisher --org CHU-COCODY)
```

Sans ces deux variables, le nœud démarre normalement, le dit dans son journal, et
l'outbox s'accumule sans être publiée. **C'est un mode de fonctionnement valide** :
un nœud doit pouvoir tourner isolé, c'est la promesse de l'architecture fédérée.

### Activer le partage inter-établissement

Deux variables de plus, dans le même terminal :

```powershell
$env:DMPN_ORG_ID = "CHU-COCODY"
$env:DMPN_REQUESTER_TOKEN = (npm run -s dev:token -- --role node-requester --org CHU-COCODY)
```

`DMPN_ORG_ID` est le nom sous lequel cet établissement est enrôlé à l'annuaire
national. Sans lui le nœud démarre, le dit, et les documents qu'il communique
arrivent chez le confrère sous le nom `etablissement-non-configure`.

`DMPN_REQUESTER_TOKEN` habilite le nœud à **demander** des documents à ses
confrères. Sans lui, le registre reste consultable : on voit où sont les
dossiers, on ne peut pas aller les chercher.

> Pour éprouver la boucle complète sur une seule machine, `db:verify:partage`
> fait temporairement pointer l'annuaire vers `localhost` et le remet en état.
> Ajouter `DMPN_REQUESTER_TOKEN_PRESENT=1` pour activer cette partie.

---

## Obtenir un jeton d'accès

Toute route clinique exige un jeton vérifié.

```bash
npm run dev:token                                    # médecin, 8 h
npm run dev:token -- --role admin-clerk              # agent d'accueil
npm run dev:token -- --practitioner pr-etranger      # un autre praticien
npm run dev:token -- --role nurse --expires 30d
```

Le jeton part sur la sortie standard, le reste sur l'erreur standard — donc :

```bash
TOKEN=$(npm run -s dev:token)
curl -H "Authorization: Bearer $TOKEN" "http://localhost:3000/fhir/Observation?patient=..."
```

---

## Tester avec Postman

1. Importer `infra/dev/DMPN.postman_collection.json`
2. Renseigner trois variables de la collection :

| Variable | Commande |
|---|---|
| `token` | `npm run dev:token` |
| `tokenGuichet` | `npm run dev:token -- --role admin-clerk` |
| `tokenAutreMedecin` | `npm run dev:token -- --practitioner pr-etranger` |

3. Lancer les dossiers **dans l'ordre** : chaque requête enregistre ce dont la suivante
   a besoin (identifiant patient, venue, observation).

La collection raconte un parcours complet, dossier par dossier :

| Dossier | Ce qu'il montre |
|---|---|
| **0 — Découverte** | Ce que le serveur annonce, et ce qu'il refuse sans jeton |
| **1 — Guichet** | Admission d'un patient sans papiers, détection de doublon, file NPI |
| **2 — Parcours de soin** | Prise en charge, constante, amendement, historique |
| **2 bis — Venue, lit, sortie** | Venue, attribution de lit, sortie, frise du patient |
| **3 — Prescription et contrôle d'allergie** | Le module le plus sensible — 11 requêtes |
| **4 — Ce que le serveur REFUSE** | Une série de refus **volontaires**, chacun expliqué |

Le dossier 3 se lit comme une démonstration, pas comme une liste d'appels : statut
allergique inconnu avant tout enregistrement, alerte bloquante sur l'amoxicilline,
**absence d'alerte sur l'azithromycine** — l'alternative sûre —, croisement avec les
céphalosporines signalé mais non bloquant, puis passage outre justifié et tracé.

Chaque requête porte dans sa description la décision de conception qu'elle illustre et
l'alternative écartée. Les tests Postman sont réellement assertifs : **25 assertions
sur le seul dossier 3**, rejouées contre un serveur réel avant livraison.

**Ordre imposé, et ce n'est pas un défaut :** une lecture clinique renvoie `403` tant
qu'aucune prise en charge n'est ouverte. C'est le comportement attendu — un rôle
« médecin » ne donne pas accès au dossier d'un patient qu'on ne soigne pas.

---

## Tout vérifier d'un coup

Serveur démarré, dans un autre terminal :

```bash
export PGPASSWORD=dmpn_dev_only && npm run verify
```

Enchaîne les onze suites — 398 vérifications, toutes exécutées :

| Suite | Contenu |
|---|---|
| `npm run test` | 84 tests TypeScript (attaques JWT, injections SQL, contrôle d'allergie) |
| `db:verify` | 19 garanties SQL comportementales |
| `db:verify:drift` | Cohérence entre le schéma SQL et sa description Drizzle |
| `db:verify:api` | 19 vérifications de l'API FHIR |
| `db:verify:access` | 20 vérifications du contrôle d'accès |
| `db:verify:admission` | 29 vérifications du guichet |
| `db:verify:parcours` | 28 vérifications du parcours de soin |
| `db:verify:prescription` | 30 vérifications du contrôle d'allergie |
| `db:verify:national-index` | 60 vérifications de l'index national et de l'identitovigilance |
| `db:verify:sync` | 22 vérifications de la synchronisation (les DEUX serveurs) |
| `db:verify:partage` | 48 vérifications du partage inter-établissement |
| `db:verify:releve` | 38 vérifications du relevé d'accès |

Les scripts sont rejouables : ils nettoient les données qu'ils créent.

---

## En cas de problème

| Symptôme | Cause probable |
|---|---|
| `psql: command not found` | PATH — voir §0 |
| `fe_sendauth: no password supplied` | `export PGPASSWORD=dmpn_dev_only` oublié |
| `DMPN_ISSUER et DMPN_AUDIENCE sont obligatoires` | Environnement non chargé dans **ce** terminal — voir §5 |
| `source : terme non reconnu` | Vous êtes dans PowerShell : `. ./.dev-env.ps1` |
| `.dev-env.ps1 n'existe pas` | `npm run dev:keys` d'abord |
| `401` partout | Jeton absent, expiré, ou clés régénérées depuis — `npm run dev:keys` invalide **tous** les jetons antérieurs |
| `403` sur une lecture clinique | Normal : aucune prise en charge ouverte pour ce praticien |
| `Cannot find module '@dmpn/…'` | `npm run build:libs` avant l'app — voir CLAUDE.md §5.2 |
| Le port 3000 est occupé | `PORT=3001 npm run hospital` |

Pour repartir d'une base propre (les données de test seulement, pas le schéma) :

```bash
psql -U dmpn -h localhost -d dmpn_hospital -c "SELECT dmpn_reset_transient();"
```

Cette fonction vide les données transitoires **en préservant les tables de référence**
(formulaire médicamenteux, motifs de sortie, règles de réaction croisée, paramètres
d'accès). Elle lit la liste dans le registre `reference_table` : aucune liste
d'exceptions n'est écrite en dur, donc rien à mettre à jour en ajoutant une table.

Elle utilise `TRUNCATE` et non `DELETE` : les données cliniques sont protégées par des
`RULE` qui neutralisent `DELETE`. C'est voulu — et c'est pourquoi le rôle applicatif ne
doit pas disposer de `TRUNCATE` en production.

---

## Ce qui ne se lance pas encore

- **L'identitovigilance** : l'index national OUVRE des revues de doublon, mais
  aucune route ne permet encore de les résoudre (fusionner, rejeter, défusionner).
  Le SQL sait le faire, pas encore l'API.
- **Frontend Angular** : rien n'est commencé.
- **Keycloak** : prévu en production (`DMPN_JWKS_URI`). En développement, la clé locale
  suffit et la vérification reste complète.
- **Docker** : `infra/docker-compose.yml` existe, mais Docker n'est pas installé sur
  cette machine. Les instructions ci-dessus utilisent PostgreSQL en natif.
