import { z } from "zod/v4-mini"

import type { IModelDescriptorGeneric } from "../../common.js"
import { zObjectIdMini } from "../../common.js"

const collectionName = "source.dares.ccn" as const

const indexes: IModelDescriptorGeneric["indexes"] = [
  [{ date_import: 1 }, {}],
  [{ "data.idcc": 1, date_import: -1, "data.titre": 1 }, {}],
  [{ "data.actif": 1, "data.idcc": 1 }, {}],
]

/**
 * Onglet d'origine du fichier de suivi historique :
 * - `branche` : « Conventions de branche »
 * - `accord`  : « Accords et statuts », qui porte notamment les régimes agricoles (5xxx)
 *               et les codes techniques (99998 « Convention non encore en vigueur »,
 *               99999 « Sans convention collective »)
 */
export const zSourceDaresCcnType = z.enum(["branche", "accord"])

export const zSourceDaresConventionCollectionData = z.object({
  idcc: z.coerce.number(),
  titre: z.string(),
  type: zSourceDaresCcnType,
  // Renseigné uniquement sur l'onglet « Conventions de branche »
  regime: z.nullable(z.string()),
  champ_application: z.nullable(z.string()),
  // `IDCCactif` / `CODEactif` : le texte est-il toujours en vigueur ?
  actif: z.boolean(),
  // `NouvIDCC` / `NouvCODE` : code qui remplace celui-ci en cas de fusion ou de refonte
  nouvel_idcc: z.nullable(z.coerce.number()),
  cris: z.nullable(z.string()),
  date_signature: z.nullable(z.date()),
  date_effet: z.nullable(z.date()),
  date_fin: z.nullable(z.date()),
  titre_court: z.nullable(z.string()),
})

export const zSourceDaresCcn = z.object({
  _id: zObjectIdMini,
  import_id: zObjectIdMini,
  date_import: z.date(),
  data: zSourceDaresConventionCollectionData,
})

export const sourceDaresCcnModelDescriptor = {
  zod: zSourceDaresCcn,
  indexes,
  collectionName,
}

export type ISourceDaresCcn = z.output<typeof zSourceDaresCcn>
export type ISourceDaresCcnData = z.output<typeof zSourceDaresConventionCollectionData>
