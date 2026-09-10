# Démarrer l'application

De zéro à un serveur qui répond, en cinq étapes. Comptez cinq minutes.

> Machine de développement actuelle : Windows, PostgreSQL 18 installé **hors PATH**,
> pas de Docker. Les commandes ci-dessous en tiennent compte.

---

## 0. Prérequis

| Outil | Version | Vérifier |
|---|---|---|
| Node | ≥ 20 (24 recommandé) | `node -v` |
| PostgreSQL | 18 | `psql --version` |
| npm | ≥ 10 | `npm -v` |

**PostgreSQL n'est pas dans le PATH sur cette machine.** À faire dans chaque terminal :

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

```bash
export PGPASSWORD=dmpn_dev_only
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

Crée `.dev-keys.json` et `.dev-env.sh` (tous deux gitignorés).

**Il n'existe aucun mode qui désactive l'authentification.** En développement on signe
avec une clé locale, mais la signature, l'émetteur, le destinataire et l'expiration
restent tous vérifiés. Un drapeau « désactiver l'auth en dev » finit invariablement
activé en production.

---

## 5. Lancer le serveur

```bash
source .dev-env.sh && export PGPASSWORD=dmpn_dev_only && npm run hospital
```

Le serveur écoute sur **http://localhost:3000**.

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

La collection raconte un parcours complet : admission d'un patient sans papiers,
détection de doublon, ouverture d'une prise en charge, enregistrement d'une constante,
amendement — puis une série de refus **volontaires** (requête non bornée, paramètre non
supporté, praticien sans relation de soin, bris de glace sans justification) avec
l'explication de chacun.

**Ordre imposé, et ce n'est pas un défaut :** une lecture clinique renvoie `403` tant
qu'aucune prise en charge n'est ouverte. C'est le comportement attendu — un rôle
« médecin » ne donne pas accès au dossier d'un patient qu'on ne soigne pas.

---

## Tout vérifier d'un coup

Serveur démarré, dans un autre terminal :

```bash
export PGPASSWORD=dmpn_dev_only && npm run verify
```

Enchaîne les sept suites — 228 vérifications, toutes exécutées :

| Suite | Contenu |
|---|---|
| `npm run test` | 84 tests TypeScript (attaques JWT, injections SQL, contrôle d'allergie) |
| `db:verify` | 19 garanties SQL comportementales |
| `db:verify:drift` | Cohérence entre le schéma SQL et sa description Drizzle |
| `db:verify:api` | 19 vérifications de l'API FHIR |
| `db:verify:access` | 20 vérifications du contrôle d'accès |
| `db:verify:admission` | 29 vérifications du guichet |
| `db:verify:parcours` | 28 vérifications du parcours de soin |
| `db:verify:prescription` | 29 vérifications du contrôle d'allergie |

Les scripts sont rejouables : ils nettoient les données qu'ils créent.

---

## En cas de problème

| Symptôme | Cause probable |
|---|---|
| `psql: command not found` | PATH — voir §0 |
| `fe_sendauth: no password supplied` | `export PGPASSWORD=dmpn_dev_only` oublié |
| `DMPN_ISSUER et DMPN_AUDIENCE sont obligatoires` | `source .dev-env.sh` oublié |
| `401` partout | Jeton absent, expiré, ou clés régénérées depuis (`npm run dev:keys` invalide les anciens jetons) |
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

- **`national-index`** : le schéma et le moteur de rapprochement existent, l'application non.
- **Frontend Angular** : rien n'est commencé.
- **Keycloak** : prévu en production (`DMPN_JWKS_URI`). En développement, la clé locale
  suffit et la vérification reste complète.
- **Docker** : `infra/docker-compose.yml` existe, mais Docker n'est pas installé sur
  cette machine. Les instructions ci-dessus utilisent PostgreSQL en natif.
