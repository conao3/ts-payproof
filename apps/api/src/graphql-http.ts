import { ApolloServer } from "@apollo/server"
import { unwrapResolverError } from "@apollo/server/errors"
import { startServerAndCreateHonoHandler } from "@conao3/apollo-server-integration-hono"
import { getConnInfo } from "@hono/node-server/conninfo"
import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { deleteCookie, getCookie, setCookie } from "hono/cookie"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { readSession } from "./auth.ts"
import type { Config } from "./config.ts"
import { createResolvers, typeDefs, type GraphQLContext } from "./graphql.ts"
import type { Store } from "./store.ts"
import { preserveHonoHeaders } from "./http-handler.ts"

/** Address of the direct peer. Forwarded headers are caller-controlled, so they are not used. */
function clientAddress(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? "unknown"
  } catch {
    return "unknown"
  }
}

export function createGraphQLRoutes(store: Store, config: Config) {
  const app = new Hono()
  const url = new URL(config.APP_ORIGIN)
  const secure = url.protocol === "https:"
  const route = "/api/graphql"
  app.use(route, async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("X-Content-Type-Options", "nosniff")
    if (c.req.method !== "POST") return c.json({ error: "Method not allowed" }, 405)
    const fetchSite = c.req.header("sec-fetch-site")
    if (fetchSite && fetchSite !== "same-origin")
      return c.json({ error: "Cross-site requests are not allowed" }, 403)
    const origin = c.req.header("origin")
    if (!origin || origin !== url.origin) return c.json({ error: "Origin not allowed" }, 403)
    return await next()
  })
  // Allow for JSON escaping of a 30,000-character email plus normal operation overhead.
  app.use(
    route,
    bodyLimit({
      maxSize: 256 * 1024,
      onError: (c) => c.json({ error: "GraphQL request body exceeds 256 KiB" }, 413),
    }),
  )
  const server = new ApolloServer<GraphQLContext>({
    typeDefs,
    resolvers: createResolvers(store, config),
    includeStacktraceInErrorResponses: false,
    introspection: process.env.NODE_ENV !== "production",
    formatError(formatted, error) {
      const original = unwrapResolverError(error)
      if (original instanceof PayProofError) {
        return {
          ...formatted,
          message: original.message,
          extensions: { code: original.code, ...(original.field && { field: original.field }) },
        }
      }
      // Keep GraphQL's own parse, validation and coercion diagnostics, but not resolver internals.
      if (!formatted.path) return formatted
      return {
        ...formatted,
        message: "The request could not be completed",
        extensions: { code: "INTERNAL_SERVER_ERROR" },
      }
    },
  })
  const handler = startServerAndCreateHonoHandler(server, {
    context: async ({ c }) => ({
      client: clientAddress(c),
      actor: readSession(getCookie(c, "payproof_session"), config.SESSION_SIGNING_KEY),
      session: (value) => {
        if (value)
          setCookie(c, "payproof_session", value, {
            httpOnly: true,
            secure,
            sameSite: "Strict",
            path: "/",
            maxAge: 8 * 60 * 60,
          })
        else deleteCookie(c, "payproof_session", { path: "/" })
      },
    }),
  })
  app.post(route, preserveHonoHeaders(handler))
  return { app, server }
}
