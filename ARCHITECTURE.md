# Architecture — Dossier Médical Partagé National (DMPN)

> Système national de dossier médical partagé pour hôpitaux publics.
> Backend NestJS · Frontend Angular · PostgreSQL · HL7 FHIR R4.

---

## 1. Les trois décisions structurantes

| Décision                 | Choix                                   | Pourquoi                                                                                                                                                           |
| ------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Topologie**            | Fédérée + index national                | Les données cliniques restent dans l'établissement producteur. Le national ne connaît que _qui_ a des données et _où_. Une panne nationale n'arrête aucun hôpital. |
| **Modèle de données**    | HL7 FHIR R4 natif                       | Le modèle du domaine _est_ FHIR. Aucune couche de traduction, interopérabilité immédiate avec laboratoires, imagerie et logiciels tiers.                           |
| **Découpage applicatif** | Monolithe modulaire (pas microservices) | Voir §6. C'est le choix qui protège le plus la maintenabilité au démarrage.                                                                                        |

Contexte de déploiement : **Afrique de l'Ouest** → connectivité intermittente, état civil incomplet.
Conséquence non négociable : **tout doit fonctionner hors-ligne**. La synchronisation est un
_détail d'infrastructure_, jamais une condition de fonctionnement.

---

## 2. Vue d'ensemble

```
        ┌──────────────────────────────────────────────────────┐
        │              SERVICES NATIONAUX (Cloud / DC)         │
        │                                                      │
        │   MPI         Registre       Consentement   Annuaire │
        │ (identité)   (index docs)      (droits)      (ES/PS) │
        │                                                      │
        │           Audit national (chaîne de hachage)         │
        │                                                      │
        │   /!\  AUCUNE donnée clinique n'est stockée ici.     │
        └───────────────▲──────────────────────▲───────────────┘
                        │ métadonnées          │ métadonnées
                        │ (async, outbox)      │
        ┌───────────────┴──────┐      ┌────────┴─────────────┐
        │  CHU de Cocody  │      │  CHU de Bouaké     │
        │ ┌──────────────────┐ │      │ ┌──────────────────┐ │
        │ │  hospital-node   │ │◄────►│ │  hospital-node   │ │
        │ │  NestJS + PG     │ │ FHIR │ │  NestJS + PG     │ │
        │ │  Serveur FHIR    │ │  P2P │ │  Serveur FHIR    │ │
        │ └────────▲─────────┘ │      │ └──────────────────┘ │
        │          │           │      │                      │
        │   Angular PWA (LAN)  │      │   Angular PWA (LAN)  │
        └──────────────────────┘      └──────────────────────┘
```

**Règle d'or :** la donnée clinique ne quitte l'établissement que sur requête explicite,
autorisée par un consentement vérifié, et chaque accès est tracé des deux côtés.

---

## 3. Les deux applications backend

### 3.1 `hospital-node` — déployé dans chaque établissement

Serveur FHIR R4 complet. Source de vérité des données produites localement.
Autonome : fonctionne indéfiniment sans réseau national.

| Module      | Responsabilité                                                  |
| ----------- | --------------------------------------------------------------- |
| `fhir`      | CRUD et recherche FHIR sur les ressources cliniques             |
| `encounter` | Parcours de soin : admission, consultation, sortie              |
| `identity`  | Patients locaux, réconciliation avec le NPI national            |
| `sync`      | Outbox vers l'index national, récupération de dossiers distants |
| `audit`     | Journal local inaltérable                                       |
| `admin`     | Utilisateurs, services, lits, paramétrage établissement         |

### 3.2 `national-index` — services nationaux

Ne contient **aucune** donnée clinique. Uniquement de l'identité et des pointeurs.

| Module      | Responsabilité                                                                              |
| ----------- | ------------------------------------------------------------------------------------------- |
| `mpi`       | Master Patient Index : NPI, matching probabiliste, fusion / défusion                        |
| `registry`  | Index des `DocumentReference` : « le patient X a un compte-rendu du 12/03 au CHU de Cocody » |
| `consent`   | Consentements et oppositions du patient                                                     |
| `directory` | Annuaire des établissements (`Organization`) et professionnels (`Practitioner`)             |
| `audit`     | Agrégation nationale des accès                                                              |

---

## 4. Le suivi « toute une vie » : l'identifiant patient

C'est le point qui fait vivre ou mourir le projet.

### 4.1 Le NPI (Numéro Patient d'Identification)

- Généré par le MPI national, **immuable**, indépendant de toute pièce d'identité.
- Un patient sans carte d'identité ni acte de naissance doit pouvoir en obtenir un.
- Les identifiants locaux (numéro de dossier hôpital) subsistent, comme
  `Patient.identifier` supplémentaires rattachés au NPI.

```
Patient (national)
  └── NPI: CI-2f8a-9c21-4e07-b3d5          ← immuable, à vie
      ├── identifier: CHU-COCODY / 445102     (dossier local)
      ├── identifier: CHU-BOUAKE   / A-88231   (dossier local)
      └── identifier: CNI       / B0451227  (pièce d'identité, optionnelle)
```

### 4.2 Matching probabiliste

L'état civil étant incomplet, aucune clé exacte n'est fiable. On calcule un score
pondéré (Fellegi-Sunter simplifié) sur : nom phonétique, prénom, date de naissance
(avec tolérance), sexe, lieu de naissance, nom de la mère, téléphone.

| Score                 | Décision                                                    |
| --------------------- | ----------------------------------------------------------- |
| ≥ seuil haut          | Rapprochement automatique                                   |
| Entre les deux seuils | **File de revue manuelle** par un agent d'identitovigilance |
| < seuil bas           | Nouveau patient                                             |

> **Jamais de fusion automatique irréversible.** Toute fusion est un lien
> (`Patient.link`) réversible, jamais une suppression. Une défusion mal gérée
> corrompt un dossier médical à vie.

### 4.3 Biométrie (phase 2)

Empreinte digitale comme identifiant de secours, stockée en **gabarit chiffré**
(jamais l'image). Extension du MPI, pas un prérequis.

---

## 5. Persistance : FHIR sur PostgreSQL

Le piège classique est de créer 150 tables relationnelles, une par ressource FHIR.
Ingérable. L'approche retenue (celle de HAPI FHIR et Firely) :

**Corps de la ressource en JSONB, colonnes générées indexées pour la recherche.**

```sql
CREATE TABLE fhir_resource (
  id            uuid PRIMARY KEY,
  resource_type text NOT NULL,
  version_id    int  NOT NULL DEFAULT 1,
  last_updated  timestamptz NOT NULL DEFAULT now(),
  deleted       boolean NOT NULL DEFAULT false,
  content       jsonb NOT NULL,

  -- Paramètres de recherche FHIR extraits, indexés, toujours cohérents
  patient_ref   text GENERATED ALWAYS AS
                  (content #>> '{subject,reference}') STORED,
  clinical_date timestamptz GENERATED ALWAYS AS
                  ((content ->> 'effectiveDateTime')::timestamptz) STORED
);

CREATE INDEX ON fhir_resource (resource_type, patient_ref, clinical_date DESC);
CREATE INDEX ON fhir_resource USING gin (content jsonb_path_ops);
```

**Avantages :**

- Ajouter une ressource FHIR = zéro migration de schéma.
- Les colonnes générées ne peuvent pas désynchroniser du contenu (contrairement à des triggers).
- Historique de version natif via une table `fhir_resource_history` en append-only.

**Performance :** l'index composite `(resource_type, patient_ref, clinical_date)` couvre
l'écrasante majorité des requêtes réelles — « donne-moi les constantes de ce patient
sur six mois ».

### 5.1 Append-only : la propriété qui simplifie tout

Une donnée clinique n'est **jamais modifiée ni supprimée**. Une observation erronée est
_amendée_ (`status: entered-in-error` + nouvelle ressource). Une prescription est
_annulée_, pas effacée.

Conséquence majeure : **la synchronisation entre établissements n'a aucun conflit
d'écriture.** Pas besoin de CRDT ni de résolution de conflit — on fusionne des flux
d'événements immuables. C'est ce qui rend le mode hors-ligne réellement simple.

---

## 6. Pourquoi un monolithe modulaire, et pas des microservices

C'est la question qui décide de la maintenabilité du projet à trois ans.

|                                   | Microservices                             | Monolithe modulaire       |
| --------------------------------- | ----------------------------------------- | ------------------------- |
| Transaction sur plusieurs entités | Saga distribuée, compensation             | `BEGIN; … COMMIT;`        |
| Refactorer une frontière          | Migration multi-dépôts, versionnage d'API | Un `git mv`               |
| Déboguer un accès refusé          | Corréler cinq journaux                    | Une pile d'appels         |
| Déployer dans un hôpital          | Orchestrateur, service mesh               | Un conteneur + PostgreSQL |

Un hôpital public régional n'aura ni équipe Kubernetes ni astreinte SRE.
`hospital-node` **doit** être déployable en une commande sur un serveur unique.

Les frontières sont donc **logiques, pas réseau** — mais elles sont réelles et vérifiées :

```
apps/hospital-node/src/modules/
  fhir/        ← ne dépend d'aucun autre module métier
  encounter/   ← dépend de fhir
  identity/    ← dépend de fhir
  sync/        ← dépend de fhir, identity
  audit/       ← ne dépend d'aucun autre
```

**Règle appliquée par le linter** (`eslint-plugin-boundaries`) : un module n'importe jamais
en profondeur depuis `../autreModule/` — uniquement via son `index.ts` public.
Le jour où un module doit devenir un service séparé, l'extraction est mécanique.

---

## 7. Sécurité et confidentialité

### 7.1 Authentification

OIDC via **Keycloak** auto-hébergé. Un realm national, fédéré par établissement.
Les jetons portent l'identité du praticien, son établissement, ses rôles et le
contexte de la session de soin.

### 7.2 Autorisation : ABAC, pas RBAC

« Médecin » ne suffit pas. La vraie question est : _ce médecin a-t-il une relation
de soin en cours avec ce patient, et le patient l'autorise-t-il ?_

Chaque accès à une donnée clinique évalue quatre attributs :

1. Le praticien a-t-il un rôle habilitant ? _(rôle)_
2. Existe-t-il un `Encounter` actif liant praticien et patient ? _(relation de soin)_
3. Le patient s'est-il opposé au partage ? _(consentement)_
4. La donnée est-elle sensible (VIH, psychiatrie, IVG) ? _(cloisonnement renforcé)_

### 7.3 Bris de glace (_break-the-glass_)

Un patient inconscient aux urgences n'a rien consenti. Un refus d'accès le tuerait.
Un praticien peut donc forcer l'accès, avec :

- une justification obligatoire saisie ;
- une alerte temps réel au responsable sécurité ;
- une notification au patient ;
- une trace indélébile et une revue systématique a posteriori.

**Ne jamais construire un système médical sans bris de glace.** Sinon les équipes
se partageront les mots de passe, et toute la traçabilité s'effondrera.

### 7.4 Audit inaltérable

Chaque entrée d'audit contient le hachage de la précédente (chaîne de hachage).
Toute suppression ou modification a posteriori devient détectable.

---

## 8. Mode hors-ligne et synchronisation

### 8.1 Pattern Outbox

L'écriture clinique et son événement de synchronisation sont commis dans la **même
transaction PostgreSQL**. Aucun message ne peut être perdu ; aucun message ne peut
décrire une donnée qui n'existe pas.

```
BEGIN;
  INSERT INTO fhir_resource (...);   -- la donnée
  INSERT INTO sync_outbox   (...);   -- l'intention de publier
COMMIT;
             │
             ▼  (plus tard, quand le réseau revient)
   Publieur ──► index national ──► entrée marquée traitée
```

### 8.2 Ce qui est synchronisé

Vers le national : **uniquement des métadonnées** — « le patient NPI-X possède un
compte-rendu d'hospitalisation daté du 12/03, détenu par CHU-COCODY ».
Jamais le contenu clinique.

### 8.3 Frontend

Angular en **PWA** avec IndexedDB : le dossier des patients hospitalisés reste
consultable même si le serveur de l'hôpital devient injoignable.

---

## 9. Structure du dépôt

```
gesta_medical/
├── apps/
│   ├── hospital-node/    NestJS — déployé par établissement
│   ├── national-index/   NestJS — services nationaux
│   └── web/              Angular PWA
├── libs/
│   ├── fhir-domain/      Types et validation des ressources FHIR
│   ├── contracts/        DTOs partagés backend ↔ frontend
│   ├── security/         Authentification, ABAC, consentement
│   └── sync/             Outbox, publication, réconciliation
├── infra/                docker-compose, migrations, déploiement
└── docs/adr/             Décisions d'architecture (ADR)
```

`libs/contracts` est partagé entre NestJS et Angular : **un seul type pour un seul
concept**, sur toute la pile. Le compilateur devient le garde-fou du contrat d'API.

---

## 10. Feuille de route

| Phase                       | Contenu                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| **1 — Socle établissement** | Serveur FHIR, identité locale, admission / consultation / sortie, audit. Aucun réseau national requis. |
| **2 — Identité nationale**  | MPI, NPI, matching probabiliste, file d'identitovigilance.                                             |
| **3 — Partage**             | Registre national, consentement, requête inter-établissement, bris de glace.                           |
| **4 — Écosystème**          | Laboratoires (HL7 v2 → FHIR), imagerie (DICOM), pharmacie, portail patient.                            |

> Le partage inter-établissement arrive en phase 3, pas en phase 1. Un système national
> qui ne rend d'abord aucun service localement ne sera jamais adopté par les soignants —
> et sans adoption, l'index national reste vide.
