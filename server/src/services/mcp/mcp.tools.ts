import { badGateway, internal } from "@hapi/boom"
import { captureException } from "@sentry/node"
import type { IFormationSearchApiQuery } from "api-alternance-sdk"
import { accesHabilitationsSectionOpenapi, CONTACT_EMAIL, demandeHabilitationsOpenapi, getDemandeHabilitationMailto } from "api-alternance-sdk/internal"
import { zRoutes } from "shared"
import * as z from "zod/v4"
import config from "@/config.js"
import { searchFormation } from "@/services/formation/formation.service.js"
import type { Identity } from "@/services/forward/forwardApi.service.js"
import { fetchLbaJson, getLbaSiteUrl } from "@/services/forward/forwardApi.service.js"
import logger from "@/services/logger.js"
import { getDbCollection } from "@/services/mongodb/mongodbService.js"
import { isAuthorizedUser } from "@/services/security/authorisationService.js"
import { JOB_OFFER_WRITE_RATE_LIMIT } from "@/services/security/rateLimits.js"
import type { IMcpFormation, IMcpOffreDetail, IMcpOffreResume } from "./mcp.mappers.js"
import {
  formationToMcp,
  isDiffusable,
  jobOfferToDetail,
  jobOfferToResume,
  searchHitToFormation,
  searchHitToOffreResume,
  zLbaJobDetailResponse,
  zLbaJobSearchResponse,
  zLbaTextSearchResponse,
} from "./mcp.mappers.js"
import { createFixedWindowLimiter } from "./mcp.quota.js"

// Erreur dont le message est destiné au modèle appelant : entrée invalide ou ressource introuvable.
export class McpToolError extends Error {}

// Clé d'API valide mais sans l'habilitation exigée par l'outil : comptée à part dans l'usage.
export class McpForbiddenError extends McpToolError {}

export const MCP_PAGE_SIZE = 20

const zLieu = {
  code_commune: z
    .string()
    .regex(/^(\d{5}|2[AB]\d{3})$/)
    .optional()
    .describe("Code INSEE ou code postal de la commune autour de laquelle chercher (5 caractères). Alternative à latitude/longitude."),
  latitude: z.number().min(-90).max(90).optional().describe("Latitude du point de recherche. À fournir avec longitude."),
  longitude: z.number().min(-180).max(180).optional().describe("Longitude du point de recherche. À fournir avec latitude."),
  rayon_km: z.number().min(0).max(200).default(30).describe("Rayon de recherche en kilomètres autour du lieu."),
}

const zCommun = {
  q: z.string().trim().min(1).max(200).optional().describe("Recherche en texte libre : métier, intitulé, mot-clé. Ne pas combiner avec romes."),
  romes: z
    .array(z.string().regex(/^[A-Z]\d{4}$/))
    .min(1)
    .max(20)
    .optional()
    .describe("Codes ROME du métier recherché (ex. M1805). Ne pas combiner avec q."),
  niveau_diplome: z.enum(["3", "4", "5", "6", "7"]).optional().describe("Niveau européen du diplôme visé : 3 = CAP, 4 = bac, 5 = bac+2, 6 = bac+3/4, 7 = bac+5."),
  page: z.number().int().min(0).max(19).default(0).describe(`Numéro de page, à partir de 0. ${MCP_PAGE_SIZE} résultats par page.`),
}

export const zRechercherOffresInput = z.object({ ...zCommun, ...zLieu })
// Les routes LBA lues par identifiant attendent un ObjectId : une autre forme échoue ici, avant tout appel.
const zIdOffre = z.string().regex(/^[0-9a-f]{24}$/)

export const zDetailOffreInput = z.object({ id: zIdOffre.describe("Identifiant de l'offre (24 caractères hexadécimaux), tel que renvoyé par rechercher_offres.") })
export const zRechercherFormationsInput = z.object({
  ...zCommun,
  q: zCommun.q.describe("Recherche en texte libre : métier, intitulé, mot-clé. Ne pas combiner avec romes ni rncp."),
  rncp: z
    .string()
    .regex(/^RNCP\d{3,6}$/)
    .optional()
    .describe("Code RNCP de la certification visée (ex. RNCP35185). Ne pas combiner avec q."),
  ...zLieu,
})

const zDateTime = z.iso.datetime({ offset: true })

// Même format que le corps de POST /job/v1/offer (modèle JobOfferWrite, cf. test de conformité), sans
// le champ déprécié offer.origin. Les valeurs par défaut sont appliquées par La bonne alternance.
export const zDeposerOffreInput = z.object({
  identifier: z
    .object({ partner_job_id: z.string().min(1).describe("Identifiant de l'offre dans votre système.") })
    .optional()
    .describe("Avec un partner_job_id déjà déposé par votre organisation, l'offre existante est mise à jour au lieu d'être dupliquée."),
  workplace: z
    .object({
      siret: z
        .string()
        .regex(/^\d{14}$/)
        .describe("SIRET de l'établissement employeur où s'exécute le contrat (14 chiffres). Un centre de formation ne peut pas déposer pour une entreprise partenaire."),
      name: z.string().nullable().optional().describe("Nom d'usage de l'entreprise, s'il diffère de la raison sociale."),
      description: z.string().nullable().optional().describe("Présentation de l'entreprise."),
      website: z.string().nullable().optional().describe("Site internet de l'entreprise."),
      location: z
        .object({ address: z.string().nullable().optional().describe("Adresse du lieu de travail, si elle diffère de celle de l'établissement.") })
        .nullable()
        .optional()
        .describe("Lieu de travail."),
    })
    .describe("Établissement employeur."),
  apply: z
    .object({
      email: z.email().nullable().optional().describe("E-mail qui reçoit les candidatures."),
      url: z.url().nullable().optional().describe("URL de candidature."),
      phone: z.string().nullable().optional().describe("Téléphone de contact."),
    })
    .describe("Au moins un des trois champs est obligatoire."),
  contract: z
    .object({
      start: zDateTime.nullable().optional().describe("Date de début du contrat (ISO 8601)."),
      duration: z.int().min(0).nullable().optional().describe("Durée du contrat en mois."),
      type: z
        .array(z.enum(["Apprentissage", "Professionnalisation"]))
        .optional()
        .describe("Types de contrat acceptés. Par défaut, les deux."),
      remote: z.enum(["onsite", "remote", "hybrid"]).nullable().optional().describe("Modalité de travail : sur site, à distance ou hybride."),
      start_type: z.enum(["des_que_possible", "precise_date"]).nullable().optional().describe("Début dès que possible, ou à la date indiquée dans start."),
      start_is_flexible: z.boolean().nullable().optional().describe("La date de début peut être décalée. Ignoré avec start_type des_que_possible."),
    })
    .optional()
    .describe("Contrat proposé."),
  offer: z
    .object({
      title: z.string().min(3).describe("Intitulé du poste."),
      description: z.string().min(30).describe("Description des missions, 30 caractères au moins."),
      desired_skills: z.array(z.string()).optional().describe("Compétences ou qualités attendues."),
      to_be_acquired_skills: z.array(z.string()).optional().describe("Compétences qui seront acquises pendant l'alternance."),
      access_conditions: z.array(z.string()).optional().describe("Conditions d'accès au poste."),
      opening_count: z.number().optional().describe("Nombre de postes ouverts. Par défaut, 1."),
      rome_codes: z
        .array(z.string().regex(/^[A-Z]\d{4}$/))
        .nullable()
        .optional()
        .describe("Codes ROME du métier (ex. M1805)."),
      target_diploma: z
        .object({ european: z.enum(["3", "4", "5", "6", "7"]).nullable().optional().describe("Niveau européen du diplôme visé : 3 = CAP … 7 = bac+5.") })
        .nullable()
        .optional()
        .describe("Diplôme préparé pendant l'alternance."),
      publication: z
        .object({
          creation: zDateTime.nullable().optional().describe("Date de publication (ISO 8601)."),
          expiration: zDateTime.nullable().optional().describe("Date d'expiration (ISO 8601). Par défaut, deux mois après la création."),
        })
        .optional()
        .describe("Dates de publication."),
      multicast: z.boolean().optional().describe("Diffusion aux sites partenaires de La bonne alternance. Par défaut, true."),
      status: z
        .enum(["Active", "Filled", "Cancelled"])
        .optional()
        .describe(
          "Statut de l'offre : Active (par défaut), Filled (pourvue) ou Cancelled (annulée). Renvoyé avec le même partner_job_id, Filled ou Cancelled retire l'offre de la recherche, après le même traitement asynchrone que le dépôt."
        ),
      to_applicant_questions: z.array(z.string().min(5).max(200)).max(3).nullable().optional().describe("Jusqu'à trois questions posées aux candidats."),
    })
    .describe("Contenu de l'offre."),
})

type IRechercherOffresInput = z.output<typeof zRechercherOffresInput>
type IDetailOffreInput = z.output<typeof zDetailOffreInput>
type IRechercherFormationsInput = z.output<typeof zRechercherFormationsInput>
type IDeposerOffreInput = z.output<typeof zDeposerOffreInput>

// total vaut null quand la source ne renvoie pas le nombre de résultats (recherche de formations par ROME/RNCP).
export type IMcpPage<T> = { resultats: T[]; page: number; nombre_pages: number; total: number | null }

type Geo = { latitude: number; longitude: number } | null

async function resolveLieu(input: Pick<IRechercherOffresInput, "code_commune" | "latitude" | "longitude">): Promise<Geo> {
  const hasLatitude = input.latitude !== undefined
  const hasLongitude = input.longitude !== undefined

  if (hasLatitude !== hasLongitude) {
    throw new McpToolError("latitude et longitude doivent être fournies ensemble.")
  }
  if (input.code_commune !== undefined && hasLatitude) {
    throw new McpToolError("Fournir soit code_commune, soit latitude et longitude, pas les deux.")
  }
  if (input.latitude !== undefined && input.longitude !== undefined) {
    return { latitude: input.latitude, longitude: input.longitude }
  }
  if (input.code_commune === undefined) {
    return null
  }

  const code = input.code_commune
  // Même critère que GET /geographie/v1/commune/search
  const commune = await getDbCollection("commune").findOne({
    $or: [{ "code.insee": code }, { "code.postaux": code }, { "arrondissements.code": code }, { "anciennes.codeInsee": code }],
  })
  if (!commune) {
    throw new McpToolError(`Aucune commune trouvée pour le code ${code}. Fournir un code INSEE ou un code postal valide, ou latitude et longitude.`)
  }

  const [longitude, latitude] = commune.localisation.centre.coordinates
  return { latitude, longitude }
}

function toQuerystring(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  return `?${search.toString()}`
}

function parseLba<S extends z.ZodType>(schema: S, path: string, response: { status: number; data: unknown }): z.output<S> {
  // Seul le 400 est corrigible par l'appelant ; le message de LBA n'est pas relayé.
  if (response.status === 400) {
    throw new McpToolError("La bonne alternance a refusé ces critères de recherche. Vérifier les valeurs fournies (lieu, rayon, niveau de diplôme, codes) puis réessayer.")
  }
  if (response.status !== 200) {
    throw badGateway(`mcp.tools: réponse LBA inattendue sur ${path}`, { status: response.status, data: response.data })
  }
  const parsed = schema.safeParse(response.data)
  if (!parsed.success) {
    throw badGateway(`mcp.tools: réponse LBA non conforme sur ${path}`, { issues: z.treeifyError(parsed.error) })
  }
  return parsed.data
}

async function searchLbaText(mode: "emplois" | "formations", input: { q: string; niveau_diplome?: string; rayon_km: number; page: number }, geo: Geo, identity: Identity) {
  const path = "/v3/search"
  const querystring = toQuerystring({
    q: input.q,
    mode,
    latitude: geo?.latitude,
    longitude: geo?.longitude,
    radius: geo ? input.rayon_km : undefined,
    level: input.niveau_diplome,
    page: input.page,
    hitsPerPage: MCP_PAGE_SIZE,
  })

  return parseLba(zLbaTextSearchResponse, path, await fetchLbaJson({ path, querystring, requestInit: { method: "GET" } }, identity))
}

// LBA filtre en principe les offres non diffusables (offer_multicast en recherche, multicast_only en
// détail) : en recevoir une signale une régression côté LBA, écartée ici et remontée à Sentry.
function signalerOffreNonDiffusable(path: string, ids: string[]): void {
  const error = internal("mcp.tools: offre non diffusable renvoyée par LBA, écartée", { path, ids })
  logger.error({ err: error }, error.message)
  captureException(error)
}

export async function rechercherOffres(input: IRechercherOffresInput, identity: Identity): Promise<IMcpPage<IMcpOffreResume>> {
  if (input.q !== undefined && input.romes !== undefined) {
    throw new McpToolError("Fournir soit q (texte libre), soit romes (codes ROME), pas les deux.")
  }
  const geo = await resolveLieu(input)

  if (input.q !== undefined) {
    const result = await searchLbaText("emplois", { ...input, q: input.q }, geo, identity)
    return { resultats: result.hits.map(searchHitToOffreResume), page: result.page, nombre_pages: result.nbPages, total: result.nbHits }
  }

  if (input.romes === undefined && geo === null) {
    throw new McpToolError("Préciser au moins un critère : q, romes, ou un lieu (code_commune ou latitude/longitude).")
  }

  const path = "/v3/jobs/search"
  const querystring = toQuerystring({
    romes: input.romes?.join(","),
    latitude: geo?.latitude,
    longitude: geo?.longitude,
    radius: geo ? input.rayon_km : undefined,
    target_diploma_level: input.niveau_diplome,
  })
  const { jobs: lbaJobs } = parseLba(zLbaJobSearchResponse, path, await fetchLbaJson({ path, querystring, requestInit: { method: "GET" } }, identity))
  const jobs = lbaJobs.filter(isDiffusable)
  if (jobs.length < lbaJobs.length) {
    signalerOffreNonDiffusable(
      path,
      lbaJobs.filter((job) => !isDiffusable(job)).map((job) => job.identifier.id)
    )
  }

  // /v3/jobs/search n'est pas paginée : la page est découpée ici.
  const start = input.page * MCP_PAGE_SIZE
  return {
    resultats: jobs.slice(start, start + MCP_PAGE_SIZE).map(jobOfferToResume),
    page: input.page,
    nombre_pages: Math.ceil(jobs.length / MCP_PAGE_SIZE),
    total: jobs.length,
  }
}

export async function detailOffre(input: IDetailOffreInput, identity: Identity): Promise<IMcpOffreDetail> {
  const path = `/v3/jobs/${encodeURIComponent(input.id)}`
  // multicast_only : LBA répond 404 pour une offre non diffusable aux partenaires.
  const response = await fetchLbaJson({ path, querystring: "?multicast_only=true", requestInit: { method: "GET" } }, identity)

  if (response.status === 404 || response.status === 400) {
    throw new McpToolError(`Offre introuvable pour l'identifiant ${input.id}.`)
  }

  const job = parseLba(zLbaJobDetailResponse, path, response)
  if (!isDiffusable(job)) {
    signalerOffreNonDiffusable(path, [job.identifier.id])
    throw new McpToolError(`Offre introuvable pour l'identifiant ${input.id}.`)
  }

  return jobOfferToDetail(job)
}

export const DEPOT_OFFRE_HABILITATION = zRoutes.post["/job/v1/offer"].securityScheme.access

const zLbaJobCreateResponse = z.object({ id: z.string() })

const zLbaPublishingResponse = z.object({
  publishing: z.object({
    status: z.enum(["WILL_BE_PUBLISHED", "PUBLISHED", "WILL_NOT_BE_PUBLISHED"]),
    error: z.object({ code: z.string(), label: z.string() }).nullish(),
  }),
})

const LBA_MESSAGE_MAX_LENGTH = 2_000

export type IMcpStatutPublication = {
  id: string
  statut: "en_cours_de_traitement" | "publiee" | "ne_sera_pas_publiee" | "inconnu"
  motif: { code: string; libelle: string } | null
  message: string
}

// Délai de processJobPartnersForApi (LBA) : cron toutes les 5 minutes, de 30 s à 4 min par run.
export const MESSAGES_STATUT = {
  en_cours_de_traitement:
    "Offre enregistrée mais pas encore en ligne : La bonne alternance la contrôle et la complète avant de la publier, par un traitement automatique lancé toutes les 5 minutes. Compter en général moins de 10 minutes. Les contrôles peuvent encore conduire à un refus : vérifier avec statut_depot_offre. Pour une mise à jour, la version précédente reste en ligne d'ici là.",
  publiee: "Offre publiée sur La bonne alternance.",
  ne_sera_pas_publiee:
    "L'offre ne sera pas publiée, pour le motif indiqué. Si ce motif tient au contenu de l'offre, la corriger puis la renvoyer avec le même identifier.partner_job_id.",
  inconnu: "L'offre est enregistrée, mais son statut de publication n'a pas pu être lu. Le vérifier dans quelques minutes avec statut_depot_offre.",
} as const satisfies Record<IMcpStatutPublication["statut"], string>

const STATUTS_LBA = {
  WILL_BE_PUBLISHED: "en_cours_de_traitement",
  PUBLISHED: "publiee",
  WILL_NOT_BE_PUBLISHED: "ne_sera_pas_publiee",
} as const satisfies Record<z.output<typeof zLbaPublishingResponse>["publishing"]["status"], IMcpStatutPublication["statut"]>

export const zStatutDepotOffreInput = z.object({ id: zIdOffre.describe("Identifiant de l'offre (24 caractères hexadécimaux), tel que renvoyé par deposer_offre.") })
type IStatutDepotOffreInput = z.output<typeof zStatutDepotOffreInput>

export async function statutDepotOffre(input: IStatutDepotOffreInput, identity: Identity): Promise<IMcpStatutPublication> {
  const path = `/v3/jobs/${encodeURIComponent(input.id)}/publishing-informations`
  const response = await fetchLbaJson({ path, requestInit: { method: "GET" } }, identity)

  // 400 : identifiant qui n'est pas un ObjectId.
  if (response.status === 404 || response.status === 400) {
    throw new McpToolError(`Aucune offre déposée trouvée pour l'identifiant ${input.id}.`)
  }

  const { publishing } = parseLba(zLbaPublishingResponse, path, response)
  const statut = STATUTS_LBA[publishing.status]
  return {
    id: input.id,
    statut,
    motif: publishing.error ? { code: publishing.error.code, libelle: publishing.error.label } : null,
    message: MESSAGES_STATUT[statut],
  }
}

// Même parcours que la doc technique (section « Accès et habilitations ») : demande par e-mail, accord
// à l'organisation, clé sandbox pour tester en attendant.
export function getMessageDemandeHabilitationDepot(): string {
  const { subject } = demandeHabilitationsOpenapi[DEPOT_OFFRE_HABILITATION]
  return [
    `Cette clé d'API n'a pas l'habilitation ${DEPOT_OFFRE_HABILITATION}, requise pour déposer une offre.`,
    `Pour l'obtenir, l'utilisateur écrit à ${CONTACT_EMAIL}, objet « ${subject.fr} », en précisant son organisation et l'usage visé. E-mail pré-rempli : ${getDemandeHabilitationMailto(DEPOT_OFFRE_HABILITATION, "fr")}`,
    "L'habilitation est accordée à l'organisation : elle s'applique aussitôt à toutes ses clés production, sans en créer de nouvelle.",
    `En attendant, une clé sandbox, créée sur ${config.publicUrl}/fr/compte/profil, permet de tester le dépôt sur l'environnement de test.`,
    `Détails : ${config.publicUrl}/fr/documentation-technique#${accesHabilitationsSectionOpenapi.anchor.fr}`,
  ].join("\n")
}

const depotLimiter = createFixedWindowLimiter({ max: JOB_OFFER_WRITE_RATE_LIMIT.max, windowMs: JOB_OFFER_WRITE_RATE_LIMIT.timeWindow })

export async function deposerOffre(input: IDeposerOffreInput, identity: Identity, apiKeyId: string): Promise<IMcpStatutPublication> {
  // Même contrôle que l'authorizationnMiddleware de POST /job/v1/offer : rôle de l'organisation,
  // de l'administrateur ou de la clé sandbox.
  if (!isAuthorizedUser(DEPOT_OFFRE_HABILITATION, identity.user, { users: [] }, identity.organisation, identity.apiKeyEnv)) {
    throw new McpForbiddenError(getMessageDemandeHabilitationDepot())
  }

  // Même quota que POST /job/v1/offer, compté à part : le quota de la route MCP couvre tous les outils.
  const attenteMs = depotLimiter.consume(apiKeyId)
  if (attenteMs !== null) {
    throw new McpToolError(
      `Quota de dépôt atteint : ${JOB_OFFER_WRITE_RATE_LIMIT.max} dépôts d'offre par minute et par clé d'API, comme POST /job/v1/offer. Réessayer dans ${Math.ceil(attenteMs / 1000)} secondes.`
    )
  }

  const path = "/v3/jobs"
  const response = await fetchLbaJson({ path, requestInit: { method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" } } }, identity)

  // Le message de validation de LBA nomme les champs refusés : il est relayé pour que l'appelant corrige.
  if (response.status === 400) {
    const message = (response.data as { message?: unknown } | null)?.message
    const detail = typeof message === "string" ? ` : ${message.slice(0, LBA_MESSAGE_MAX_LENGTH)}` : "."
    throw new McpToolError(`La bonne alternance a refusé l'offre${detail}`)
  }

  // Un 403 signifie que LBA et le contrôle ci-dessus divergent : il reste une erreur serveur.
  const { id } = parseLba(zLbaJobCreateResponse, path, response)

  // L'offre est enregistrée : un échec de lecture du statut ne doit pas faire croire au modèle que le
  // dépôt a échoué, ce qui l'inciterait à renvoyer l'offre.
  try {
    return await statutDepotOffre({ id }, identity)
  } catch (error) {
    logger.warn({ err: error, id }, "mcp.deposerOffre: offre enregistrée, statut de publication illisible")
    captureException(error)
    return { id, statut: "inconnu", motif: null, message: MESSAGES_STATUT.inconnu }
  }
}

export async function rechercherFormations(input: IRechercherFormationsInput, identity: Identity): Promise<IMcpPage<IMcpFormation>> {
  if (input.q !== undefined && (input.romes !== undefined || input.rncp !== undefined)) {
    throw new McpToolError("Fournir soit q (texte libre), soit romes / rncp, pas les deux.")
  }
  const geo = await resolveLieu(input)

  if (input.q !== undefined) {
    const result = await searchLbaText("formations", { ...input, q: input.q }, geo, identity)
    return { resultats: result.hits.map(searchHitToFormation), page: result.page, nombre_pages: result.nbPages, total: result.nbHits }
  }

  if (input.romes === undefined && input.rncp === undefined && geo === null) {
    throw new McpToolError("Préciser au moins un critère : q, romes, rncp, ou un lieu (code_commune ou latitude/longitude).")
  }

  const query: IFormationSearchApiQuery = {
    page_size: MCP_PAGE_SIZE,
    page_index: input.page,
    latitude: geo?.latitude,
    longitude: geo?.longitude,
    radius: input.rayon_km,
    target_diploma_level: input.niveau_diplome,
    romes: input.romes,
    rncp: input.rncp,
    include_archived: false,
  }
  const { data, pagination } = await searchFormation(query)
  const lbaSiteUrl = getLbaSiteUrl(identity)

  return {
    resultats: data.map((formation) => formationToMcp(formation, lbaSiteUrl)),
    page: pagination.page_index,
    nombre_pages: pagination.page_count,
    total: null,
  }
}
