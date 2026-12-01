import { useMongo } from "@tests/mongo.test.utils.js"
import { ObjectId } from "mongodb"
import { describe, expect, it } from "vitest"

import { up } from "@/migrations/20261110120000-remove-acce.js"
import { getDatabase } from "@/services/mongodb/mongodbService.js"

// Hors de src/migrations : tsup y compile chaque fichier en migration (cf. tsup.config.ts).

useMongo()

const importMeta = (type: string) => ({ _id: new ObjectId(), import_date: new Date(), type, status: "done" })

const dropSourceAcce = async () =>
  getDatabase()
    .collection("source.acce")
    .drop()
    .catch(() => undefined)

describe("migration 20261110120000-remove-acce", () => {
  it("supprime source.acce et les import.meta acce, sans toucher aux autres imports", async () => {
    const db = getDatabase()
    await db.collection("source.acce").insertOne({ _id: new ObjectId(), date: new Date() })
    await db.collection("import.meta").insertMany([importMeta("acce"), importMeta("acce"), importMeta("bcn")], { bypassDocumentValidation: true })

    await up(db)

    const collections = await db.listCollections({ name: "source.acce" }).toArray()
    expect(collections).toHaveLength(0)
    expect(await db.collection("import.meta").countDocuments({ type: "acce" })).toBe(0)
    expect(await db.collection("import.meta").countDocuments({ type: "bcn" })).toBe(1)
  })

  it("passe quand source.acce n'existe pas", async () => {
    await dropSourceAcce()

    await expect(up(getDatabase())).resolves.toBeUndefined()
  })

  it("le validateur refuse ensuite un import.meta acce", async () => {
    await expect(getDatabase().collection("import.meta").insertOne(importMeta("acce"))).rejects.toThrow(/Document failed validation/)
  })
})
