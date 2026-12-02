import type { ReadStream } from "node:fs"

import { internal } from "@hapi/boom"
import axios from "axios"
import axiosRetry, { exponentialDelay, isNetworkOrIdempotentRequestError } from "axios-retry"
import { $ZodError, prettifyError } from "zod/v4/core"
import { z } from "zod/v4-mini"

import { withCause } from "@/services/errors/withCause.js"
import { downloadFileAsStream } from "@/utils/apiUtils.js"

// Le portail BCN Consultation (https://bcn.depp.education.fr) est hors service depuis le 03/11/2026 :
// son export CSV répond en 503. Le ministère publie désormais les mêmes tables en CSV nus sur le dépôt
// de fichiers public, sans authentification et avec une mise à jour hebdomadaire (labonnealternance#5967).
const DEPOT_BASE_URL = "https://fichiers.numerique.gouv.fr"

// Les URLs de téléchargement sont lues dans le JSON du listing, donc fournies par le distant. Axios
// ignore `baseURL` dès que l'URL est absolue : sans cette borne, un listing altéré redirigerait le
// téléchargement vers n'importe quel hôte.
const DEPOT_ORIGIN = new URL(DEPOT_BASE_URL).origin

// Dossier « BCN » du dépôt de fichiers. Les fichiers qu'il contient sont republiés sous de nouveaux
// identifiants à chaque mise à jour : ils sont donc résolus par nom, jamais codés en dur.
const DEPOT_FOLDER_ID = "61f6e03a-0ce2-4f5a-8116-ec65bd8dc8d1"

const DEPOT_PAGE_SIZE = 200

// Le dossier contient ~760 fichiers : la borne protège d'une pagination qui ne se terminerait pas.
const DEPOT_MAX_PAGES = 50

const client = axios.create({
  baseURL: DEPOT_BASE_URL,
  timeout: 300_000,
})

// Le dépôt ne sert que des GET idempotents : la politique de retry par défaut suffit, contrairement à
// l'ancien export CSV qui exigeait de rejouer des POST.
axiosRetry(client, {
  retries: 3,
  retryDelay: exponentialDelay,
  retryCondition: isNetworkOrIdempotentRequestError,
})

const zDepotChildren = z.object({
  next: z.nullable(z.string()),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      type: z.string(),
    })
  ),
})

/**
 * Nom de fichier du dépôt -> URL de téléchargement.
 */
export type IBcnFileIndex = ReadonlyMap<string, string>

export async function fetchBcnFileIndex(): Promise<IBcnFileIndex> {
  const index = new Map<string, string>()

  let url: string | null = `/api/v1.0/items/${DEPOT_FOLDER_ID}/children/?page_size=${DEPOT_PAGE_SIZE}`
  let page = 0
  let data: unknown

  try {
    while (url !== null) {
      if (page >= DEPOT_MAX_PAGES) {
        throw internal("api.bcn: too many pages while listing depot files", { page, url })
      }

      const response = await client.get<unknown>(url)
      data = response.data
      const children = zDepotChildren.parse(data)

      for (const item of children.results) {
        if (item.type === "file") {
          index.set(item.title, item.url)
        }
      }

      url = children.next
      page++
    }
  } catch (error) {
    if (error instanceof $ZodError) {
      throw withCause(
        internal("api.bcn: unable to fetchBcnFileIndex; unexpected api data", {
          url,
          data,
          formattedError: prettifyError(error),
        }),
        error
      )
    }

    throw withCause(internal("api.bcn: unable to fetchBcnFileIndex", { url }), error)
  }

  if (index.size === 0) {
    throw internal("api.bcn: depot file listing is empty")
  }

  return index
}

function assertDepotOrigin(filename: string, url: string): void {
  let origin: string

  try {
    origin = new URL(url, DEPOT_BASE_URL).origin
  } catch {
    throw internal("api.bcn: malformed file url", { filename, url })
  }

  if (origin !== DEPOT_ORIGIN) {
    throw internal("api.bcn: unexpected file origin", { filename, url, expected: DEPOT_ORIGIN })
  }
}

export async function fetchBcnFile(index: IBcnFileIndex, filename: string): Promise<ReadStream> {
  const url = index.get(filename) ?? null

  if (url === null) {
    throw internal("api.bcn: unable to resolve file", { filename, availableFiles: index.size })
  }

  assertDepotOrigin(filename, url)

  try {
    const response = await client.get<ReadStream>(url, { responseType: "stream" })

    return await downloadFileAsStream(response.data, filename)
  } catch (error) {
    throw withCause(internal("api.bcn: unable to fetchBcnFile", { filename, url }), error)
  }
}
