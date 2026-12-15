import { addJob } from "job-processor"

import { getDbCollection } from "@/services/mongodb/mongodbService.js"

export const up = async () => {
  // La DARES a remplacé le 01/06/2026 la liste mensuelle des IDCC par un fichier de suivi
  // historique, de structure différente. Les deux sources DARES transitent par ailleurs
  // désormais par le bucket, ce qui change la forme de `import.meta.resource` (clé d'objet
  // au lieu d'URL). Les documents existants ne valident plus les schémas : on les supprime,
  // les imports les reconstruiront au prochain dépôt de fichier.
  await getDbCollection("import.meta").deleteMany({
    type: { $in: ["dares_ccn", "dares_ape_idcc"] },
  })
  await getDbCollection("source.dares.ccn").deleteMany({})
  await getDbCollection("source.dares.ape_idcc").deleteMany({})

  // Sans fichier sur le bucket, l'import se contente de ne rien faire.
  await addJob({ name: "import:dares_ccn" })
}
