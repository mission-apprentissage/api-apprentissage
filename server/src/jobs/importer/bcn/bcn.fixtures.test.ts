import { readdirSync, readFileSync } from "fs"
import { dirname, join } from "path"
import { fileURLToPath } from "url"
import { describe, expect, it } from "vitest"

/**
 * Les CSV de la BCN portent des colonnes de texte libre (`commentaire`, `n_commentaire`,
 * `observation`) saisies par les gestionnaires au fil des années. Les exports bruts y citent des
 * agents d'université ou de rectorat avec leur ligne directe : ces lignes ne doivent pas entrer dans
 * les fixtures versionnées (cf. fixtures/README.md).
 */
const PERSONAL_DATA_PATTERNS: [label: string, pattern: RegExp][] = [
  ["numéro de téléphone", /\b0[1-9](?:[ .-]?\d{2}){4}\b/],
  ["adresse e-mail", /[\w.+-]+@[\w-]+\.[\w.]{2,}/],
  ["civilité", /\b(?:MME|MLLE|MONSIEUR|MADAME|Mme|Mlle|M\.\s[A-Z][a-zéèêàç]+)\b/],
  ["SIRET ou SIREN", /\b\d{9}(?:\d{5})?\b/],
  ["IBAN", /\bFR\d{2}[0-9A-Z]{10,}\b/],
  ["NIR", /\b[12]\d{2}(?:0[1-9]|1[0-2])\d{10}\b/],
]

const sampleDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures/sample")

describe("fixtures BCN", () => {
  const filenames = readdirSync(sampleDir).filter((filename) => filename.endsWith(".csv"))

  it("should ship the 12 files the importer reads", () => {
    expect(filenames).toHaveLength(12)
  })

  it.each(filenames)("%s should not contain personal data", (filename) => {
    const lines = readFileSync(join(sampleDir, filename), "utf8").split(/\r?\n/)

    for (const [index, line] of lines.entries()) {
      for (const [label, pattern] of PERSONAL_DATA_PATTERNS) {
        const match = pattern.exec(line)

        if (match !== null) {
          throw new Error(`${filename}:${index + 1} ressemble à une donnée personnelle (${label}) : ${match[0]}`)
        }
      }
    }
  })
})
