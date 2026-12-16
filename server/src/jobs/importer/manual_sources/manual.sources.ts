/**
 * Sources qu'on ne sait plus récupérer automatiquement et qui transitent donc par le bucket.
 *
 * Les fichiers DARES sont publiés derrière une protection anti-bot (F5 / TSPD) : le serveur
 * répond 200 avec une page de challenge JavaScript au lieu du fichier, et aucun en-tête HTTP
 * ne permet de passer. Tant que l'accès n'est pas débloqué par les exploitants du site, le
 * fichier est déposé à la main sur le bucket sous un nom stable, et l'import lit le bucket.
 *
 * cf. https://github.com/mission-apprentissage/labonnealternance/issues/5723
 */
export const manualSources = {
  dares_ccn: {
    key: "sources/dares/ccn/latest.xlsx",
    label: "Fichier de suivi historique des conventions collectives",
    origin: "https://travail-emploi.gouv.fr/conventions-collectives-nomenclatures",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  dares_ape_idcc: {
    key: "sources/dares/ape-idcc/latest.xlsx",
    label: "Répartition entre la convention collective (code IDCC) et le secteur d'activité (code APE)",
    origin: "https://dares.travail-emploi.gouv.fr/donnees/les-portraits-statistiques-de-branches-professionnelles",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
} as const satisfies Record<string, { key: string; label: string; origin: string; contentType: string }>

export type IManualSourceName = keyof typeof manualSources

export const manualSourceNames = Object.keys(manualSources) as IManualSourceName[]

export function isManualSourceName(value: unknown): value is IManualSourceName {
  return typeof value === "string" && value in manualSources
}
