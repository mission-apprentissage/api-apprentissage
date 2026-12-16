import { addAbortSignal } from "node:stream"

import { internal } from "@hapi/boom"
import { ObjectId } from "mongodb"
import stringify from "safe-stable-stringify"
import type { ImportStatus } from "shared"
import type { IImportMetaDares } from "shared/models/import.meta.model"
import type { ISourceDaresCcn, ISourceDaresCcnData } from "shared/models/source/dares/source.dares.ccn.model"
import { zSourceDaresConventionCollectionData } from "shared/models/source/dares/source.dares.ccn.model"

import { withCause } from "@/services/errors/withCause.js"
import type { ExcelParsedRow, ExcelParseSpec } from "@/services/excel/excel.parser.js"
import { parseExcelFileStream } from "@/services/excel/excel.parser.js"
import parentLogger from "@/services/logger.js"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { getS3ObjectStream, headS3Object, isS3Configured } from "@/services/s3/s3.service.js"
import { sendSlackAlert } from "@/services/slack/slack.service.js"
import { alertOnStaleManualSource, isWeeklyAlertDay } from "../../manual_sources/manual.source.alert.js"
import { manualSources } from "../../manual_sources/manual.sources.js"

const logger = parentLogger.child({ module: "import:dares_ccn" })

const SOURCE = "dares_ccn" as const

/**
 * Écart maximal toléré entre le fichier déposé et la version en base, au-delà duquel
 * l'import est refusé. Les variations observées d'une publication à l'autre tiennent en
 * quelques lignes sur ~1 850 (moins de 1 %) : un écart de 20 % trahit un mauvais fichier,
 * pas une mise à jour. Un écart légitime se force au cas par cas (`--force-diff`).
 */
export const MAX_DIFF_RATIO = 0.2

// Excel compte les jours depuis le 31/12/1899, avec le bug du 29/02/1900 : l'origine
// effective est donc le 30/12/1899.
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30)
const MS_PER_DAY = 86_400_000

type Value = ExcelParsedRow["data"][string]

function toTrimmedStringOrNull(value: Value): string | null {
  if (value == null) return null

  const text = String(value).trim()

  return text === "" ? null : text
}

function toNumberOrNull(value: Value): number | null {
  const text = toTrimmedStringOrNull(value)
  if (text === null) return null

  const parsed = Number(text)

  return Number.isFinite(parsed) ? parsed : null
}

function toBoolean(value: Value): boolean {
  return toNumberOrNull(value) === 1
}

function toDateOrNull(value: Value): Date | null {
  if (value == null) return null
  if (value instanceof Date) return value

  const serial = toNumberOrNull(value)

  if (serial === null || serial <= 0) return null

  return new Date(EXCEL_EPOCH_UTC + Math.round(serial) * MS_PER_DAY)
}

/**
 * Le fichier de suivi historique porte deux onglets de données de structure très proche :
 * les conventions de branche (colonne `IDCC`, plus une colonne `Régime`) et les accords et
 * statuts particuliers (colonne `CODE`), qui portent notamment les régimes agricoles.
 */
const parseSpec: ExcelParseSpec = [
  {
    type: "ignore",
    nameMatchers: [/^Lisez[\s-]?moi$/i],
  },
  {
    type: "required",
    key: "branche",
    nameMatchers: [/^Conventions de branche$/i],
    skipRows: 0,
    columns: [
      { type: "required", name: "idcc", regex: [/^IDCC$/i] },
      { type: "required", name: "titre", regex: [/^Libell[ée]$/i] },
      { type: "required", name: "regime", regex: [/^R[ée]gime$/i] },
      { type: "required", name: "champ_application", regex: [/^Champ d['’]application$/i] },
      { type: "required", name: "actif", regex: [/^IDCCactif$/i] },
      { type: "required", name: "nouvel_idcc", regex: [/^NouvIDCC$/i] },
      { type: "required", name: "cris", regex: [/^CRIS$/i] },
      { type: "required", name: "date_signature", regex: [/^DateSignature$/i] },
      { type: "required", name: "date_effet", regex: [/^DateEffet$/i] },
      { type: "required", name: "date_fin", regex: [/^DateFin$/i] },
      { type: "required", name: "titre_court", regex: [/^Libell[ée]Court$/i] },
    ],
  },
  {
    type: "required",
    key: "accord",
    nameMatchers: [/^Accords et statuts$/i],
    skipRows: 0,
    columns: [
      { type: "required", name: "idcc", regex: [/^CODE$/i] },
      { type: "required", name: "titre", regex: [/^Libell[ée]$/i] },
      { type: "required", name: "champ_application", regex: [/^Champ d['’]application$/i] },
      { type: "required", name: "actif", regex: [/^CODEactif$/i] },
      { type: "required", name: "nouvel_idcc", regex: [/^NouvCODE$/i] },
      { type: "required", name: "cris", regex: [/^CRIS$/i] },
      { type: "required", name: "date_signature", regex: [/^DateSignature$/i] },
      { type: "required", name: "date_effet", regex: [/^DateEffet$/i] },
      { type: "required", name: "date_fin", regex: [/^DateFin$/i] },
      { type: "required", name: "titre_court", regex: [/^Libell[ée]Court$/i] },
    ],
  },
]

function parseRow(row: ExcelParsedRow): ISourceDaresCcnData | null {
  const idcc = toTrimmedStringOrNull(row.data.idcc)
  const titre = toTrimmedStringOrNull(row.data.titre)

  // Les onglets se terminent par des lignes vides mises en forme : on les ignore plutôt
  // que de faire échouer tout l'import dessus.
  if (idcc === null || titre === null) return null

  const type = row.sheet === "accord" ? "accord" : "branche"

  try {
    return zSourceDaresConventionCollectionData.parse({
      idcc,
      titre,
      type,
      regime: toTrimmedStringOrNull(row.data.regime),
      champ_application: toTrimmedStringOrNull(row.data.champ_application),
      actif: toBoolean(row.data.actif),
      nouvel_idcc: toNumberOrNull(row.data.nouvel_idcc),
      cris: toTrimmedStringOrNull(row.data.cris),
      date_signature: toDateOrNull(row.data.date_signature),
      date_effet: toDateOrNull(row.data.date_effet),
      date_fin: toDateOrNull(row.data.date_fin),
      titre_court: toTrimmedStringOrNull(row.data.titre_court),
    })
  } catch (error) {
    throw withCause(internal("import.dares_ccn: ligne invalide", { row }), error)
  }
}

export async function parseDaresCcnFile(stream: NodeJS.ReadableStream): Promise<ISourceDaresCcnData[]> {
  const rows: ISourceDaresCcnData[] = []

  for await (const row of parseExcelFileStream(stream, parseSpec)) {
    const parsed = parseRow(row)

    if (parsed !== null) rows.push(parsed)
  }

  if (rows.length === 0) {
    throw internal("import.dares_ccn: aucune ligne exploitable dans le fichier")
  }

  return rows
}

export type IDaresCcnDiff = {
  previous: number
  next: number
  added: number
  removed: number
  modified: number
  /** Part des entrées touchées, rapportée à la version courante. `0` si la base est vide. */
  ratio: number
}

function toComparableMap(rows: ISourceDaresCcnData[]): Map<string, string> {
  const map = new Map<string, string>()

  for (const row of rows) {
    map.set(`${row.type}:${row.idcc}`, stringify(row) ?? "")
  }

  return map
}

export function computeDaresCcnDiff(previous: ISourceDaresCcnData[], next: ISourceDaresCcnData[]): IDaresCcnDiff {
  const previousMap = toComparableMap(previous)
  const nextMap = toComparableMap(next)

  let added = 0
  let modified = 0

  for (const [key, value] of nextMap) {
    const before = previousMap.get(key)

    if (before === undefined) added++
    else if (before !== value) modified++
  }

  let removed = 0
  for (const key of previousMap.keys()) {
    if (!nextMap.has(key)) removed++
  }

  const touched = added + removed + modified

  return {
    previous: previousMap.size,
    next: nextMap.size,
    added,
    removed,
    modified,
    ratio: previousMap.size === 0 ? 0 : touched / previousMap.size,
  }
}

export type IDaresCcnImportResult =
  | { status: "skipped"; reason: "s3_not_configured" | "missing_file" | "not_newer" }
  | { status: "rejected"; reason: "diff_too_large"; diff: IDaresCcnDiff }
  | { status: "imported"; count: number; diff: IDaresCcnDiff }

async function getCurrentRows(importDate: Date | null): Promise<ISourceDaresCcnData[]> {
  if (importDate === null) return []

  const docs = await getDbCollection("source.dares.ccn")
    .find({ date_import: importDate }, { projection: { _id: 0, data: 1 } })
    .toArray()

  return docs.map((doc) => doc.data)
}

/** Alerte sur un fichier refusé, au même rythme hebdomadaire que les autres alertes. */
export async function alertOnRejectedDiff(diff: IDaresCcnDiff, now: Date): Promise<void> {
  // Le fichier fautif reste en place : sans ce garde-fou hebdomadaire, l'alerte partirait
  // tous les jours jusqu'à ce que quelqu'un dépose un fichier correct.
  if (!isWeeklyAlertDay(now)) return

  const { origin, label } = manualSources[SOURCE]

  await sendSlackAlert({
    title: "Import DARES refusé : le fichier déposé s'écarte trop de la version en base",
    text: [
      `L'import \`${SOURCE}\` a été refusé : ${Math.round(diff.ratio * 1000) / 10} % des entrées diffèrent de la version courante, au-delà du seuil de ${MAX_DIFF_RATIO * 100} %.`,
      `*Détail* : ${diff.added} ajouts, ${diff.removed} retraits, ${diff.modified} modifications sur ${diff.previous} entrées.`,
      "",
      "Soit le fichier déposé n'est pas le bon, soit la DARES a réellement refondu sa nomenclature.",
      `Vérifier le fichier « ${label} » sur <${origin}|la page de publication>, puis le redéposer.`,
      "Si l'écart est légitime : `yarn cli import:dares_ccn --force-diff`.",
    ].join("\n"),
    level: "alert",
  })
}

/**
 * `now` n'existe que pour les tests : l'alerte hebdomadaire dépend du jour de la semaine,
 * et figer l'horloge globalement perturbe la lecture du classeur en streaming.
 */
export async function runDaresConventionCollectivesImporter(signal?: AbortSignal, options?: { force?: boolean; forceDiff?: boolean; now?: Date }): Promise<IDaresCcnImportResult> {
  const force = options?.force ?? false
  // `force` emporte les deux garde-fous ; `forceDiff` ne lève que le contrôle d'écart et
  // laisse en place celui de fraîcheur, pour accepter une refonte sans réimporter en boucle.
  const forceDiff = force || (options?.forceDiff ?? false)
  const now = options?.now ?? new Date()
  const { key, label } = manualSources[SOURCE]

  if (!isS3Configured()) {
    logger.warn("bucket non configuré, import ignoré")
    return { status: "skipped", reason: "s3_not_configured" }
  }

  const object = await headS3Object(key)

  // L'alerte de source périmée est évaluée avant toute décision d'import : une source qui
  // n'avance plus doit se signaler même quand il n'y a, précisément, rien à importer.
  await alertOnStaleManualSource({ source: SOURCE, lastModified: object?.last_modified ?? null, now })

  if (object === null) {
    logger.warn({ key }, "aucun fichier déposé sur le bucket, import ignoré")
    return { status: "skipped", reason: "missing_file" }
  }

  const lastSuccess = await getDbCollection("import.meta").findOne<IImportMetaDares>({ type: SOURCE, status: "done" }, { sort: { import_date: -1 } })

  if (!force && lastSuccess !== null && object.last_modified <= lastSuccess.resource.date) {
    logger.info({ key, last_modified: object.last_modified }, "fichier inchangé depuis le dernier import réussi")
    return { status: "skipped", reason: "not_newer" }
  }

  const importId = new ObjectId()
  const importDate = now

  const importMeta: IImportMetaDares = {
    _id: importId,
    import_date: importDate,
    type: SOURCE,
    status: "pending",
    resource: { title: label, key, date: object.last_modified },
  }

  await getDbCollection("import.meta").insertOne(importMeta)

  try {
    const stream = await getS3ObjectStream(key)

    if (signal) addAbortSignal(signal, stream)

    const rows = await parseDaresCcnFile(stream)
    const diff = computeDaresCcnDiff(await getCurrentRows(lastSuccess?.import_date ?? null), rows)

    if (!forceDiff && diff.ratio >= MAX_DIFF_RATIO) {
      logger.error({ diff }, "écart trop important avec la version courante, import refusé")
      await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "failed" } })
      await alertOnRejectedDiff(diff, now)

      return { status: "rejected", reason: "diff_too_large", diff }
    }

    const documents: ISourceDaresCcn[] = rows.map((data) => ({
      _id: new ObjectId(),
      import_id: importId,
      date_import: importDate,
      data,
    }))

    await getDbCollection("source.dares.ccn").insertMany(documents)
    await getDbCollection("source.dares.ccn").deleteMany({ import_id: { $ne: importId } })
    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "done" } })

    logger.info({ count: documents.length, diff }, "import terminé")

    return { status: "imported", count: documents.length, diff }
  } catch (error) {
    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "failed" } })
    await getDbCollection("source.dares.ccn").deleteMany({ import_id: importId })

    if (signal && error instanceof Error && error.name === signal?.reason?.name) {
      throw signal.reason
    }

    throw withCause(internal("import.dares_ccn: unable to runDaresConventionCollectivesImporter"), error, "fatal")
  }
}

export async function getDaresCcnImporterStatus(): Promise<ImportStatus> {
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
