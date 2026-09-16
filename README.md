# DMPN — Dossier Médical Partagé National

> 🚀 **Pour lancer l'application** : [DEMARRAGE.md](DEMARRAGE.md) — cinq étapes, cinq minutes.
> 🧭 **Nouvelle session de travail ?** Lire [CLAUDE.md](CLAUDE.md) : décisions verrouillées,
> environnement local, et surtout les pièges déjà payés.
> 📮 **Tester à la main** : importer `infra/dev/DMPN.postman_collection.json` dans Postman.

Socle d'un système national de dossier médical pour hôpitaux publics.
Architecture **fédérée** : les données cliniques restent dans l'établissement
producteur, un index national ne connaît que *qui* a des données et *où*.

- **Backend** : NestJS · PostgreSQL · Drizzle · HL7 FHIR R4
- **Frontend** : Angular (PWA, consultation hors-ligne)
- **Contexte** : Afrique de l'Ouest — connectivité intermittente, état civil incomplet

Deux documents de référence :

- 📐 **[ARCHITECTURE.md](ARCHITECTURE.md)** — décisions structurantes, topologie,
  sécurité, feuille de route.
- 🗃️ **[docs/DATA-MODEL.md](docs/DATA-MODEL.md)** — modèle de données complet :
  les 32 tables, le catalogue des ressources FHIR, les terminologies, et le
  cycle de vie du NPI.

---

## État actuel

Le nœud hospitalier est fonctionnel de bout en bout : admission, parcours de soin,
prescription avec contrôle d'allergie. L'index national et le frontend Angular
restent à écrire.

| Composant | Fichier | État |
|---|---|---|
| Schéma hospitalier (FHIR, outbox, audit, lits) | [`infra/migrations/hospital/`](infra/migrations/hospital/) | ✅ 7 garanties vérifiées |
| Schéma national (MPI, registre, consentement) | [`infra/migrations/national/`](infra/migrations/national/) | ✅ 12 garanties vérifiées |
| Moteur de rapprochement MPI | [`apps/national-index/src/mpi/matching.ts`](apps/national-index/src/mpi/matching.ts) | ✅ 7 tests |
| Politique d'accès ABAC + bris de glace | [`libs/security/src/access-policy.ts`](libs/security/src/access-policy.ts) | ✅ 9 tests |
| Contrats d'identité | [`libs/contracts/src/identity.ts`](libs/contracts/src/identity.ts) | ✅ |
| Module FHIR (CRUD, recherche, historique) | [`apps/hospital-node/src/modules/fhir/`](apps/hospital-node/src/modules/fhir/) | ✅ 19 vérifs API |
| Validation de recherche FHIR | [`libs/fhir-domain/src/query-builder.ts`](libs/fhir-domain/src/query-builder.ts) | ✅ 16 tests |
| Traduction plan → Drizzle | [`apps/hospital-node/src/modules/fhir/search-plan.ts`](apps/hospital-node/src/modules/fhir/search-plan.ts) | ✅ 9 tests |
| Schéma typé Drizzle | [`apps/hospital-node/src/db/schema.ts`](apps/hospital-node/src/db/schema.ts) | ✅ contrôle de dérive |
| Vérification JWT / OIDC | [`libs/security/src/token.ts`](libs/security/src/token.ts) | ✅ 13 tests |
| Garde ABAC + bris de glace | [`apps/hospital-node/src/modules/access/`](apps/hospital-node/src/modules/access/) | ✅ 20 vérifs |
| Audit à chaîne de hachage | [`apps/hospital-node/src/modules/audit/`](apps/hospital-node/src/modules/audit/) | ✅ 6 tests |
| Contrôle d'allergie (fonction pure) | [`libs/clinical-safety/`](libs/clinical-safety/) | ✅ 18 tests |
| Prescription + passage outre tracé | [`apps/hospital-node/src/modules/prescription/`](apps/hospital-node/src/modules/prescription/) | ✅ 29 vérifs |
| Module admission / identité locale | [`apps/hospital-node/src/modules/identity/`](apps/hospital-node/src/modules/identity/) | ✅ 29 vérifs |
| Moteur de rapprochement (partagé) | [`libs/mpi-matching/`](libs/mpi-matching/) | ✅ 7 tests |
| Parcours de soin (venue, lit, sortie, frise) | [`apps/hospital-node/src/modules/parcours/`](apps/hospital-node/src/modules/parcours/) | ✅ 28 vérifs |
| `national-index` (application) | `apps/national-index` | ⬜ à échafauder |
| Application Angular | `apps/web` | ⬜ à échafauder |

## Lancer les tests

Aucune installation requise — Node 24 exécute le TypeScript nativement.

```bash
node --test "libs/**/*.test.ts" "apps/**/*.test.ts"
```

## Base de données

Schéma **vérifié sur PostgreSQL 18** : 32 tables, et 287 vérifications exécutées
en tout (jamais déclaratives).

### Première installation

Une fois, avec un compte superutilisateur — crée un rôle de développement
non privilégié et les **deux bases séparées** (la séparation fédérée traduite
en infrastructure : aucune jointure possible entre le clinique et l'identité) :

```bash
psql -U postgres -h localhost -c "CREATE ROLE dmpn LOGIN PASSWORD 'dmpn_dev_only';" -c "CREATE DATABASE dmpn_hospital OWNER dmpn;" -c "CREATE DATABASE dmpn_national OWNER dmpn;"
```

### Migrations et vérification

`psql` doit être dans le PATH, et `PGPASSWORD=dmpn_dev_only` défini.

```bash
npm run db:migrate && npm run db:verify
```

`db:verify` ne vérifie pas que les tables existent — il vérifie que les
**contraintes mordent** : donnée clinique indestructible, audit inaltérable,
double réservation de lit impossible, chaîne de fusion d'identité résolue et
réversible, rejeu d'outbox idempotent. Les scripts sont rejouables à l'identique.

## Lancer le nœud hospitalier

Aucune route clinique n’est joignable sans jeton vérifié. En développement,
générez une paire de clés locale — la vérification reste complète (signature,
émetteur, destinataire, expiration), il n’existe aucun mode qui la désactive :

```bash
npm run dev:keys
```

```bash
source .dev-env.sh && PGPASSWORD=dmpn_dev_only npm run hospital
```

Le serveur écoute sur `http://localhost:3000`. La base FHIR est montée sous
`/fhir` (le guichet vit sous `/admission`). Ses capacités réelles sont
déclarées sur `/metadata` — et cette déclaration est générée depuis le même
registre que celui qui applique les filtres, donc elle ne peut pas mentir.

Vérification de l'API, serveur démarré (rejouable, ne laisse aucune donnée) :

```bash
PGPASSWORD=dmpn_dev_only npm run db:verify:api && PGPASSWORD=dmpn_dev_only npm run db:verify:access
```

### Alternative Docker

```bash
docker compose -f infra/docker-compose.yml up -d
```

## Structure

```
apps/
  hospital-node/    NestJS — déployé dans chaque établissement, autonome hors-ligne
  national-index/   NestJS — MPI, registre, consentement, annuaire (aucune donnée clinique)
  web/              Angular PWA
libs/
  contracts/        DTOs partagés backend ↔ frontend
  fhir-domain/      Types et validation des ressources FHIR
  clinical-safety/  Contrôle d'allergie (fonction pure)
  mpi-matching/     Rapprochement d'identité, partagé local et national
  security/         Authentification, ABAC, consentement, bris de glace
  sync/             Outbox, publication, réconciliation
infra/              Migrations SQL, docker-compose
docs/adr/           Décisions d'architecture
```

## Principes non négociables

0. **Le SQL est la source de vérité du schéma ; Drizzle le décrit.**
   `drizzle-kit` ne génère PAS le DDL : il ne sait pas exprimer nos `RULE`,
   triggers, contrainte `EXCLUDE` ni vue récursive, et les supprimerait en
   silence. `npm run db:verify:drift` détecte toute divergence entre les deux.
1. **Aucune donnée clinique dans l'index national.** Uniquement des pointeurs.
2. **Append-only.** Une donnée clinique n'est jamais modifiée ni supprimée —
   elle est amendée. C'est ce qui rend la synchronisation hors-ligne sans conflit.
3. **Le NPI est immuable et opaque.** Aucune signification encodée dedans.
4. **Jamais de fusion d'identité automatique irréversible.** Toute fusion est un
   lien réversible ; la zone grise part en revue humaine.
5. **Le bris de glace existe.** Sans lui, les équipes se partageront les mots de
   passe et la traçabilité s'effondrera.
