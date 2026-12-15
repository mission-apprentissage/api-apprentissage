import { beforeEach, describe, expect, it, vi } from "vitest"

import { alertOnStaleManualSource, getStaleDays, isSourceStale, isWeeklyAlertDay, STALE_SOURCE_AFTER_DAYS } from "./manual.source.alert.js"

type SlackAlertArg = { title: string; text: string; level?: string; mention?: string | null }

const sendSlackAlert = vi.hoisted(() => vi.fn(async (_alert: SlackAlertArg) => true))

vi.mock("@/services/slack/slack.service.js", () => ({
  isSlackConfigured: () => true,
  sendSlackAlert,
}))

describe("isWeeklyAlertDay", () => {
  it("ne retient que le lundi", () => {
    expect(isWeeklyAlertDay(new Date("2026-12-14T04:00:00.000Z"))).toBe(true)
    expect(isWeeklyAlertDay(new Date("2026-12-15T04:00:00.000Z"))).toBe(false)
    expect(isWeeklyAlertDay(new Date("2026-12-20T04:00:00.000Z"))).toBe(false)
  })

  it("découpe les semaines sur l'heure de Paris", () => {
    // Dimanche 23h30 UTC, soit lundi 00h30 à Paris
    expect(isWeeklyAlertDay(new Date("2026-12-13T23:30:00.000Z"))).toBe(true)
    // Lundi 23h30 UTC, soit mardi 00h30 à Paris
    expect(isWeeklyAlertDay(new Date("2026-12-14T23:30:00.000Z"))).toBe(false)
  })
})

describe("isSourceStale", () => {
  const now = new Date("2026-12-14T04:00:00.000Z")

  it("considère l'absence de fichier comme périmée", () => {
    expect(isSourceStale(null, now)).toBe(true)
  })

  it("tolère un fichier récent", () => {
    expect(isSourceStale(new Date("2026-12-01T04:00:00.000Z"), now)).toBe(false)
  })

  it("alerte au-delà du seuil", () => {
    const limite = new Date(now.getTime() - STALE_SOURCE_AFTER_DAYS * 86_400_000)

    expect(isSourceStale(limite, now)).toBe(true)
    expect(getStaleDays(limite, now)).toBe(STALE_SOURCE_AFTER_DAYS)
    expect(isSourceStale(new Date(limite.getTime() + 2 * 86_400_000), now)).toBe(false)
  })
})

describe("alertOnStaleManualSource", () => {
  beforeEach(() => {
    sendSlackAlert.mockClear()
  })

  it("n'alerte pas sur une source à jour", async () => {
    const sent = await alertOnStaleManualSource({
      source: "dares_ccn",
      lastModified: new Date("2026-12-01T00:00:00.000Z"),
      now: new Date("2026-12-14T04:00:00.000Z"),
    })

    expect(sent).toBe(false)
    expect(sendSlackAlert).not.toHaveBeenCalled()
  })

  it("reporte l'alerte quand on n'est pas lundi", async () => {
    const sent = await alertOnStaleManualSource({
      source: "dares_ccn",
      lastModified: new Date("2026-06-01T00:00:00.000Z"),
      now: new Date("2026-12-15T04:00:00.000Z"),
    })

    expect(sent).toBe(false)
    expect(sendSlackAlert).not.toHaveBeenCalled()
  })

  it("publie la marche à suivre le lundi", async () => {
    const sent = await alertOnStaleManualSource({
      source: "dares_ccn",
      lastModified: new Date("2026-06-01T00:00:00.000Z"),
      now: new Date("2026-12-14T04:00:00.000Z"),
    })

    expect(sent).toBe(true)
    expect(sendSlackAlert).toHaveBeenCalledTimes(1)

    const { title, text } = sendSlackAlert.mock.calls[0][0]

    expect(title).toContain("dares_ccn")
    expect(text).toContain("https://travail-emploi.gouv.fr/conventions-collectives-nomenclatures")
    expect(text).toContain("Fichier de suivi historique des conventions collectives")
    expect(text).toContain("yarn cli source:upload --source dares_ccn --file")
  })

  it("alerte aussi quand aucun fichier n'est déposé", async () => {
    const sent = await alertOnStaleManualSource({
      source: "dares_ccn",
      lastModified: null,
      now: new Date("2026-12-14T04:00:00.000Z"),
    })

    expect(sent).toBe(true)
    expect(sendSlackAlert.mock.calls[0][0].text).toContain("aucun fichier n'est déposé")
  })
})
