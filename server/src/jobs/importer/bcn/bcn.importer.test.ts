import { useMongo } from "@tests/mongo.test.utils.js"
import { createReadStream, readFileSync } from "fs"
import { addJob } from "job-processor"
import nock, { cleanAll, disableNetConnect, enableNetConnect } from "nock"
import { dirname, join } from "path"
import type { IBcn_N51_FormationDiplome } from "shared/models/source/bcn/source.bcn.model"
import { fileURLToPath } from "url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { runBcnImporter } from "./bcn.importer.js"

vi.mock("job-processor", async (importOriginal) => {
  const mod = await importOriginal<typeof import("job-processor")>()
  return {
    ...mod,
    addJob: vi.fn().mockResolvedValue(undefined),
  }
})

const DEPOT_ORIGIN = "https://fichiers.numerique.gouv.fr"
const CHILDREN_PATH = "/api/v1.0/items/61f6e03a-0ce2-4f5a-8116-ec65bd8dc8d1/children/"

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures/sample")

const DEPOT_FILES = [
  "n_formation_diplome.csv",
  "n_formation_diplome_enquete_51.csv",
  "n_niveau_formation_diplome.csv",
  "v_formation_diplome.csv",
  "n_cite_2013_domaine_detaille.csv",
  "n_cite_domaine_formation.csv",
  "n_diplome_sise.csv",
  "n_groupe_specialite.csv",
  "n_lettre_specialite.csv",
  "n_nature_formation_diplome.csv",
  "n_niveau_interministeriel.csv",
  "n_niveau_qualification_rncp.csv",
]

function mediaPath(filename: string): string {
  return `/media/item/${filename}/${filename}`
}

/**
 * Le dépôt republie les fichiers sous de nouveaux identifiants : le listing est la seule source de
 * vérité pour les URLs de téléchargement.
 */
function mockDepot({ files = DEPOT_FILES, overrides = {} }: { files?: string[]; overrides?: Record<string, string> } = {}) {
  nock(DEPOT_ORIGIN)
    .get(CHILDREN_PATH)
    .query({ page_size: "200" })
    .reply(200, {
      next: null,
      results: files.map((filename) => ({ title: filename, type: "file", url: `${DEPOT_ORIGIN}${mediaPath(filename)}` })),
    })

  for (const filename of files) {
    const override = overrides[filename] ?? null

    nock(DEPOT_ORIGIN)
      .persist()
      .get(mediaPath(filename))
      .reply(200, () => (override === null ? createReadStream(join(fixturesDir, filename)) : override))
  }
}

function headerOnly(filename: string, keptKey: string): string {
  const content = readFileSync(join(fixturesDir, filename), "utf8")
  // `.gitattributes` impose `eol=lf` : les fixtures sont stockées en LF, quelles que soient les fins
  // de ligne au moment où on les écrit. On découpe donc indifféremment LF et CRLF.
  const [header, ...rows] = content.split(/\r?\n/)
  const kept = rows.find((row) => row.startsWith(`${keptKey};`))

  if (kept === undefined) {
    throw new Error(`fixture ${filename} has no row for key ${keptKey}`)
  }

  // Le dépôt, lui, sert du CRLF : on le réémet pour que ce chemin reste couvert.
  return [header, kept, ""].join("\r\n")
}

describe("runBcnImporter", () => {
  useMongo()

  beforeEach(() => {
    vi.useFakeTimers()
    disableNetConnect()

    return () => {
      vi.useRealTimers()
      cleanAll()
      enableNetConnect()
    }
  })

  afterEach(() => {
    vi.mocked(addJob).mockClear()
  })

  it("should import Bcn sources", async () => {
    const date = new Date("2023-04-08T22:00:00.000Z")
    vi.setSystemTime(date)
    mockDepot()

    const stats = await runBcnImporter()

    const coll = getDbCollection("source.bcn")
    const data = await coll.find({}).toArray()

    expect(data.length).toBe(59)
    expect(data.map((datum) => ({ ...datum, _id: "ObjectId" })).filter((datum) => datum.source === "N_FORMATION_DIPLOME")).toMatchSnapshot()
    expect(data.map((datum) => ({ ...datum, _id: "ObjectId" })).filter((datum) => datum.source === "N_FORMATION_DIPLOME_ENQUETE_51")).toMatchSnapshot()
    expect(data.map((datum) => ({ ...datum, _id: "ObjectId" })).filter((datum) => datum.source === "N_NIVEAU_FORMATION_DIPLOME")).toMatchSnapshot()
    expect(data.map((datum) => ({ ...datum, _id: "ObjectId" })).filter((datum) => datum.source === "V_FORMATION_DIPLOME")).toMatchSnapshot()

    expect(stats).toEqual({
      N_FORMATION_DIPLOME: 12,
      N_FORMATION_DIPLOME_ENQUETE_51: 10,
      N_NIVEAU_FORMATION_DIPLOME: 25,
      V_FORMATION_DIPLOME: 12,
      INDICATEUR_CONTINUITE: { anciens: 2, nouveaux: 0 },
    })
    expect(addJob).toHaveBeenCalledTimes(1)
    expect(addJob).toHaveBeenCalledWith({ name: "indicateurs:source_kit_apprentissage:update" })
  })

  it("should read UTF-8 accents and reconstruct the joined columns", async () => {
    vi.setSystemTime(new Date("2023-04-08T22:00:00.000Z"))
    mockDepot()

    await runBcnImporter()

    const formation = await getDbCollection("source.bcn").findOne<IBcn_N51_FormationDiplome>({ source: "N_FORMATION_DIPLOME_ENQUETE_51", "data.FORMATION_DIPLOME": "13531415" })

    expect(formation?.data).toMatchObject({
      // Les colonnes jointes, absentes des CSV du dépôt, sont reconstituées par jointure.
      N_NIVEAU_FORMATION_DIPLOME_LIBELLE_100: expect.any(String),
      N_GROUPE_SPECIALITE_LIBELLE_LONG: expect.any(String),
      N_NIVEAU_QUALIFICATION_RNCP_LIBELLE_LONG: expect.any(String),
      // Les dates du dépôt (`1993-09-02 00:00:00`) sont normalisées au format attendu par l'aval.
      DATE_OUVERTURE: expect.stringMatching(/^\d{2}\/\d{2}\/\d{4}$/),
    })
    // L'ancien export était en latin1 et doublement encodé : les accents arrivent désormais intacts.
    expect(formation?.data.LIBELLE_LONG_200).toContain("CONTRÔLE")
  })

  it("should set a joined column to null when the key is missing from the join table", async () => {
    vi.setSystemTime(new Date("2023-04-08T22:00:00.000Z"))
    mockDepot({
      // `520` reste dans la table de jointure, les autres domaines n'y sont plus.
      overrides: { "n_cite_domaine_formation.csv": headerOnly("n_cite_domaine_formation.csv", "520") },
    })

    await runBcnImporter()

    const data = await getDbCollection("source.bcn").find({ source: "V_FORMATION_DIPLOME" }).toArray()
    const libelles = new Set(data.map((datum) => ("N_CITE_DOMAINE_FORMATION_LIBELLE_EDITION" in datum.data ? datum.data.N_CITE_DOMAINE_FORMATION_LIBELLE_EDITION : undefined)))

    expect(data.length).toBe(12)
    expect(libelles.has(null)).toBe(true)
  })

  it("should throw an explicit error when a source file is missing from the depot", async () => {
    vi.setSystemTime(new Date("2023-04-18T22:00:00.000Z"))
    mockDepot({ files: DEPOT_FILES.filter((filename) => filename !== "n_formation_diplome.csv") })

    await expect(runBcnImporter()).rejects.toThrowError("import.bcn: unable to runBcnImporter")

    const importMeta = await getDbCollection("import.meta").findOne({ type: "bcn" })
    expect(importMeta?.status).toBe("failed")
    expect(addJob).toHaveBeenCalledTimes(0)
  })
})
