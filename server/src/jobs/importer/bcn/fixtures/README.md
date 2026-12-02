# Fixtures BCN

Depuis le 03/11/2026, le portail BCN Consultation est hors service et l'importer lit les CSV publics
du dépôt de fichiers (`labonnealternance#5967`).

- **Dossier source** : <https://fichiers.numerique.gouv.fr/explorer/items/61f6e03a-0ce2-4f5a-8116-ec65bd8dc8d1>
- **Listing** : `GET https://fichiers.numerique.gouv.fr/api/v1.0/items/61f6e03a-0ce2-4f5a-8116-ec65bd8dc8d1/children/?page_size=200`
  (paginé, accès public en lecture, sans authentification)
- **Téléchargement** : l'URL `url` donnée par le listing. Les fichiers sont republiés sous de
  nouveaux identifiants à chaque mise à jour hebdomadaire : ils sont résolus par nom, jamais codés
  en dur.

Format : CSV nu, séparateur `;`, UTF-8 avec BOM, en-têtes en minuscules, dates au format
`2021-11-08 00:00:00`, colonnes entières sérialisées en flottants (`1996.0`). Les colonnes jointes
que l'ancien paramètre `withForeign=true` fournissait sont absentes et reconstituées à l'import.

## `sample/`

Seules fixtures versionnées. Extraits des 12 fichiers du dépôt utilisés par l'importer — les 4 tables
importées et les 8 tables de jointure —, utilisés par `bcn.importer.test.ts`.

Les tables de jointure ne contiennent que les lignes référencées par les tables principales
échantillonnées, de sorte que chaque colonne jointe soit résolue.
`n_niveau_formation_diplome.csv` est à la fois table importée et table de jointure : son échantillon
couvre les deux usages. Les en-têtes conservent les colonnes techniques du dépôt (`id`, `created_at`,
`updated_at`, `statut_id`, `date_statut`, `numero_compte`, `gestion_diffusion`) pour vérifier qu'elles
sont bien ignorées à l'import.

**Fins de ligne** : le dépôt sert du CRLF, mais `.gitattributes` impose `eol=lf` à tout le dépôt. Les
fixtures sont donc versionnées en LF, et un poste qui vient de les régénérer peut les avoir en CRLF
sur disque tant qu'il n'a pas refait un `checkout` : les tests ne doivent jamais présumer des fins de
ligne (`split(/\r?\n/)`). Le chemin CRLF reste couvert par l'override de `bcn.importer.test.ts`, qui
réémet du CRLF.

## Les fichiers bruts ne sont pas versionnés

L'ancien répertoire `original/` contenait la copie brute des exports (18 Mo). Il a été supprimé :
aucun code ne le lisait, et la colonne `commentaire` des tables `n_formation_diplome_enquete_51` et
`v_formation_diplome` contient des **données nominatives** — une cinquantaine de lignes citant un
agent d'université ou de rectorat avec son numéro de ligne directe, saisies là par les gestionnaires
BCN au fil des années.

Ces données sont certes publiées en open data par le ministère, mais rien ne justifie de les
republier dans ce dépôt. Les fichiers bruts se retéléchargent en une commande depuis le dépôt (voir
les URLs ci-dessus) quand on en a besoin.

## Régénérer `sample/`

1. Retélécharger les 12 fichiers depuis le dépôt, dans un répertoire temporaire **hors du repo**.
2. Reprendre la sélection de lignes : les clés retenues sont celles présentes en tête de chaque
   fichier de `sample/`. Les tables de jointure se dérivent ensuite des clés référencées.
3. Vérifier que les extraits ne contiennent pas de données nominatives — `bcn.fixtures.test.ts` le
   contrôle automatiquement (téléphone, e-mail, civilité, SIRET/SIREN, IBAN, NIR). Si le contrôle
   lève, retirer ou remplacer la ligne fautive plutôt que d'assouplir le test.
4. Mettre à jour les snapshots : `yarn test:ci -u`.
