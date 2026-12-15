import { addAbortSignal, Duplex, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import { internal } from "@hapi/boom"
import type { AnyBulkWriteOperation } from "mongodb"
import { ObjectId } from "mongodb"
import type { ImportStatus } from "shared"
import type { IImportMetaDares } from "shared/models/import.meta.model"
import type { ISourceDaresApeIdcc } from "shared/models/source/dares/source.dares.ape_idcc.model"
import { zSourceDaresApeIdcc } from "shared/models/source/dares/source.dares.ape_idcc.model"

import { withCause } from "@/services/errors/withCause.js"
import type { ExcelParsedRow } from "@/services/excel/excel.parser.js"
import { parseExcelFileStream } from "@/services/excel/excel.parser.js"
import parentLogger from "@/services/logger.js"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { getS3ObjectStream, headS3Object, isS3Configured } from "@/services/s3/s3.service.js"
import { createBatchTransformStream } from "@/utils/streamUtils.js"
import { manualSources } from "../../manual_sources/manual.sources.js"

const logger = parentLogger.child({ module: "import:dares_ape_idcc" })

const SOURCE = "dares_ape_idcc" as const

/**
 * Le millésime 2024 a renommé l'onglet de données et quatre de ses six en-têtes, passés de
 * noms de variables (`intape`, `effarrdiff`…) à des libellés en clair. Les regex acceptent
 * les deux formes, le temps que tous les millésimes en circulation soient alignés.
 */
async function importResource(importMeta: IImportMetaDares, signal?: AbortSignal) {
  const readStream = await getS3ObjectStream(importMeta.resource.key)

  if (signal) addAbortSignal(signal, readStream)

  await pipeline(
    Duplex.from(
      parseExcelFileStream(readStream, [
        {
          type: "required",
          nameMatchers: [/^IDCC\d+_passageAPEIDCC_diff$/i, /^R[ée]partition APE x IDCC( \d{4})?$/i],
          key: "data",
          skipRows: 6,
          columns: [
            { type: "required", name: "ape_code", regex: [/^apen$/i] },
            { type: "required", name: "ape_intitule", regex: [/^intape$/i, /^Intitul[ée] du code APE$/i] },
            { type: "required", name: "effectif", regex: [/^effarrdiff$/i, /^Effectif arrondi au 31\/12 de l['’]apen$/i] },
            { type: "required", name: "idcc", regex: [/^idcc$/i] },
            { type: "required", name: "titre", regex: [/^intidcc$/i, /^Intitul[ée] de la convention collective$/i] },
            { type: "required", name: "effectif_pct", regex: [/^pctdiff$/i, /^Part de l['’]idcc dans l['’]effectif au 31\/12 de l['’]apen$/i] },
          ],
        },
        {
          type: "ignore",
          nameMatchers: [
            /^Lisez[\s-]?moi$/i,
            /^Dictionnaire de variables$/i,
            /^Correspondance$/i,
            /^Passage R[ée]v2-\d{4}$/i,
            /^Passage \d{4}-R[ée]v2$/i,
            /^Outil recherche NAF.*$/i,
            /^Composition NAF ?\d{4}$/i,
          ],
        },
      ])
    ),
    new Transform({
      objectMode: true,
      async transform(row: ExcelParsedRow, _encoding, callback) {
        try {
          const data = zSourceDaresApeIdcc.parse({
            _id: new ObjectId(),
            import_id: importMeta._id,
            date_import: importMeta.import_date,
            data: {
              naf: { code: row.data.ape_code, intitule: row.data.ape_intitule },
              convention_collective: !row.data.idcc || row.data.idcc === "Autre" ? null : { idcc: row.data.idcc, titre: row.data.titre },
            },
          })

          callback(null, { insertOne: { document: data } } as AnyBulkWriteOperation<ISourceDaresApeIdcc>)
        } catch (error) {
          callback(withCause(internal("import.dares_ape_idcc: error when inserting", { row }), error))
        }
      },
    }),
    createBatchTransformStream({ size: 500 }),
    new Transform({
      objectMode: true,
      async transform(chunk: AnyBulkWriteOperation<ISourceDaresApeIdcc>[], _encoding, callback) {
        try {
          await getDbCollection("source.dares.ape_idcc").bulkWrite(chunk, { ordered: false })
          callback()
        } catch (error) {
          callback(withCause(internal("import.dares_ape_idcc: error when inserting"), error))
        }
      },
    }),
    { signal }
  )
}

export async function runDaresApeIdccImporter(signal?: AbortSignal) {
  const { key, label } = manualSources[SOURCE]

  if (!isS3Configured()) {
    logger.warn("bucket non configuré, import ignoré")
    return
  }

  const object = await headS3Object(key)

  if (object === null) {
    logger.warn({ key }, "aucun fichier déposé sur le bucket, import ignoré")
    return
  }

  const existingImport = await getDbCollection("import.meta").findOne({
    type: SOURCE,
    status: { $ne: "failed" },
    "resource.key": key,
    "resource.date": { $gte: object.last_modified },
  })

  if (existingImport !== null) {
    return
  }

  const importId = new ObjectId()
  const importDate = new Date()

  const importMeta: IImportMetaDares = {
    _id: importId,
    import_date: importDate,
    type: SOURCE,
    status: "pending",
    resource: { title: label, key, date: object.last_modified },
  }

  try {
    await getDbCollection("import.meta").insertOne(importMeta)

    await importResource(importMeta, signal)

    await getDbCollection("source.dares.ape_idcc").deleteMany({ import_id: { $ne: importId } })
    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "done" } })
  } catch (error) {
    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "failed" } })
    await getDbCollection("source.dares.ape_idcc").deleteMany({
      import_id: importId,
    })
    if (signal && error instanceof Error && error.name === signal?.reason?.name) {
      throw signal.reason
    }
    throw withCause(internal("import.dares_ape_idcc: unable to runDaresApeIdccImporter"), error, "fatal")
  }
}

export async function getDaresApiIdccImporterStatus(): Promise<ImportStatus> {
  const [lastImport, lastSuccess] = await Promise.all([
    getDbCollection("import.meta").findOne({ type: SOURCE }, { sort: { import_date: -1 } }),
    getDbCollection("import.meta").findOne({ type: SOURCE, status: "done" }, { sort: { import_date: -1 } }),
  ])

  return {
    last_import: lastImport?.import_date ?? null,
    last_success: lastSuccess?.import_date ?? null,
    status: lastImport?.status ?? "pending",
    resources: [],
  }
}
