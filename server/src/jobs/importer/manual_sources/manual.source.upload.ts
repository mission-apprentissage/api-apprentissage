import { open } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"

import { internal } from "@hapi/boom"

import parentLogger from "@/services/logger.js"
import type { IS3ObjectMeta } from "@/services/s3/s3.service.js"
import { isS3Configured, putS3ObjectFromFile } from "@/services/s3/s3.service.js"
import type { IManualSourceName } from "./manual.sources.js"
import { isManualSourceName, manualSourceNames, manualSources } from "./manual.sources.js"

const logger = parentLogger.child({ module: "import:manual_source" })

// Un .xlsx est une archive ZIP : "PK\x03\x04". Vérification volontairement minimale, elle
// n'est là que pour éviter de publier une page d'erreur HTML enregistrée par mégarde.
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])

async function assertIsXlsx(filePath: string): Promise<void> {
  const handle = await open(filePath, "r")

  try {
    const buffer = Buffer.alloc(ZIP_MAGIC.length)
    const { bytesRead } = await handle.read(buffer, 0, ZIP_MAGIC.length, 0)

    if (bytesRead < ZIP_MAGIC.length || !buffer.equals(ZIP_MAGIC)) {
      throw internal("import.manual_source: le fichier n'est pas un .xlsx (signature ZIP absente)", { filePath })
    }
  } finally {
    await handle.close()
  }
}

export type IUploadManualSourceOptions = {
  source: string
  file: string
}

/**
 * Dépose un fichier local sur le bucket sous le nom générique de la source.
 * Prévu pour être joué à la main depuis un poste : `yarn cli source:upload`.
 */
export async function uploadManualSource({ source, file }: IUploadManualSourceOptions): Promise<IS3ObjectMeta> {
  if (!isManualSourceName(source)) {
    throw internal("import.manual_source: source inconnue", { source, expected: manualSourceNames })
  }

  if (!isS3Configured()) {
    throw internal("import.manual_source: le bucket n'est pas configuré (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY)")
  }

  const filePath = isAbsolute(file) ? file : resolve(process.cwd(), file)

  await assertIsXlsx(filePath)

  const sourceName: IManualSourceName = source
  const { key, contentType, label } = manualSources[sourceName]

  logger.info({ source: sourceName, filePath, key }, "dépôt du fichier source sur le bucket")

  const meta = await putS3ObjectFromFile(key, filePath, contentType)

  logger.info({ source: sourceName, key, size: meta.size, last_modified: meta.last_modified }, `"${label}" déposé`)

  return meta
}
