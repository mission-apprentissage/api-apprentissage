import { writeFile } from "node:fs/promises"

import { MCP_PATH } from "@/server/routes/mcp/mcp.routes.js"

const MCP_REGISTRY_SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"

// Fiche publiée en production quel que soit l'environnement qui la génère : jamais config.publicUrl.
const PRODUCTION_ORIGIN = "https://api.apprentissage.beta.gouv.fr"

// Le registre rattache un nom à un domaine par sa forme reverse-DNS, prouvée sur ce domaine (DNS ou /.well-known/mcp-registry-auth).
function getRegistryNamespace(origin: string): string {
  return new URL(origin).hostname.split(".").reverse().join(".")
}

export function buildMcpRegistryServerJson(version: string) {
  // Le registre refuse les plages (^1.2.3, 1.x) et chaque publication exige une version nouvelle.
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Version du registre MCP invalide : ${version} (attendu : 1.2.3)`)
  }

  return {
    $schema: MCP_REGISTRY_SCHEMA,
    name: `${getRegistryNamespace(PRODUCTION_ORIGIN)}/labonnealternance-mcp`,
    title: "API Apprentissage : offres et formations en alternance",
    description: "Offres d'emploi et formations en alternance de La bonne alternance, avec dépôt d'offre habilité.",
    version,
    websiteUrl: `${PRODUCTION_ORIGIN}/fr/documentation-technique`,
    repository: { url: "https://github.com/mission-apprentissage/api-apprentissage", source: "github" },
    remotes: [
      {
        type: "streamable-http",
        url: `${PRODUCTION_ORIGIN}${MCP_PATH}`,
        headers: [
          {
            name: "Authorization",
            description: `Clé d'API (production ou sandbox) créée sur ${PRODUCTION_ORIGIN}/fr/compte/profil, précédée de « Bearer ».`,
            isRequired: true,
            isSecret: true,
            value: "Bearer {api_key}",
            variables: {
              api_key: { description: "Votre clé d'API Apprentissage", isRequired: true, isSecret: true },
            },
          },
        ],
      },
    ],
  }
}

export async function writeMcpRegistryServerJson(outputFile: string, version: string): Promise<void> {
  await writeFile(outputFile, `${JSON.stringify(buildMcpRegistryServerJson(version), null, 2)}\n`)
}
