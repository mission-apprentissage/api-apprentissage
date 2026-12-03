import { describe, expect, it } from "vitest"
import { createFixedWindowLimiter } from "./mcp.quota.js"

describe("createFixedWindowLimiter", () => {
  it("admet max appels par fenêtre et par clé, puis donne le délai restant", () => {
    let at = 1_000
    const limiter = createFixedWindowLimiter({ max: 2, windowMs: 100, now: () => at })

    expect(limiter.consume("a")).toBeNull()
    expect(limiter.consume("a")).toBeNull()
    at += 40
    expect(limiter.consume("a")).toBe(60)
    expect(limiter.consume("b")).toBeNull()
  })

  it("rouvre la fenêtre exactement à son terme, pas avant", () => {
    let at = 0
    const limiter = createFixedWindowLimiter({ max: 1, windowMs: 100, now: () => at })

    expect(limiter.consume("a")).toBeNull()
    at = 99
    expect(limiter.consume("a")).toBe(1)
    at = 100
    expect(limiter.consume("a")).toBeNull()
    expect(limiter.consume("a")).toBe(100)
  })

  it("purge les fenêtres expirées au-delà de 10 000 clés sans perdre les fenêtres en cours", () => {
    let at = 0
    const limiter = createFixedWindowLimiter({ max: 1, windowMs: 100, now: () => at })
    for (let i = 0; i <= 10_000; i++) limiter.consume(`ancienne-${i}`)
    at = 50
    limiter.consume("en-cours")
    at = 120

    expect(limiter.consume("en-cours")).toBe(30)
    expect(limiter.size).toBe(1)
  })
})
