// Fenêtre fixe par clé, comme @fastify/rate-limit sur les routes REST : en mémoire, par conteneur.
export function createFixedWindowLimiter({ max, windowMs, now = Date.now }: { max: number; windowMs: number; now?: () => number }) {
  const windows = new Map<string, { start: number; count: number }>()

  return {
    get size() {
      return windows.size
    },
    // Renvoie null si l'appel est admis, sinon le nombre de millisecondes avant la fenêtre suivante.
    consume(key: string): number | null {
      const at = now()
      if (windows.size > 10_000) {
        for (const [k, w] of windows) if (at - w.start >= windowMs) windows.delete(k)
      }

      const current = windows.get(key)
      if (!current || at - current.start >= windowMs) {
        windows.set(key, { start: at, count: 1 })
        return null
      }
      if (current.count >= max) {
        return current.start + windowMs - at
      }
      current.count += 1
      return null
    },
  }
}
