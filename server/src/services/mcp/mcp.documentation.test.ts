import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildOpenApiSchema, MCP_DOC_RATE_LIMIT } from "api-alternance-sdk/internal"
import { describe, expect, it } from "vitest"

import { MCP_PATH } from "@/server/routes/mcp/mcp.routes.js"
import { buildMcpRegistryServerJson, writeMcpRegistryServerJson } from "@/services/mcp/mcp.registry.js"
import { MCP_RATE_LIMIT } from "@/services/mcp/mcp.server.js"
import { JOB_OFFER_WRITE_RATE_LIMIT } from "@/services/security/rateLimits.js"

describe("documentation du serveur MCP", () => {
  it("annonce les quotas appliqués par le serveur", () => {
    expect(MCP_DOC_RATE_LIMIT).toEqual({ max: MCP_RATE_LIMIT.max, depotMax: JOB_OFFER_WRITE_RATE_LIMIT.max })
  })

  it.each(["fr", "en"] as const)("donne l'adresse de la route MCP dans la doc technique (%s)", (lang) => {
    const description = buildOpenApiSchema("1.0.0", "production", "https://api.apprentissage.beta.gouv.fr/api", lang).getSpec().info.description ?? ""

    const adresses = new Set(description.match(/https:\/\/[^\s`"]*\/mcp\b/g))
    expect([...adresses]).toEqual([`https://api.apprentissage.beta.gouv.fr${MCP_PATH}`])
  })
})

describe("server.json du registre MCP officiel", () => {
  const serverJson = buildMcpRegistryServerJson("1.0.0")
  const [remote] = serverJson.remotes
  const url = new URL(remote.url)

  it("déclare la route MCP de production, en Streamable HTTP", () => {
    expect(serverJson.remotes).toHaveLength(1)
    expect(remote.type).toBe("streamable-http")
    expect(url.origin).toBe("https://api.apprentissage.beta.gouv.fr")
    expect(url.pathname).toBe(MCP_PATH)
  })

  it("demande la clé d'API dans le header attendu par la route", () => {
    expect(remote.headers).toEqual([
      expect.objectContaining({
        name: "Authorization",
        value: "Bearer {api_key}",
        isRequired: true,
        isSecret: true,
        variables: { api_key: expect.objectContaining({ isRequired: true, isSecret: true }) },
      }),
    ])
  })

  it("nomme le serveur d'après le domaine de son adresse", () => {
    expect(serverJson.name).toBe("fr.gouv.beta.apprentissage.api/labonnealternance-mcp")
  })

  it("respecte les limites de longueur du registre", () => {
    expect(serverJson.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    expect(serverJson.description.length).toBeLessThanOrEqual(100)
    expect(serverJson.title.length).toBeLessThanOrEqual(100)
  })

  it.each(["^1.0.0", "1.x", "1.0", ""])("refuse la version %j, que le registre rejetterait", (version) => {
    expect(() => buildMcpRegistryServerJson(version)).toThrow("Version du registre MCP invalide")
  })

  it("écrit la fiche en JSON lisible par mcp-publisher", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-registry-"))
    const file = join(dir, "server.json")

    await writeMcpRegistryServerJson(file, "1.2.3")

    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual(buildMcpRegistryServerJson("1.2.3"))
    await rm(dir, { recursive: true })
  })
})
