import { DateTime } from "luxon"

import config from "@/config.js"
import parentLogger from "@/services/logger.js"
import { sendSlackAlert } from "@/services/slack/slack.service.js"
import type { IManualSourceName } from "./manual.sources.js"
import { manualSources } from "./manual.sources.js"

const logger = parentLogger.child({ module: "import:manual_source" })

/** Au-delà de ce délai sans nouveau dépôt, la source est considérée comme périmée. */
export const STALE_SOURCE_AFTER_DAYS = 90

const TIMEZONE = "Europe/Paris"

/**
 * L'alerte se veut hebdomadaire alors que le job tourne tous les jours : on ne la publie
 * donc que le lundi. Le découpage en semaines suit l'heure de Paris, pas UTC.
 */
export function isWeeklyAlertDay(now: Date): boolean {
  return DateTime.fromJSDate(now, { zone: TIMEZONE }).weekday === 1
}

/**
 * Nombre de jours calendaires écoulés, à l'heure de Paris. L'arrondi absorbe l'heure
 * manquante ou surnuméraire des changements d'heure, qui décalerait sinon le compte d'un jour.
 */
export function getStaleDays(lastModified: Date, now: Date): number {
  const from = DateTime.fromJSDate(lastModified, { zone: TIMEZONE }).startOf("day")
  const to = DateTime.fromJSDate(now, { zone: TIMEZONE }).startOf("day")

  return Math.round(to.diff(from).as("milliseconds") / 86_400_000)
}

export function isSourceStale(lastModified: Date | null, now: Date): boolean {
  // Pas de fichier du tout : il n'y a rien de plus périmé.
  if (lastModified === null) return true

  return getStaleDays(lastModified, now) >= STALE_SOURCE_AFTER_DAYS
}

function formatDate(date: Date): string {
  return DateTime.fromJSDate(date, { zone: TIMEZONE }).toFormat("dd/MM/yyyy")
}

function buildAlertText(source: IManualSourceName, lastModified: Date | null, now: Date): string {
  const { key, label, origin } = manualSources[source]

  const etat =
    lastModified === null
      ? `aucun fichier n'est déposé sur le bucket (\`${key}\`)`
      : `le fichier déposé sur le bucket date du ${formatDate(lastModified)}, soit ${getStaleDays(lastModified, now)} jours`

  return [
    `L'import \`${source}\` ne peut plus se mettre à jour : ${etat}.`,
    "",
    "*Marche à suivre*",
    `1. Ouvrir <${origin}|la page de publication>`,
    `2. Télécharger « ${label} »`,
    `3. Déposer le fichier : \`yarn cli source:upload --source ${source} --file <chemin/vers/le/fichier.xlsx>\``,
    "",
    "L'import quotidien reprendra de lui-même au passage suivant. Pour ne pas attendre : `yarn cli import:dares_ccn`.",
  ].join("\n")
}

/**
 * Publie l'alerte de source périmée, uniquement le lundi pour tenir une cadence hebdomadaire.
 * Retourne `true` si une alerte a effectivement été publiée.
 */
export async function alertOnStaleManualSource({ source, lastModified, now }: { source: IManualSourceName; lastModified: Date | null; now: Date }): Promise<boolean> {
  if (!isSourceStale(lastModified, now)) return false

  if (!isWeeklyAlertDay(now)) {
    logger.info({ source, lastModified }, "source périmée, alerte reportée au lundi")
    return false
  }

  return await sendSlackAlert({
    title: `Source ${source} périmée depuis plus de ${STALE_SOURCE_AFTER_DAYS} jours`,
    text: buildAlertText(source, lastModified, now),
    level: "alert",
    mention: config.slack.mention,
  })
}
