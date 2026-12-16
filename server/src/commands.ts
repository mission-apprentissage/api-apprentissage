import { createPublicKey } from "node:crypto"
import { setMaxListeners } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { captureException } from "@sentry/node"
import { parseApiAlternanceToken } from "api-alternance-sdk"
import { initModelTechnicalDocFromSource, initRouteTechnicalDocFromSource } from "api-alternance-sdk/internal"
import { program } from "commander"
import { addJob, startJobProcessor } from "job-processor"
import HttpTerminator from "lil-http-terminator"
import type { OperationObject, SchemaObject } from "openapi3-ts/oas31"
import { modelDescriptors } from "shared/models/models"
import { zApiKeyEnv } from "shared/models/user.model"

import config from "./config.js"
import { MAX_DIFF_RATIO } from "./jobs/importer/dares/ccn/dares.ccn.importer.js"
import { manualSourceNames } from "./jobs/importer/manual_sources/manual.sources.js"
import createServer from "./server/server.js"
import { checkForwardSandboxConfig, createAuthToken } from "./services/forward/forwardApi.service.js"
import logger from "./services/logger.js"
import { closeMailer } from "./services/mailer/mailer.js"
import { writeMcpRegistryServerJson } from "./services/mcp/mcp.registry.js"
import { closeMongodbConnection, configureDbSchemaValidation, getDbCollection } from "./services/mongodb/mongodbService.js"
import { closeSentry } from "./services/sentry/sentry.js"
import { sleep } from "./utils/asyncUtils.js"

program
  .configureHelp({
    sortSubcommands: true,
  })
  .hook("preAction", (_, actionCommand) => {
    const command = actionCommand.name()
    // on définit le module du logger en global pour distinguer les logs des jobs
    if (command !== "start") {
      logger.setBindings({ module: `cli:${command}` })
    }
  })
  .hook("postAction", async () => {
    await closeMailer()
    await closeMongodbConnection()
    await closeSentry()

    setTimeout(() => {
      // Make sure to exit, even if we didn't close all ressources cleanly
      process.exit(1)
    }, 60_000).unref()
  })

async function startProcessor(signal: AbortSignal) {
  logger.info(`Process jobs queue - start`)
  await startJobProcessor(signal)
  logger.info(`Processor shut down`)
}

function createProcessExitSignal() {
  const abortController = new AbortController()

  let shutdownInProgress = false
  ;["SIGINT", "SIGTERM", "SIGQUIT"].forEach((signal) => {
    ;(process as NodeJS.EventEmitter).on(signal, async () => {
      try {
        if (shutdownInProgress) {
          const message = `Server shut down (FORCED) (signal=${signal})`
          logger.warn(message)
          // Second signal : sortie immédiate, sans attendre la fermeture propre en cours.
          process.exit(1)
        }

        shutdownInProgress = true
        logger.info(`Server is shutting down (signal=${signal})`)
        abortController.abort()
      } catch (err) {
        captureException(err)
        logger.error({ err }, "error during shutdown")
      }
    })
  })

  const signal = abortController.signal
  setMaxListeners(100, signal)
  return signal
}

program
  .command("start")
  .option("--withProcessor", "Exécution du processor également")
  .description("Démarre le serveur HTTP")
  .action(async ({ withProcessor = false }) => {
    try {
      const signal = createProcessExitSignal()

      await configureDbSchemaValidation(modelDescriptors)
      checkForwardSandboxConfig()

      const server = await createServer()
      await server.listen({ port: config.port, host: "0.0.0.0" })
      logger.info(`Server ready and listening on port ${config.port}`)

      const terminator = HttpTerminator({
        server: server.server,
        maxWaitTimeout: 50_000,
        logger: logger,
      })

      if (signal.aborted) {
        await terminator.terminate()
        return
      }

      const tasks = [
        new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", async () => {
            try {
              await terminator.terminate()
              logger.warn("Server shut down")
              resolve()
            } catch (err) {
              reject(err)
            }
          })
        }),
      ]

      if (withProcessor) {
        tasks.push(startProcessor(signal))
      }

      await Promise.all(tasks)
    } catch (err) {
      logger.error(err)
      captureException(err)
      throw err
    }
  })

program
  .command("job_processor:start")
  .description("Run job processor")
  .action(async () => {
    const signal = createProcessExitSignal()
    if (config.disable_processors) {
      // The processor will exit, and be restarted by docker every day
      await sleep(24 * 3_600_000, signal)
      return
    }

    try {
      await configureDbSchemaValidation(modelDescriptors)
      checkForwardSandboxConfig()
      await startProcessor(signal)
    } catch (error) {
      captureException(error)
      logger.error(error)
      program.error("Command failed", { exitCode: 1 })
    }
  })

function createJobAction(name: string) {
  // commander passe les options déclarées sur la commande, dont `queued` ; le reste
  // constitue le payload du job et n'a pas de forme commune.
  return async (options: { queued?: boolean } & Record<string, unknown>) => {
    try {
      const { queued = false, ...payload } = options
      const exitCode = await addJob({
        name,
        queued,
        payload,
      })

      if (exitCode) {
        program.error("Command failed", { exitCode })
      }
    } catch (err) {
      logger.error(err)
      program.error("Command failed", { exitCode: 2 })
    }
  }
}

program.command("db:validate").description("Validate Documents").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("db:validate"))

program.command("migrations:up").description("Run migrations up").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("migrations:up"))

program.command("migrations:status").description("Check migrations status").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("migrations:status"))

program.command("migrations:create").description("Run migrations create").requiredOption("-d, --description <string>", "description").action(createJobAction("migrations:create"))

program
  .command("indexes:recreate")
  .description("Drop and recreate indexes")
  .option("-d, --drop", "Drop indexes before recreating them")
  .option("-q, --queued", "Run job asynchronously", false)
  .action(createJobAction("indexes:recreate"))
program.command("import:kit_apprentissage").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:kit_apprentissage"))
program.command("import:formation").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:formation"))
program.command("import:organismes").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:organismes"))
program.command("import:communes").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:communes"))
program.command("import:certifications").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:certifications"))
program.command("import:catalogue").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:catalogue"))
program.command("import:referentiel").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:referentiel"))
program.command("import:bcn").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:bcn"))
program.command("import:france_competence").option("-q, --queued", "Run job asynchronously", false).action(createJobAction("import:france_competence"))

program
  .command("import:dares_ccn")
  .description("Importe le fichier de suivi historique des conventions collectives déposé sur le bucket")
  .option("--force", "Importe même si le fichier n'est pas plus récent ou s'écarte trop de la version courante", false)
  .option("--force-diff", `Importe même si le fichier s'écarte de plus de ${MAX_DIFF_RATIO * 100} % de la version courante, sans lever le contrôle de fraîcheur`, false)
  .option("-q, --queued", "Run job asynchronously", false)
  .action(createJobAction("import:dares_ccn"))

program
  .command("source:upload")
  .description(`Dépose un fichier source sur le bucket sous son nom générique (${manualSourceNames.join(", ")})`)
  .requiredOption("-s, --source <string>", `Source à alimenter : ${manualSourceNames.join(", ")}`)
  .requiredOption("-f, --file <string>", "Chemin du fichier .xlsx à déposer")
  .option("-q, --queued", "Run job asynchronously", false)
  .action(createJobAction("source:upload"))

program
  .command("job:run")
  .description("Run a job")
  .requiredOption("-n, --name <string>", "Job name")
  .option("-q, --queued", "Run job asynchronously", false)
  .action(async ({ name, ...options }) => {
    return createJobAction(name)(options)
  })

program
  .command("debug:auth:token")
  .description("Create a LBA API token")
  .requiredOption("-e, --email <string>", "User email to create the token for")
  .option("-t, --ttl <string>", "Expiration time", "1y")
  .option("--env <string>", "Environnement de la clé (production | sandbox)", "production")
  .action(async ({ email, ttl, env }) => {
    const apiKeyEnv = zApiKeyEnv.parse(env)
    const user = await getDbCollection("users").findOne({ email })

    if (!user) {
      program.error(`User with email ${email} not found`)
    }

    const organisation = user.organisation === null ? null : await getDbCollection("organisations").findOne({ nom: user.organisation })

    const token = await createAuthToken({ user, organisation, apiKeyEnv }, ttl)
    logger.info({ token })

    // La clé publique sandbox n'est pas dans la config : on la dérive de la clé privée
    const publicKey =
      apiKeyEnv === "sandbox" ? createPublicKey(config.api.alternance.private_key_sandbox).export({ type: "spki", format: "pem" }).toString() : config.api.alternance.public_cert

    logger.info(parseApiAlternanceToken({ token, publicKey }))
  })

program
  .command("dev:doc:init:external:model")
  .description("Create a new model form external source")
  .argument("<sourceFile>", "Source Openapi SchemaObject file")
  .argument("<outputDocFile>", "Output doc file")
  .argument("<outputSchemaFile>", "Output spec file")
  .option("--lang <string>", "Source language", "fr")
  .action(async (sourceFile, outputDocFile, outputSchemaFile, { lang }) => {
    const sourceRaw = await readFile(join(process.cwd(), "..", sourceFile), "utf-8")
    const source: SchemaObject = JSON.parse(sourceRaw)

    const { schema, doc } = initModelTechnicalDocFromSource(source, lang)

    await writeFile(join(process.cwd(), "..", outputDocFile), JSON.stringify(doc, null, 2))
    await writeFile(join(process.cwd(), "..", outputSchemaFile), JSON.stringify(schema, null, 2))
  })

program
  .command("dev:doc:init:external:route")
  .description("Create a new model form external source")
  .argument("<sourceFile>", "Source Openapi OperationObject file")
  .argument("<outputDocFile>", "Output doc file")
  .argument("<outputOperationFile>", "Output spec file")
  .option("--lang <string>", "Source language", "fr")
  .action(async (sourceFile, outputDocFile, outputOperationFile, { lang }) => {
    const sourceRaw = await readFile(join(process.cwd(), "..", sourceFile), "utf-8")
    const source: OperationObject = JSON.parse(sourceRaw)

    const { operation, doc } = initRouteTechnicalDocFromSource(source, lang)

    await writeFile(join(process.cwd(), "..", outputDocFile), JSON.stringify(doc, null, 2))
    await writeFile(join(process.cwd(), "..", outputOperationFile), JSON.stringify(operation, null, 2))
  })

program
  .command("dev:mcp:registry")
  .description("Génère le server.json du registre MCP officiel (mcp-publisher publish <outputFile>)")
  .argument("<outputFile>", "Fichier server.json à écrire")
  .argument("<version>", "Version publiée, unique pour chaque publication (semver)")
  .action(async (outputFile, version) => {
    await writeMcpRegistryServerJson(join(process.cwd(), "..", outputFile), version)
  })

export async function startCLI() {
  await program.parseAsync(process.argv)
}
