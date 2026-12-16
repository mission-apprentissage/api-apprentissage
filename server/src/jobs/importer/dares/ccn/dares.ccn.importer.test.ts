import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { useMongo } from "@tests/mongo.test.utils.js"
import { ObjectId } from "mongodb"
import type { IImportMetaDares } from "shared/models/import.meta.model"
import type { ISourceDaresCcnData } from "shared/models/source/dares/source.dares.ccn.model"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { manualSources } from "../../manual_sources/manual.sources.js"
import { alertOnRejectedDiff, computeDaresCcnDiff, MAX_DIFF_RATIO, parseDaresCcnFile, runDaresConventionCollectivesImporter } from "./dares.ccn.importer.js"

const { isS3Configured, headS3Object, getS3ObjectStream } = vi.hoisted(() => ({
  isS3Configured: vi.fn(() => true),
  headS3Object: vi.fn(),
  getS3ObjectStream: vi.fn(),
}))

vi.mock("@/services/s3/s3.service.js", () => ({ isS3Configured, headS3Object, getS3ObjectStream }))

type SlackAlertArg = { title: string; text: string; level?: string }

const sendSlackAlert = vi.hoisted(() => vi.fn(async (_alert: SlackAlertArg) => true))
vi.mock("@/services/slack/slack.service.js", () => ({ isSlackConfigured: () => true, sendSlackAlert }))

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "suivi-historique.xlsx")

const KEY = manualSources.dares_ccn.key

function makeData(overrides: Partial<ISourceDaresCcnData> & { idcc: number }): ISourceDaresCcnData {
  return {
    titre: `Convention ${overrides.idcc}`,
    type: "branche",
    regime: "Général",
    champ_application: "National",
    actif: true,
    nouvel_idcc: null,
    cris: null,
    date_signature: null,
    date_effet: null,
    date_fin: null,
    titre_court: null,
    ...overrides,
  }
}

async function seedCurrentImport(rows: ISourceDaresCcnData[], { importDate, fileDate }: { importDate: Date; fileDate: Date }) {
  const importId = new ObjectId()

  const meta: IImportMetaDares = {
    _id: importId,
    import_date: importDate,
    type: "dares_ccn",
    status: "done",
    resource: { title: manualSources.dares_ccn.label, key: KEY, date: fileDate },
  }

  await getDbCollection("import.meta").insertOne(meta)

  if (rows.length > 0) {
    await getDbCollection("source.dares.ccn").insertMany(
      rows.map((data) => ({
        _id: new ObjectId(),
        import_id: importId,
        date_import: importDate,
        data,
      }))
    )
  }

  return importId
}

describe("computeDaresCcnDiff", () => {
  const base = [makeData({ idcc: 1 }), makeData({ idcc: 2 }), makeData({ idcc: 3 }), makeData({ idcc: 4 }), makeData({ idcc: 5 })]

  it("ne voit aucun écart entre deux versions identiques", () => {
    expect(computeDaresCcnDiff(base, [...base])).toMatchObject({ added: 0, removed: 0, modified: 0, ratio: 0 })
  })

  it("compte les ajouts, retraits et modifications", () => {
    const next = [makeData({ idcc: 1 }), makeData({ idcc: 2, titre: "Nouveau libellé" }), makeData({ idcc: 3 }), makeData({ idcc: 4 }), makeData({ idcc: 6 })]

    expect(computeDaresCcnDiff(base, next)).toMatchObject({
      previous: 5,
      next: 5,
      added: 1,
      removed: 1,
      modified: 1,
      ratio: 3 / 5,
    })
  })

  it("distingue deux entrées de même code mais d'onglets différents", () => {
    const next = [...base, makeData({ idcc: 1, type: "accord" })]

    expect(computeDaresCcnDiff(base, next)).toMatchObject({ added: 1, removed: 0, modified: 0 })
  })

  it("ne divise pas par zéro sur une base vide", () => {
    expect(computeDaresCcnDiff([], base)).toMatchObject({ previous: 0, added: 5, ratio: 0 })
  })
})

describe("parseDaresCcnFile", () => {
  // Une seule lecture du classeur pour toutes les assertions : exceljs lit le fichier en
  // streaming et se montre fragile quand un même processus enchaîne les lectures.
  it("lit les deux onglets, normalise les codes, les drapeaux et les dates", async () => {
    const rows = await parseDaresCcnFile(Readable.from(await readFile(fixture)))

    expect(rows).toHaveLength(15)
    expect(rows.filter((r) => r.type === "branche")).toHaveLength(12)
    expect(rows.filter((r) => r.type === "accord")).toHaveLength(3)

    expect(rows.find((r) => r.idcc === 16)).toMatchObject({
      idcc: 16,
      type: "branche",
      regime: "Général",
      champ_application: "National",
      actif: true,
      nouvel_idcc: null,
      titre_court: "Transports routiers",
    })

    // Convention remplacée : inactive, avec son code successeur
    expect(rows.find((r) => r.idcc === 3225)).toMatchObject({ actif: false, nouvel_idcc: 3230 })

    // `CODEactif` vide sur les codes techniques
    expect(rows.find((r) => r.idcc === 99999)).toMatchObject({ type: "accord", actif: false })

    // Les numéros de série Excel sont convertis en dates
    expect(rows.find((r) => r.idcc === 1)?.date_signature).toEqual(new Date("1936-06-26T00:00:00.000Z"))
    // Une cellule déjà typée date est reprise telle quelle
    expect(rows.find((r) => r.idcc === 804)?.date_signature).toEqual(new Date("1975-10-15T00:00:00.000Z"))
  })
})

describe("runDaresConventionCollectivesImporter", () => {
  useMongo()

  // Lundi 14 décembre 2026. La date est injectée plutôt que l'horloge figée : un `Date`
  // simulé globalement perturbe la lecture du classeur en streaming.
  const LUNDI = new Date("2026-12-14T04:00:00.000Z")

  beforeEach(() => {
    isS3Configured.mockReturnValue(true)
    headS3Object.mockReset()
    getS3ObjectStream.mockReset()
    // Le classeur est servi depuis la mémoire : enchaîner plusieurs lectures de fichier
    // et des requêtes Mongo dans le même processus met exceljs en défaut.
    getS3ObjectStream.mockImplementation(async () => Readable.from(await readFile(fixture)))
    sendSlackAlert.mockClear()
  })

  it("ne fait rien quand le bucket n'est pas configuré", async () => {
    isS3Configured.mockReturnValue(false)

    await expect(runDaresConventionCollectivesImporter(undefined, { now: LUNDI })).resolves.toEqual({ status: "skipped", reason: "s3_not_configured" })
    expect(headS3Object).not.toHaveBeenCalled()
  })

  it("ne fait rien quand aucun fichier n'est déposé, mais alerte", async () => {
    headS3Object.mockResolvedValue(null)

    await expect(runDaresConventionCollectivesImporter(undefined, { now: LUNDI })).resolves.toEqual({ status: "skipped", reason: "missing_file" })
    expect(await getDbCollection("import.meta").countDocuments({})).toBe(0)
    expect(sendSlackAlert).toHaveBeenCalledTimes(1)
  })

  it("importe le fichier déposé et enregistre ses métadonnées", async () => {
    const lastModified = new Date("2026-12-10T08:00:00.000Z")
    headS3Object.mockResolvedValue({ key: KEY, last_modified: lastModified, size: 1234 })

    const result = await runDaresConventionCollectivesImporter(undefined, { now: LUNDI })

    expect(result).toMatchObject({ status: "imported", count: 15 })
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(15)
    expect(await getDbCollection("source.dares.ccn").countDocuments({ "data.actif": true })).toBe(11)

    const meta = await getDbCollection("import.meta").findOne<IImportMetaDares>({ type: "dares_ccn" })
    expect(meta).toMatchObject({
      status: "done",
      resource: { key: KEY, date: lastModified, title: manualSources.dares_ccn.label },
    })

    // Fichier récent : pas d'alerte de péremption
    expect(sendSlackAlert).not.toHaveBeenCalled()
  })

  it("ignore un fichier qui n'est pas plus récent que la version courante", async () => {
    const fileDate = new Date("2026-12-10T08:00:00.000Z")
    await seedCurrentImport([makeData({ idcc: 16 })], { importDate: new Date("2026-12-10T09:00:00.000Z"), fileDate })

    headS3Object.mockResolvedValue({ key: KEY, last_modified: fileDate, size: 1234 })

    await expect(runDaresConventionCollectivesImporter(undefined, { now: LUNDI })).resolves.toEqual({ status: "skipped", reason: "not_newer" })
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(1)
  })

  it("remplace la version courante quand le fichier est plus récent", async () => {
    await seedCurrentImport([makeData({ idcc: 16 }), makeData({ idcc: 18 })], {
      importDate: new Date("2026-11-01T09:00:00.000Z"),
      fileDate: new Date("2026-11-01T08:00:00.000Z"),
    })

    headS3Object.mockResolvedValue({ key: KEY, last_modified: new Date("2026-12-10T08:00:00.000Z"), size: 1234 })

    // 15 lignes face à 2 : l'écart dépasse le seuil, on force pour tester le remplacement
    const result = await runDaresConventionCollectivesImporter(undefined, { force: true, now: LUNDI })

    expect(result).toMatchObject({ status: "imported", count: 15 })
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(15)
    expect(await getDbCollection("import.meta").countDocuments({ type: "dares_ccn", status: "done" })).toBe(2)
  })

  it("refuse un fichier qui s'écarte de plus de 20 % de la version courante", async () => {
    const current = Array.from({ length: 40 }, (_, i) => makeData({ idcc: 9000 + i }))
    await seedCurrentImport(current, {
      importDate: new Date("2026-11-01T09:00:00.000Z"),
      fileDate: new Date("2026-11-01T08:00:00.000Z"),
    })

    headS3Object.mockResolvedValue({ key: KEY, last_modified: new Date("2026-12-10T08:00:00.000Z"), size: 1234 })

    const result = await runDaresConventionCollectivesImporter(undefined, { now: LUNDI })

    expect(result.status).toBe("rejected")
    expect(result).toMatchObject({ reason: "diff_too_large" })
    if (result.status === "rejected") {
      expect(result.diff.ratio).toBeGreaterThanOrEqual(MAX_DIFF_RATIO)
    }

    // La version courante est intacte
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(40)
    expect(await getDbCollection("import.meta").countDocuments({ type: "dares_ccn", status: "failed" })).toBe(1)

    // Lundi : l'alerte part
    expect(sendSlackAlert).toHaveBeenCalledTimes(1)
    expect(sendSlackAlert.mock.calls[0][0].title).toContain("refusé")
  })

  it("accepte l'écart avec forceDiff, sans lever le contrôle de fraîcheur", async () => {
    const current = Array.from({ length: 40 }, (_, i) => makeData({ idcc: 9000 + i }))
    await seedCurrentImport(current, {
      importDate: new Date("2026-11-01T09:00:00.000Z"),
      fileDate: new Date("2026-11-01T08:00:00.000Z"),
    })

    // Fichier inchangé : forcer l'écart ne doit pas suffire à le réimporter
    headS3Object.mockResolvedValue({ key: KEY, last_modified: new Date("2026-11-01T08:00:00.000Z"), size: 1234 })

    await expect(runDaresConventionCollectivesImporter(undefined, { forceDiff: true, now: LUNDI })).resolves.toEqual({ status: "skipped", reason: "not_newer" })
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(40)

    // Fichier plus récent : l'écart est cette fois accepté
    headS3Object.mockResolvedValue({ key: KEY, last_modified: new Date("2026-12-10T08:00:00.000Z"), size: 1234 })

    const result = await runDaresConventionCollectivesImporter(undefined, { forceDiff: true, now: LUNDI })

    expect(result).toMatchObject({ status: "imported", count: 15 })
    expect(await getDbCollection("source.dares.ccn").countDocuments({})).toBe(15)
    expect(sendSlackAlert).not.toHaveBeenCalled()
  })

  it("alerte le lundi quand le fichier déposé a plus de trois mois", async () => {
    const fileDate = new Date("2026-08-01T08:00:00.000Z")
    await seedCurrentImport([makeData({ idcc: 16 })], { importDate: new Date("2026-08-01T09:00:00.000Z"), fileDate })

    headS3Object.mockResolvedValue({ key: KEY, last_modified: fileDate, size: 1234 })

    // Rien à importer, mais la source n'avance plus : l'alerte doit quand même partir.
    await expect(runDaresConventionCollectivesImporter(undefined, { now: LUNDI })).resolves.toEqual({ status: "skipped", reason: "not_newer" })

    expect(sendSlackAlert).toHaveBeenCalledTimes(1)
    expect(sendSlackAlert.mock.calls[0][0].text).toContain("yarn cli source:upload --source dares_ccn")
  })
})

describe("alertOnRejectedDiff", () => {
  const diff = { previous: 40, next: 15, added: 15, removed: 40, modified: 0, ratio: 55 / 40 }

  beforeEach(() => {
    sendSlackAlert.mockClear()
  })

  it("publie la marche à suivre le lundi", async () => {
    await alertOnRejectedDiff(diff, new Date("2026-12-14T04:00:00.000Z"))

    expect(sendSlackAlert).toHaveBeenCalledTimes(1)

    const { title, text } = sendSlackAlert.mock.calls[0][0]

    expect(title).toContain("refusé")
    expect(text).toContain("15 ajouts, 40 retraits, 0 modifications sur 40 entrées")
    expect(text).toContain("yarn cli import:dares_ccn --force-diff")
    expect(text).toContain(`au-delà du seuil de ${MAX_DIFF_RATIO * 100} %`)
  })

  it("ne répète pas l'alerte hors du lundi", async () => {
    await alertOnRejectedDiff(diff, new Date("2026-12-15T04:00:00.000Z"))

    expect(sendSlackAlert).not.toHaveBeenCalled()
  })
})
