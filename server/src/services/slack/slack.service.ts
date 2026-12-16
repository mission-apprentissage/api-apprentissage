import { captureException } from "@sentry/node"
import axios from "axios"

import config from "@/config.js"
import parentLogger from "@/services/logger.js"

const logger = parentLogger.child({ module: "slack" })

export type ISlackAlert = {
  title: string
  /** Corps du message, au format markdown Slack (`*gras*`, `<url|libellé>`). */
  text: string
  level?: "alert" | "info"
}

export function isSlackConfigured(): boolean {
  return config.slack.webhookUrl !== null
}

/**
 * Publie un message sur le webhook entrant Slack.
 *
 * L'envoi est "best effort" : une alerte qui ne part pas ne doit pas faire échouer le
 * traitement qui l'a déclenchée. L'erreur est journalisée et remontée à Sentry.
 */
export async function sendSlackAlert({ title, text, level = "alert" }: ISlackAlert): Promise<boolean> {
  const webhookUrl = config.slack.webhookUrl

  if (webhookUrl === null) {
    logger.warn({ title }, "slack: webhook non configuré, alerte non envoyée")
    return false
  }

  try {
    await axios.post(
      webhookUrl,
      {
        attachments: [
          {
            fallback: title,
            pretext: title,
            text,
            color: level === "alert" ? "warning" : "good",
            mrkdwn_in: ["text"],
          },
        ],
      },
      { timeout: 10_000 }
    )

    logger.info({ title }, "slack: alerte envoyée")
    return true
  } catch (error) {
    logger.error({ err: error, title }, "slack: envoi de l'alerte impossible")
    captureException(error)
    return false
  }
}
