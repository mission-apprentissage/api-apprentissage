import { zRoutes } from "shared"

import config from "@/config.js"
import type { Server } from "@/server/server.js"
import { buildForwardIdentity, forwardApiRequest } from "@/services/forward/forwardApi.service.js"
import { getUserFromRequest } from "@/services/security/authenticationService.js"
import { JOB_OFFER_WRITE_RATE_LIMIT } from "@/services/security/rateLimits.js"

export const jobRoutes = ({ server }: { server: Server }) => {
  server.get(
    "/job/v1/search",
    {
      schema: zRoutes.get["/job/v1/search"],
      onRequest: [server.auth(zRoutes.get["/job/v1/search"])],
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.get["/job/v1/search"])
      const querystring = new URL(request.url, config.apiPublicUrl).search

      return forwardApiRequest(
        {
          path: "/v3/jobs/search",
          querystring,
          requestInit: { method: "GET" },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.post(
    "/job/v1/offer",
    {
      schema: zRoutes.post["/job/v1/offer"],
      onRequest: [server.auth(zRoutes.post["/job/v1/offer"])],
      config: { rateLimit: JOB_OFFER_WRITE_RATE_LIMIT },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.post["/job/v1/offer"])

      return forwardApiRequest(
        {
          path: "/v3/jobs",
          requestInit: {
            method: "POST",
            body: JSON.stringify(request.body),
            headers: { "Content-Type": "application/json" },
          },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.post(
    "/job/v1/apply",
    {
      schema: zRoutes.post["/job/v1/apply"],
      onRequest: [server.auth(zRoutes.post["/job/v1/apply"])],
      bodyLimit: 5 * 1024 ** 2, // 5MB
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.post["/job/v1/apply"])

      return forwardApiRequest(
        {
          path: "/v2/application",
          requestInit: {
            method: "POST",
            body: JSON.stringify(request.body),
            headers: { "Content-Type": "application/json" },
          },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.put(
    "/job/v1/offer/:id",
    {
      schema: zRoutes.put["/job/v1/offer/:id"],
      onRequest: [server.auth(zRoutes.put["/job/v1/offer/:id"])],
      config: { rateLimit: JOB_OFFER_WRITE_RATE_LIMIT },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.put["/job/v1/offer/:id"])

      return forwardApiRequest(
        {
          path: `/v3/jobs/${encodeURIComponent(request.params.id)}`,
          requestInit: {
            method: "PUT",
            body: JSON.stringify(request.body),
            headers: { "Content-Type": "application/json" },
          },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.get(
    "/job/v1/offer/:id",
    {
      schema: zRoutes.get["/job/v1/offer/:id"],
      onRequest: [server.auth(zRoutes.get["/job/v1/offer/:id"])],
      config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.get["/job/v1/offer/:id"])

      return forwardApiRequest(
        {
          path: `/v3/jobs/${encodeURIComponent(request.params.id)}`,
          requestInit: { method: "GET" },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.get(
    "/job/v1/offer/:id/publishing-informations",
    {
      schema: zRoutes.get["/job/v1/offer/:id/publishing-informations"],
      onRequest: [server.auth(zRoutes.get["/job/v1/offer/:id/publishing-informations"])],
      config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.get["/job/v1/offer/:id/publishing-informations"])

      return forwardApiRequest(
        {
          path: `/v3/jobs/${encodeURIComponent(request.params.id)}/publishing-informations`,
          requestInit: { method: "GET" },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )

  server.get(
    "/job/v1/export",
    {
      schema: zRoutes.get["/job/v1/export"],
      onRequest: [server.auth(zRoutes.get["/job/v1/export"])],
      config: { rateLimit: { max: 2, timeWindow: "1 minute" } },
    },
    async (request, response) => {
      const user = getUserFromRequest(request, zRoutes.get["/job/v1/export"])

      return forwardApiRequest(
        {
          path: `/v3/jobs/export`,
          requestInit: { method: "GET" },
        },
        response,
        buildForwardIdentity(user, request)
      )
    }
  )
}
