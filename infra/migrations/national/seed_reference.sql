-- =====================================================================
-- Donnees de PARAMETRAGE de l'index national
-- =====================================================================
--
-- A rejouer apres tout nettoyage, comme le seed hospitalier.
--
-- L'ANNUAIRE DES ETABLISSEMENTS N'EST PAS UNE COMMODITE, C'EST UN CONTROLE.
--
-- national_audit.requester_org et owner_org portent une cle etrangere vers
-- organization(id). Consequence directe : un etablissement inconnu de
-- l'annuaire ne peut RIEN ecrire dans le journal national — et comme aucune
-- operation n'est possible sans trace, il ne peut rien faire du tout.
--
-- Autrement dit, l'enrolement dans l'annuaire EST l'habilitation a interroger
-- le registre national d'identite. Ce n'est pas un effet de bord de la cle
-- etrangere : c'est la garantie qu'on ne peut pas interroger le fichier de
-- population depuis un serveur que personne n'a accredite.
--
-- Le vocabulaire de 'kind' est celui de la pyramide sanitaire ivoirienne
-- (chu, hopital-regional, centre-medical, dispensaire, laboratoire, pharmacie)
-- et non une traduction de termes anglais : la contrainte en base fait foi.
--
-- En production, cette table sera alimentee par la tutelle, etablissement par
-- etablissement, avec l'empreinte du certificat client. Les deux lignes
-- ci-dessous sont les CHU de demonstration du projet.

INSERT INTO organization (id, name, kind, region, active, fhir_endpoint) VALUES
  ('CHU-COCODY', 'CHU de Cocody',  'chu', 'Abidjan', true,
   'https://cocody.sante.gouv.ci/fhir'),
  ('CHU-BOUAKE', 'CHU de Bouake',  'chu', 'Vallee du Bandama', true,
   'https://bouake.sante.gouv.ci/fhir')
ON CONFLICT (id) DO NOTHING;

-- Un etablissement DESACTIVE sert de cas de test : il existe dans l'annuaire
-- mais n'est plus habilite. Radier un etablissement ne doit jamais supprimer
-- sa ligne — le journal d'audit y renvoie, et effacer l'organisation rendrait
-- illisibles des annees de traces.
INSERT INTO organization (id, name, kind, region, active, fhir_endpoint) VALUES
  ('CSU-RADIE', 'Centre de sante radie', 'dispensaire', 'Abidjan', false, NULL)
ON CONFLICT (id) DO NOTHING;
