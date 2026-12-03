// Quota d'écriture d'offre par clé d'API, commun à POST/PUT /job/v1/offer et à l'outil MCP deposer_offre.
export const JOB_OFFER_WRITE_RATE_LIMIT = { max: 30, timeWindow: 60_000 } as const
