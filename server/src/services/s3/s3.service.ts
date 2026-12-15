import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import type { Readable } from "node:stream"

import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { internal } from "@hapi/boom"

import config from "@/config.js"
import { withCause } from "@/services/errors/withCause.js"

export type IS3ObjectMeta = {
  key: string
  last_modified: Date
  size: number
}

type S3Config = {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle: boolean
}

let client: S3Client | null = null

function readS3Config(): S3Config | null {
  const { endpoint, bucket, accessKeyId, secretAccessKey, region, forcePathStyle } = config.s3

  if (endpoint === null || bucket === null || accessKeyId === null || secretAccessKey === null) {
    return null
  }

  return { endpoint, bucket, accessKeyId, secretAccessKey, region, forcePathStyle }
}

export function isS3Configured(): boolean {
  return readS3Config() !== null
}

function requireS3Config(): S3Config {
  const s3Config = readS3Config()

  if (s3Config === null) {
    throw internal("s3: configuration manquante (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY)")
  }

  return s3Config
}

function getS3Client(s3Config: S3Config): S3Client {
  if (client === null) {
    client = new S3Client({
      endpoint: s3Config.endpoint,
      region: s3Config.region,
      forcePathStyle: s3Config.forcePathStyle,
      credentials: {
        accessKeyId: s3Config.accessKeyId,
        secretAccessKey: s3Config.secretAccessKey,
      },
    })
  }

  return client
}

export function closeS3Client(): void {
  client?.destroy()
  client = null
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false

  const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } }

  return name === "NotFound" || name === "NoSuchKey" || $metadata?.httpStatusCode === 404
}

/**
 * Métadonnées de l'objet, ou `null` s'il n'existe pas.
 * Toute autre erreur (bucket inconnu, credentials invalides, réseau) remonte :
 * un objet absent et un accès cassé ne doivent pas se traiter pareil.
 */
export async function headS3Object(key: string): Promise<IS3ObjectMeta | null> {
  const s3Config = requireS3Config()

  try {
    const response = await getS3Client(s3Config).send(new HeadObjectCommand({ Bucket: s3Config.bucket, Key: key }))

    if (response.LastModified == null) {
      throw internal("s3: LastModified absent de la réponse HeadObject", { key })
    }

    return {
      key,
      last_modified: response.LastModified,
      size: response.ContentLength ?? 0,
    }
  } catch (error) {
    if (isNotFound(error)) return null

    throw withCause(internal("s3: impossible de lire les métadonnées de l'objet", { key }), error)
  }
}

export async function getS3ObjectStream(key: string): Promise<Readable> {
  const s3Config = requireS3Config()

  try {
    const response = await getS3Client(s3Config).send(new GetObjectCommand({ Bucket: s3Config.bucket, Key: key }))

    if (response.Body == null) {
      throw internal("s3: corps de réponse vide", { key })
    }

    return response.Body as Readable
  } catch (error) {
    throw withCause(internal("s3: impossible de télécharger l'objet", { key }), error)
  }
}

export async function putS3ObjectFromFile(key: string, filePath: string, contentType: string): Promise<IS3ObjectMeta> {
  const s3Config = requireS3Config()

  try {
    const { size } = await stat(filePath)

    await getS3Client(s3Config).send(
      new PutObjectCommand({
        Bucket: s3Config.bucket,
        Key: key,
        Body: createReadStream(filePath),
        ContentType: contentType,
        ContentLength: size,
      })
    )

    const meta = await headS3Object(key)

    if (meta === null) {
      throw internal("s3: objet introuvable juste après son dépôt", { key })
    }

    return meta
  } catch (error) {
    throw withCause(internal("s3: impossible de déposer l'objet", { key, filePath }), error)
  }
}
