import { addJob } from "job-processor"

import { getDbCollection } from "@/services/mongodb/mongodbService.js"

export const up = async () => {
  // Les deux sources DARES transitent désormais par le bucket, ce qui change la forme de
  // `import.meta.resource` : une clé d'objet au lieu d'une URL. Les métadonnées existantes
  // ne valident plus le schéma, pour l'une comme pour l'autre.
  await getDbCollection("import.meta").deleteMany({
    type: { $in: ["dares_ccn", "dares_ape_idcc"] },
  })

  // La DARES a remplacé le 01/06/2026 la liste mensuelle des IDCC par un fichier de suivi
  // historique, de structure différente : les conventions collectives en base ne valident
  // plus leur schéma non plus. L'import les reconstruira au prochain dépôt de fichier.
  await getDbCollection("source.dares.ccn").deleteMany({})

  // `source.dares.ape_idcc` est volontairement laissée en place : son modèle n'a pas bougé,
  // ses documents restent valides, et le simulateur s'en sert comme dernière source de
  // libellés d'IDCC. Son import n'a plus de cron depuis août 2025 : la vider reviendrait à
  // la perdre jusqu'à un dépôt et un lancement manuels.

  // En file d'attente : la mise en production n'attend pas la lecture du classeur et
  // n'échoue pas sur un fichier illisible. Sans fichier sur le bucket, l'import se contente
  // de ne rien faire.
  //
  // `forceDiff` par précaution : les collections viennent d'être vidées, donc l'écart est
  // nul par construction, mais le job peut aussi être rejoué plus tard à la main.
  await addJob({ name: "import:dares_ccn", payload: { forceDiff: true }, queued: true })
}
