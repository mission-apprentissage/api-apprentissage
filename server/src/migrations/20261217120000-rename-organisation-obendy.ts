import { ObjectId } from "mongodb"

import { getDbCollection } from "@/services/mongodb/mongodbService.js"

// lba#6260 : l'organisation « Prendre Soin » devient « Obendy ». Les clés d'API ne sont pas touchées :
// l'authentification ne lit que `_id` et `api_key` dans le JWT, l'organisation est relue en base.
// Les comptes sont rattachés par le nom (`users.organisation`), qu'il faut donc renommer aussi,
// sous peine de les détacher de l'organisation et de ses habilitations.
const ORGANISATION_ID = new ObjectId("679b514a6bb002dc3ec28d6a")
const NOUVEAU_NOM = "Obendy"
const NOUVEAU_SLUG = "obendy"

export const up = async () => {
  // L'organisation n'existe qu'en production : sans elle, la migration ne fait rien
  const organisation = await getDbCollection("organisations").findOne({ _id: ORGANISATION_ID }, { projection: { nom: 1 } })
  if (organisation === null || organisation.nom === NOUVEAU_NOM) return

  const now = new Date()

  await getDbCollection("organisations").updateOne({ _id: ORGANISATION_ID }, { $set: { nom: NOUVEAU_NOM, slug: NOUVEAU_SLUG, updated_at: now } })
  await getDbCollection("users").updateMany({ organisation: organisation.nom }, { $set: { organisation: NOUVEAU_NOM, updated_at: now } })
}
