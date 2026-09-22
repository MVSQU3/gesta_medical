# Modèle de données

Ce document est la référence du modèle. Il répond à trois questions :
**qu'est-ce qui est stocké**, **où**, et **sous quelle forme**.

---

## 1. Le principe de découpage

Le système n'a pas *un* modèle mais **trois**, parce que trois natures de données
coexistent avec des besoins opposés.

| Nature | Exemples | Forme | Où | Pourquoi |
|---|---|---|---|---|
| **Clinique** | Observations, diagnostics, prescriptions, comptes-rendus | **FHIR / JSONB** | Établissement | Le schéma change sans cesse (nouveaux examens, protocoles). Un modèle rigide imposerait une migration par nouveauté clinique. |
| **Identité** | NPI, traits, fusions, identifiants | **Relationnel strict** | National | La forme ne change jamais, mais une incohérence est irréversible et dangereuse. Les contraintes valent plus que la souplesse. |
| **Organisation** | Utilisateurs, services, lits, annuaire | **Relationnel strict** | Local ou national | Données classiques de gestion, fortement contraintes, jamais cliniques. |

> Le réflexe habituel — tout mettre en relationnel — produit 150 tables cliniques
> ingérables. Le réflexe inverse — tout mettre en JSON — détruit l'intégrité de
> l'identité, là où elle est vitale. Le découpage ci-dessus est le cœur de la
> décision de modélisation.

---

## 2. Modèle conceptuel

```mermaid
erDiagram
    PATIENT_IDENTITY ||--o{ IDENTITY_TRAITS : "historise"
    PATIENT_IDENTITY ||--o{ PATIENT_IDENTIFIER : "possede"
    PATIENT_IDENTITY ||--o{ IDENTITY_LINK : "fusionne vers"
    PATIENT_IDENTITY ||--o{ IDENTITY_REVIEW : "en revue"
    PATIENT_IDENTITY ||--o{ DOCUMENT_INDEX : "reference"
    PATIENT_IDENTITY ||--o{ CONSENT : "exprime"

    ORGANIZATION ||--o{ DOCUMENT_INDEX : "detient"
    ORGANIZATION ||--o{ PRACTITIONER_ROLE : "emploie"
    PRACTITIONER ||--o{ PRACTITIONER_ROLE : "exerce"
    PRACTITIONER ||--o{ CONSENT : "designe par"

    LOCAL_PATIENT ||--o| PATIENT_IDENTITY : "rapproche NPI"
    LOCAL_PATIENT ||--o{ FHIR_RESOURCE : "sujet de"
    FHIR_RESOURCE ||--o{ FHIR_RESOURCE_HISTORY : "versionne"
    FHIR_RESOURCE ||--o{ SYNC_OUTBOX : "publie"
    SYNC_OUTBOX }o--|| DOCUMENT_INDEX : "alimente"

    WARD ||--o{ BED : "contient"
    BED ||--o{ BED_ASSIGNMENT : "affecte"
    FHIR_RESOURCE ||--o{ BED_ASSIGNMENT : "Encounter loge"
```

**Frontière fédérée** — les entités du haut (`PATIENT_IDENTITY`, `ORGANIZATION`,
`DOCUMENT_INDEX`, `CONSENT`) vivent dans le **national-index**. Celles du bas
(`LOCAL_PATIENT`, `FHIR_RESOURCE`, `WARD`, `BED`) vivent dans chaque
**hospital-node**. Le seul lien entre les deux mondes est le **NPI**, et il
transite par l'outbox.

---

## 3. Tables — inventaire complet (24)

### 3.1 `national-index` (11 tables)

| Table | Rôle | Point critique |
|---|---|---|
| `patient_identity` | L'identité pivot, porteuse du NPI | NPI opaque, contraint par regex ; statut `merged` cohérent avec `merged_into` |
| `identity_traits` | Traits historisés, jamais écrasés | Une seule version courante (index unique partiel) ; date de naissance **partielle autorisée** |
| `patient_identifier` | N° de dossier locaux, CNI, passeport | `UNIQUE (system, value)` — le garde-fou le plus important du schéma |
| `identity_link` | Fusions **réversibles** | Jamais de suppression ; une défusion désactive le lien |
| `identity_review` | File d'identitovigilance | Index partiel sur `pending` : la file reste rapide à vie |
| `organization` | Annuaire des établissements | Porte le `fhir_endpoint` — c'est ce qui rend la fédération navigable |
| `practitioner` / `practitioner_role` | Annuaire des professionnels | Le praticien est national, ses rattachements sont locaux et datés |
| `document_index` | **Pointeurs** vers les documents | `UNIQUE (owner_org, resource_id)` = idempotence de la synchro |
| `consent` | Oppositions et désignations | Une révocation **ferme une période**, elle n'efface rien |
| `national_audit` | Accès inter-établissements | Chaîne de hachage ; `UPDATE`/`DELETE` bloqués par `RULE` |

### 3.2 `hospital-node` (13 tables)

| Table | Rôle | Point critique |
|---|---|---|
| `fhir_resource` | Toutes les ressources cliniques | JSONB + colonnes générées ; `DELETE` bloqué par `RULE` |
| `fhir_resource_history` | Versions antérieures | Append-only, alimenté par trigger |
| `local_patient` | Pont n° de dossier ↔ NPI | `npi` peut être NULL : **admission possible hors ligne** |
| `app_user` | Habilitations locales | Aucun mot de passe (OIDC/Keycloak) |
| `ward` / `bed` | Services et lits | — |
| `bed_assignment` | Occupation des lits | Contrainte `EXCLUDE` : le double-booking est **physiquement impossible** |
| `sync_outbox` | File de publication | Alimentée par un DÉCLENCHEUR sur `fhir_resource` : aucun chemin d'écriture ne peut l'oublier (migration 009) |
| `nationally_indexed_type` | Types de ressources remontés au national | Du PARAMÉTRAGE, pas du code : enregistrée dans `reference_table` |
| `remote_cache` | Dossiers distants | Expiration courte : jamais une copie permanente du dossier d'autrui |
| `audit_event` | Accès locaux | Chaîne de hachage sérialisée par verrou consultatif |
| `consent_cache` | Copie locale du consentement | Permet de décider hors ligne ; une copie périmée rend l'accès « dégradé », pas refusé |
| `consent_sync_state` | Fraîcheur de cette copie, par patient | Son absence signifie « jamais synchronisé », **pas** « aucune opposition » |
| `admission_duplicate_review` | Doublons proposés à l'agent d'accueil | Sans elle, un doublon découvert six mois plus tard est inexplicable |
| `external_disclosure` | Registre des communications SORTANTES | Répond à la question du PATIENT — « qu'est-ce qui est sorti me concernant, et vers qui ? » — pas à celle de l'exploitant. Append-only. |

---

## 4. Le modèle clinique : quelles ressources FHIR

C'est ici que se trouve le « modèle » du dossier médical. Il n'est pas en DDL —
il est dans le **profilage des ressources FHIR**, et c'est volontaire.

### 4.1 Périmètre phase 1

| Besoin métier | Ressource FHIR | Champs pivots |
|---|---|---|
| Identité du patient | `Patient` | `identifier[]` (NPI + locaux), `name`, `birthDate`, `gender` |
| Venue, séjour, consultation | `Encounter` | `class` (urgence/externe/hospitalisation), `period`, `participant`, `serviceProvider` |
| Motif de recours | `Condition` | `code` (CIM-10), `clinicalStatus`, `onsetDateTime` |
| Constantes vitales | `Observation` | `code` (LOINC), `valueQuantity`, `effectiveDateTime` |
| Résultat de laboratoire | `Observation` + `DiagnosticReport` | `code`, `referenceRange`, `interpretation` |
| Prescription | `MedicationRequest` | `medicationCodeableConcept`, `dosageInstruction`, `authoredOn` |
| Administration | `MedicationAdministration` | `effectiveDateTime`, `performer` |
| Allergie | `AllergyIntolerance` | `code`, `criticality`, `reaction` |
| Vaccination | `Immunization` | `vaccineCode`, `occurrenceDateTime`, `lotNumber` |
| Acte / geste | `Procedure` | `code` (CCAM ou SNOMED), `performedDateTime` |
| Compte-rendu | `DocumentReference` | `type` (LOINC), `content.attachment`, `context` |
| Grossesse et suivi | `EpisodeOfCare` + `Observation` | `type`, `period` |

### 4.2 Terminologies

| Domaine | Référentiel |
|---|---|
| Diagnostics | **CIM-10** (OMS) |
| Analyses et constantes | **LOINC** |
| Concepts cliniques, allergies | **SNOMED CT** |
| Médicaments | Liste nationale des médicaments essentiels, alignée ATC |
| Types de documents | LOINC (jeu de valeurs « document types ») |

> Ne pas inventer de nomenclature maison. Un code local rend toute
> comparaison, tout indicateur de santé publique et toute interopérabilité
> future impossibles — et le recodage rétroactif de millions de lignes
> n'arrive jamais.

### 4.3 Contraintes de profilage (à formaliser en `StructureDefinition`)

Ce que le générique FHIR n'impose pas et que **ce système doit imposer** :

1. Toute ressource clinique porte un `subject` résolvable vers un `local_patient`.
2. Toute ressource porte un `meta.security` de confidentialité — c'est ce que lit
   le moteur ABAC ; son absence doit être un rejet, pas un défaut permissif.
3. `Observation.code` est obligatoirement LOINC ; `Condition.code` obligatoirement CIM-10.
4. Une correction se fait par `status: entered-in-error` **plus** une ressource
   de remplacement. Jamais par écrasement.
5. Toute ressource porte l'auteur (`recorder` ou `performer`) : sans imputabilité,
   un dossier médical n'a pas de valeur probante.

---

## 5. Cycle de vie du NPI — le scénario qui valide le modèle

Le test réel du modèle : **une patiente admise sans réseau, ailleurs, dix ans plus tard.**

```
1. Dispensaire de brousse, hors ligne
   → local_patient créé, local_number = 'DISP-1042', npi = NULL, npi_status = 'pending'
   → Encounter + Observation écrits en FHIR local
   → sync_outbox alimenté par DÉCLENCHEUR, dans la MÊME transaction
   Le soin a lieu. Rien ne dépend du réseau.

2. Le réseau revient (3 jours plus tard)
   → sync publie les traits vers le MPI
   → scoreTraits() : aucun candidat au-dessus du seuil bas
   → NPI créé : CI-2f8a9c21-...
   → local_patient.npi renseigné, npi_status = 'matched'
   → document_index alimenté : le national sait qu'un document existe au dispensaire

3. Dix ans plus tard, urgences du CHU, patiente inconsciente
   → recherche MPI sur les traits déclarés par l'accompagnant
   → score en zone grise → identity_review, MAIS le soin ne peut pas attendre
   → bris de glace : accès accordé, justification saisie, national_audit alimenté
   → document_index révèle le dossier du dispensaire
   → organization.fhir_endpoint dit où aller le chercher
   → allergie découverte. C'est la raison d'être du système.

4. Le lendemain, l'agent d'identitovigilance traite la file
   → confirme le rapprochement → identity_link (réversible)
   → si erreur constatée plus tard : le lien est désactivé, rien n'est perdu
```

Chaque étape s'appuie sur une contrainte du schéma. Si l'une saute — `npi` non
nullable, fusion destructrice, outbox hors transaction — le scénario casse.

---

## 6. Ce qui reste à modéliser

| Sujet | Phase | Note |
|---|---|---|
| Profils FHIR formels (`StructureDefinition`) | 1 | Formaliser §4.3 en artefacts exécutables |
| Facturation et tiers payant | 2 | Modèle distinct, ne pas mélanger au clinique |
| Stocks pharmacie | 2 | `Medication` + tables de stock relationnelles |
| Imagerie (DICOM) | 4 | `ImagingStudy` pointant vers un PACS, jamais les pixels en base |
| Gabarits biométriques | 2 | Table chiffrée séparée, jamais dans `identity_traits` |
