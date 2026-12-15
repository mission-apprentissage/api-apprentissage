import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { useMongo } from "@tests/mongo.test.utils.js"
import { ObjectId } from "mongodb"
import type { IImportMetaDares } from "shared/models/import.meta.model"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { manualSources } from "../../manual_sources/manual.sources.js"
import { runDaresApeIdccImporter } from "./dares.ape_idcc.importer.js"

const { isS3Configured, headS3Object, getS3ObjectStream } = vi.hoisted(() => ({
  isS3Configured: vi.fn(() => true),
  headS3Object: vi.fn(),
  getS3ObjectStream: vi.fn(),
}))

vi.mock("@/services/s3/s3.service.js", () => ({ isS3Configured, headS3Object, getS3ObjectStream }))

const KEY = manualSources.dares_ape_idcc.key
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "sample.xlsx")

describe("runDaresApeIdccImporter", () => {
  useMongo()

  const fileDate = new Date("2026-06-03T09:21:06.000Z")

  beforeEach(() => {
    isS3Configured.mockReturnValue(true)
    headS3Object.mockReset()
    headS3Object.mockResolvedValue({ key: KEY, last_modified: fileDate, size: 42 })
    getS3ObjectStream.mockReset()
    getS3ObjectStream.mockImplementation(async () => Readable.from(await readFile(fixture)))
  })

  it("ne fait rien tant qu'aucun fichier n'est déposé", async () => {
    headS3Object.mockResolvedValue(null)

    await runDaresApeIdccImporter()

    expect(await getDbCollection("import.meta").countDocuments({})).toBe(0)
    expect(getS3ObjectStream).not.toHaveBeenCalled()
  })

  it("importe le fichier déposé sur le bucket", async () => {
    await runDaresApeIdccImporter()

    const meta = await getDbCollection("import.meta").findOne<IImportMetaDares>({ type: "dares_ape_idcc" })

    expect(meta).toMatchObject({
      status: "done",
      resource: { key: KEY, date: fileDate, title: manualSources.dares_ape_idcc.label },
    })

    const rows = await getDbCollection("source.dares.ape_idcc")
      .find({}, { projection: { _id: 0, import_id: 0, date_import: 0 } })
      .sort({ "data.naf.code": 1 })
      .toArray()

    expect(rows).toEqual([
      { data: { naf: { code: "0111Z", intitule: "Culture de céréales (à l exception du riz), de légumineuses et de graines oléagineuses" }, convention_collective: null } },
      { data: { naf: { code: "0112Z", intitule: "Culture du riz" }, convention_collective: null } },
      { data: { naf: { code: "1812Z", intitule: "Autre imprimerie (labeur)" }, convention_collective: { idcc: 706, titre: "Reprographie" } } },
    ])
  })

  it("ne réimporte pas un fichier déjà traité", async () => {
    await getDbCollection("import.meta").insertOne({
      _id: new ObjectId(),
      import_date: new Date("2026-06-10T09:00:00.000Z"),
      type: "dares_ape_idcc",
      status: "done",
      resource: { title: manualSources.dares_ape_idcc.label, key: KEY, date: fileDate },
    })

    await runDaresApeIdccImporter()

    expect(await getDbCollection("import.meta").countDocuments({})).toBe(1)
    expect(getS3ObjectStream).not.toHaveBeenCalled()
  })
})
