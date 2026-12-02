import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import { internal } from "@hapi/boom"
import { parse } from "csv-parse"
import { addJob } from "job-processor"
import { ObjectId } from "mongodb"
import type { ImportStatus } from "shared"
import type { IBcn_N_FormationDiplome, ISourceBcn } from "shared/models/source/bcn/source.bcn.model"
import { zBcnBySource } from "shared/models/source/bcn/source.bcn.model"
import { $ZodError } from "zod/v4/core"
import { z } from "zod/v4-mini"
import type { IBcnFileIndex } from "@/services/apis/bcn/bcn.js"
import { fetchBcnFile, fetchBcnFileIndex } from "@/services/apis/bcn/bcn.js"
import { withCause } from "@/services/errors/withCause.js"
import parentLogger from "@/services/logger.js"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import type { CsvRecordContext } from "@/utils/csvUtils.js"
import { createBatchTransformStream } from "@/utils/streamUtils.js"

const logger = parentLogger.child({ module: "import:bcn" })

/**
 * Colonne jointe que l'ancien export CSV fournissait via `withForeign=true`, et que le dépôt de
 * fichiers ne publie pas : les CSV du dépôt sont des exports de table bruts. Les modèles Zod la
 * déclarent `nullable` mais pas `optional` : elle doit être reconstituée, à `null` si la clé est
 * absente de la table de jointure.
 */
type IBcnJoin = {
  /** Colonne produite dans `data`, telle que l'ancien export la nommait. */
  readonly target: string
  /** Colonne de l'enregistrement courant qui porte la clé de jointure. */
  readonly localKey: string
  readonly file: string
  readonly keyColumn: string
  readonly valueColumn: string
}

function joinCacheKey(join: IBcnJoin): string {
  return `${join.file}:${join.keyColumn}:${join.valueColumn}`
}

// Jointures portées par `V_FORMATION_DIPLOME`, donc aussi par `N_FORMATION_DIPLOME` et
// `N_FORMATION_DIPLOME_ENQUETE_51` dont les modèles l'étendent.
const FORMATION_DIPLOME_JOINS: readonly IBcnJoin[] = [
  {
    target: "N_NIVEAU_FORMATION_DIPLOME_LIBELLE_100",
    localKey: "NIVEAU_FORMATION_DIPLOME",
    file: "n_niveau_formation_diplome.csv",
    keyColumn: "NIVEAU_FORMATION_DIPLOME",
    valueColumn: "LIBELLE_100",
  },
  {
    target: "N_GROUPE_SPECIALITE_LIBELLE_LONG",
    localKey: "GROUPE_SPECIALITE",
    file: "n_groupe_specialite.csv",
    keyColumn: "GROUPE_SPECIALITE",
    valueColumn: "LIBELLE_LONG",
  },
  {
    target: "N_LETTRE_SPECIALITE_LIBELLE_LONG",
    localKey: "LETTRE_SPECIALITE",
    file: "n_lettre_specialite.csv",
    keyColumn: "LETTRE_SPECIALITE",
    valueColumn: "LIBELLE_LONG",
  },
  {
    target: "N_NATURE_FORMATION_DIPLOME_LIBELLE_100",
    localKey: "NATURE_FORMATION_DIPLOME",
    file: "n_nature_formation_diplome.csv",
    keyColumn: "NATURE_FORMATION_DIPLOME",
    valueColumn: "LIBELLE_100",
  },
  {
    target: "N_CITE_DOMAINE_FORMATION_LIBELLE_EDITION",
    localKey: "CITE_DOMAINE_FORMATION",
    file: "n_cite_domaine_formation.csv",
    keyColumn: "CITE_DOMAINE_FORMATION",
    valueColumn: "LIBELLE_EDITION",
  },
  {
    target: "N_NIVEAU_QUALIFICATION_RNCP_LIBELLE_LONG",
    localKey: "NIVEAU_QUALIFICATION_RNCP",
    file: "n_niveau_qualification_rncp.csv",
    keyColumn: "NIVEAU_QUALIFICATION_RNCP",
    valueColumn: "LIBELLE_LONG",
  },
]

const CITE_2013_DOMAINE_DETAILLE_JOIN: IBcnJoin = {
  target: "N_CITE_2013_DOMAINE_DETAILL_LIBELLE_EDITION",
  localKey: "CITE_DOMAINE_DETAILLE",
  file: "n_cite_2013_domaine_detaille.csv",
  keyColumn: "CITE_DOMAINE_DETAILLE",
  valueColumn: "LIBELLE_EDITION",
}

const BCN_SOURCES: Record<ISourceBcn["source"], { readonly file: string; readonly joins: readonly IBcnJoin[] }> = {
  N_FORMATION_DIPLOME: {
    file: "n_formation_diplome.csv",
    joins: [...FORMATION_DIPLOME_JOINS, CITE_2013_DOMAINE_DETAILLE_JOIN],
  },
  N_FORMATION_DIPLOME_ENQUETE_51: {
    file: "n_formation_diplome_enquete_51.csv",
    joins: [
      ...FORMATION_DIPLOME_JOINS,
      CITE_2013_DOMAINE_DETAILLE_JOIN,
      {
        target: "N_DIPLOME_SISE_LIBELLE_INTITULE_1",
        localKey: "DIPLOME_SISE",
        file: "n_diplome_sise.csv",
        keyColumn: "DIPLOME_SISE",
        valueColumn: "LIBELLE_INTITULE_1",
      },
    ],
  },
  N_NIVEAU_FORMATION_DIPLOME: {
    file: "n_niveau_formation_diplome.csv",
    joins: [
      {
        target: "N_NIVEAU_INTERMINISTERIEL_LIBELLE_LONG",
        localKey: "NIVEAU_INTERMINISTERIEL",
        file: "n_niveau_interministeriel.csv",
        keyColumn: "NIVEAU_INTERMINISTERIEL",
        valueColumn: "LIBELLE_LONG",
      },
      {
        target: "N_NIVEAU_QUALIFICATION_RNCP_LIBELLE_LONG",
        localKey: "NIVEAU_QUALIFICATION_RNCP",
        file: "n_niveau_qualification_rncp.csv",
        keyColumn: "NIVEAU_QUALIFICATION_RNCP",
        valueColumn: "LIBELLE_LONG",
      },
    ],
  },
  V_FORMATION_DIPLOME: {
    file: "v_formation_diplome.csv",
    joins: FORMATION_DIPLOME_JOINS,
  },
}

// Le dépôt sort les dates au format SQL (`2021-11-08 00:00:00`) là où l'ancien export les donnait en
// `08/11/2021`. L'aval (`parseNullableParisLocalDate`) attend `dd/MM/yyyy` : on normalise à l'import
// plutôt que de toucher aux modèles.
const DEPOT_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})(?: \d{2}:\d{2}:\d{2})?$/

// Les colonnes entières (années de session, compteurs de MEF, identifiants de document) sortent du
// dépôt en flottants (`1996.0`). Aucune valeur du dépôt n'a de décimale non nulle.
const DEPOT_INTEGER_FLOAT_REGEX = /^(\d+)\.0+$/

function normalizeColumnName(name: string): string {
  // Les en-têtes du dépôt sont en minuscules, l'ancien export les donnait en majuscules.
  // Le point, qui préfixait les colonnes jointes (`N_GROUPE_SPECIALITE.LIBELLE_LONG`), reste
  // remplacé : c'est un caractère réservé par MongoDB.
  return name.trim().toUpperCase().replaceAll(".", "_")
}

function normalizeValue(value: string | undefined | null): string | null {
  const trimmed = value?.trim()

  if (!trimmed) {
    return null
  }

  const date = DEPOT_DATE_REGEX.exec(trimmed)
  if (date !== null) {
    return `${date[3]}/${date[2]}/${date[1]}`
  }

  const integer = DEPOT_INTEGER_FLOAT_REGEX.exec(trimmed)
  if (integer !== null) {
    return integer[1]
  }

  return trimmed
}

function createBcnCsvParser(onRecord?: (record: Record<string, string>, context: CsvRecordContext) => unknown) {
  return parse({
    // Les CSV du dépôt sont en UTF-8 avec BOM, et non plus en latin1.
    bom: true,
    columns: (header: string[]) => header.map(normalizeColumnName),
    // Les colonnes techniques du dépôt (`ID`, `CREATED_AT`, `STATUT_ID`…) sont déclarées en en-tête et
    // retirées par Zod, qui ignore les clés inconnues.
    relax_column_count: true,
    delimiter: ";",
    trim: true,
    onRecord:
      onRecord === undefined
        ? undefined
        : // `columns` n'est pas déclaré par CastingContext, cf. CsvRecordContext.
          (record, context) => onRecord(record as Record<string, string>, context as CsvRecordContext),
  })
}

type IBcnJoinMaps = ReadonlyMap<string, ReadonlyMap<string, string | null>>

/**
 * Les colonnes jointes sont `nullable` dans les modèles : si une jointure cesse de résoudre, Zod
 * laisse passer, le job atteint `done` et la dégradation est invisible. Or ces colonnes alimentent
 * la réponse publique de l'API (`domaines.nsf.cfd.intitule`, `intitule.niveau.cfd.libelle`,
 * `type.nature.cfd.libelle`). On compte donc les résolutions pour détecter une jointure muette.
 */
type IBcnJoinUsage = Map<string, { readonly join: IBcnJoin; attempted: number; resolved: number }>

function createJoinUsage(joins: readonly IBcnJoin[]): IBcnJoinUsage {
  const usage: IBcnJoinUsage = new Map()

  for (const join of joins) {
    const cacheKey = joinCacheKey(join)

    if (!usage.has(cacheKey)) {
      usage.set(cacheKey, { join, attempted: 0, resolved: 0 })
    }
  }

  return usage
}

/**
 * Le compte est agrégé sur les 4 sources, pas par source : une table principale peut légitimement
 * n'avoir aucune ligne qui tombe dans une table de jointure donnée. Seule une jointure qui ne
 * résout rien du tout, alors qu'elle a reçu des clés, signale une rupture.
 */
function assertJoinsResolved(usage: IBcnJoinUsage): void {
  for (const { join, attempted, resolved } of usage.values()) {
    if (attempted > 0 && resolved === 0) {
      throw internal("import.bcn: join resolved nothing", {
        file: join.file,
        keyColumn: join.keyColumn,
        valueColumn: join.valueColumn,
        attempted,
      })
    }
  }
}

/**
 * Les tables de jointure sont petites (quelques centaines de lignes, hors `n_diplome_sise`) : on les
 * charge en mémoire avant de streamer la table principale. Seules deux colonnes sont retenues.
 */
async function loadJoinMaps(index: IBcnFileIndex, joins: readonly IBcnJoin[]): Promise<IBcnJoinMaps> {
  const maps = new Map<string, Map<string, string | null>>()

  for (const join of joins) {
    const cacheKey = joinCacheKey(join)

    if (maps.has(cacheKey)) {
      continue
    }

    const map = new Map<string, string | null>()
    const stream = await fetchBcnFile(index, join.file)

    await pipeline(stream, createBcnCsvParser(), async (records: AsyncIterable<Record<string, string>>) => {
      for await (const record of records) {
        const key = normalizeValue(record[join.keyColumn])

        if (key === null || map.has(key)) {
          continue
        }

        map.set(key, normalizeValue(record[join.valueColumn]))
      }
    })

    if (map.size === 0) {
      throw internal("import.bcn: empty join table", { file: join.file, keyColumn: join.keyColumn })
    }

    // Une `valueColumn` renommée en amont laisse la map pleine de clés mais vide de valeurs :
    // `map.size` ne détecte pas ce cas, et toutes les colonnes jointes vaudraient `null`.
    if (![...map.values()].some((value) => value !== null)) {
      throw internal("import.bcn: join table has no value", { file: join.file, valueColumn: join.valueColumn })
    }

    maps.set(cacheKey, map)
  }

  return maps
}

function getNouveauDiplomes(data: Record<string, string | null>): string[] {
  const result = new Set<string>()
  for (const key of Object.keys(data)) {
    if (key.startsWith("NOUVEAU_DIPLOME_")) {
      const value = data[key]
      if (value) result.add(value)
    }
  }
  return Array.from(result)
}

function getAncienDiplomes(data: Record<string, string | null>): string[] {
  const result = new Set<string>()
  for (const key of Object.keys(data)) {
    if (key.startsWith("ANCIEN_DIPLOME_")) {
      const value = data[key]
      if (value) result.add(value)
    }
  }
  return Array.from(result)
}

async function importBcnSource(index: IBcnFileIndex, joinMaps: IBcnJoinMaps, joinUsage: IBcnJoinUsage, source: ISourceBcn["source"], date: Date): Promise<number> {
  logger.info({ source }, "fetching BCN data")

  try {
    const zod = zBcnBySource[source] ?? null
    const descriptor = BCN_SOURCES[source] ?? null

    if (zod === null || descriptor === null) {
      throw internal("import.bcn: unexpected source", { source })
    }

    const stream = await fetchBcnFile(index, descriptor.file)

    logger.info({ source }, "parsing BCN data")

    await pipeline(
      stream,
      createBcnCsvParser((record, context) => {
        const { columns } = context

        const normalized: Record<string, string | null> = {}
        for (const column of columns) {
          normalized[column.name] = normalizeValue(record[column.name])
        }

        // `ANCIEN_DIPLOMES` et `NOUVEAU_DIPLOMES`, posés plus bas, portent des tableaux :
        // l'accumulateur ne peut pas se limiter à `string | null`.
        const data: Record<string, string | string[] | null> = {}
        for (const [name, value] of Object.entries(normalized)) {
          if (name.startsWith("ANCIEN_DIPLOME_") || name.startsWith("NOUVEAU_DIPLOME_")) {
            continue
          }
          data[name] = value
        }

        for (const join of descriptor.joins) {
          const key = normalized[join.localKey] ?? null

          if (key === null) {
            data[join.target] = null
            continue
          }

          const cacheKey = joinCacheKey(join)
          const map = joinMaps.get(cacheKey) ?? null
          const usage = joinUsage.get(cacheKey)

          if (usage !== undefined) {
            usage.attempted += 1

            // `has` et non la valeur : une valeur vide dans la table de jointure est une donnée
            // légitime, alors qu'une clé absente est le symptôme qu'on cherche.
            if (map?.has(key) === true) {
              usage.resolved += 1
            }
          }

          data[join.target] = map?.get(key) ?? null
        }

        if (source === "N_FORMATION_DIPLOME") {
          data["ANCIEN_DIPLOMES"] = getAncienDiplomes(normalized)
          data["NOUVEAU_DIPLOMES"] = getNouveauDiplomes(normalized)
        }

        try {
          return zod.parse({
            _id: new ObjectId(),
            source,
            date,
            data,
          })
        } catch (error) {
          if (error instanceof $ZodError) {
            throw internal("import.bcn: error when parsing", {
              source,
              error: z.treeifyError(error),
              record,
              data,
              columns,
            })
          }

          throw error
        }
      }),
      createBatchTransformStream({ size: 100 }),
      new Transform({
        objectMode: true,
        async transform(chunk, _encoding, callback) {
          try {
            await getDbCollection("source.bcn").insertMany(chunk)
            callback()
          } catch (error) {
            callback(withCause(internal("import.bcn: error when inserting"), error))
          }
        },
      })
    )

    const count = await getDbCollection("source.bcn").countDocuments({ date, source })

    if (count === 0) {
      throw internal("import.bcn: no data imported", { source })
    }

    await getDbCollection("source.bcn").deleteMany({
      source,
      date: { $ne: date },
    })

    return count
  } catch (error) {
    await getDbCollection("source.bcn").deleteMany({ date })
    throw withCause(internal("import.bcn: unable to importBcnSource", { source }), error)
  }
}

export async function indicateurDiplomeContinuity(importDate: Date): Promise<{ anciens: number; nouveaux: number }> {
  const cursor = getDbCollection("source.bcn").find<IBcn_N_FormationDiplome>({
    source: "N_FORMATION_DIPLOME",
    date: importDate,
  })

  const continuity = new Map<string, Map<string, { fromAncien: boolean; fromNouveau: boolean }>>()
  for await (const doc of cursor) {
    for (const ancienDiplome of doc.data.ANCIEN_DIPLOMES) {
      const nouveauDiplome = doc.data.FORMATION_DIPLOME
      if (!continuity.has(ancienDiplome)) {
        continuity.set(ancienDiplome, new Map())
      }
      if (!continuity.get(ancienDiplome)?.has(nouveauDiplome)) {
        continuity.get(ancienDiplome)!.set(nouveauDiplome, { fromAncien: false, fromNouveau: false })
      }
      continuity.get(ancienDiplome)!.get(nouveauDiplome)!.fromNouveau = true
    }

    for (const nouveauDiplome of doc.data.NOUVEAU_DIPLOMES) {
      const ancienDiplome = doc.data.FORMATION_DIPLOME
      if (!continuity.has(ancienDiplome)) {
        continuity.set(ancienDiplome, new Map())
      }
      if (!continuity.get(ancienDiplome)?.has(nouveauDiplome)) {
        continuity.get(ancienDiplome)!.set(nouveauDiplome, { fromAncien: false, fromNouveau: false })
      }
      continuity.get(ancienDiplome)!.get(nouveauDiplome)!.fromAncien = true
    }
  }

  const indicateur = { anciens: 0, nouveaux: 0 }
  for (const [, map] of continuity) {
    for (const [, { fromAncien, fromNouveau }] of map) {
      if (!fromAncien) {
        indicateur.anciens++
      }
      if (!fromNouveau) {
        indicateur.nouveaux++
      }
    }
  }

  return indicateur
}

export async function runBcnImporter(): Promise<Record<string, unknown>> {
  const importDate = new Date()

  const importId = new ObjectId()

  try {
    await getDbCollection("import.meta").insertOne({
      _id: importId,
      import_date: importDate,
      type: "bcn",
      status: "pending",
    })

    const index = await fetchBcnFileIndex()

    // Les tables de jointure sont partagées entre les 4 sources : on les charge une seule fois.
    const joins = Object.values(BCN_SOURCES).flatMap((descriptor) => [...descriptor.joins])
    const joinMaps = await loadJoinMaps(index, joins)
    const joinUsage = createJoinUsage(joins)

    const statsBySource: Record<string, unknown> = {}

    statsBySource["N_FORMATION_DIPLOME"] = await importBcnSource(index, joinMaps, joinUsage, "N_FORMATION_DIPLOME", importDate)
    statsBySource["N_FORMATION_DIPLOME_ENQUETE_51"] = await importBcnSource(index, joinMaps, joinUsage, "N_FORMATION_DIPLOME_ENQUETE_51", importDate)
    statsBySource["N_NIVEAU_FORMATION_DIPLOME"] = await importBcnSource(index, joinMaps, joinUsage, "N_NIVEAU_FORMATION_DIPLOME", importDate)
    statsBySource["V_FORMATION_DIPLOME"] = await importBcnSource(index, joinMaps, joinUsage, "V_FORMATION_DIPLOME", importDate)

    assertJoinsResolved(joinUsage)

    statsBySource["INDICATEUR_CONTINUITE"] = await indicateurDiplomeContinuity(importDate)

    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "done" } })

    await addJob({ name: "indicateurs:source_kit_apprentissage:update" })

    return statsBySource
  } catch (error) {
    await getDbCollection("import.meta").updateOne({ _id: importId }, { $set: { status: "failed" } })
    throw withCause(internal("import.bcn: unable to runBcnImporter"), error, "fatal")
  }
}

export async function getBcnImporterStatus(): Promise<ImportStatus> {
  const [lastImport, lastSuccess] = await Promise.all([
    await getDbCollection("import.meta").findOne({ type: "bcn" }, { sort: { import_date: -1 } }),
    await getDbCollection("import.meta").findOne({ type: "bcn", status: "done" }, { sort: { import_date: -1 } }),
  ])

  return {
    last_import: lastImport?.import_date ?? null,
    last_success: lastSuccess?.import_date ?? null,
    status: lastImport?.status ?? "pending",
    resources: [],
  }
}
