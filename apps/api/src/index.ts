import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MongoClient, type Db } from "mongodb"
import { serve } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { Hono } from "hono"
import { readConfig, type Config } from "./config.ts"
import { createStore, initializeDatabase, seedDatabase } from "./store.ts"
import { createGraphQLRoutes } from "./graphql-http.ts"
import { createVoiceRoutes } from "./voice-http.ts"
import { resolveProjectRoot, type GraphQLStore } from "./graphql.ts"

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ")

export function createApiApp(store: GraphQLStore, db: Pick<Db, "command">, config: Config) {
  const app = new Hono()
  app.use("*", async (c, next) => {
    c.header("Content-Security-Policy", CONTENT_SECURITY_POLICY)
    c.header("X-Frame-Options", "DENY")
    c.header("X-Content-Type-Options", "nosniff")
    c.header("Referrer-Policy", "no-referrer")
    return await next()
  })
  app.onError((_error, c) => c.json({ error: "The request could not be completed" }, 500))
  app.get("/health", async (c) => {
    try {
      await db.command({ ping: 1 })
      return c.json({ ready: true, storage: "MongoDB Atlas", payment: "simulated" })
    } catch {
      return c.json({ ready: false }, 503)
    }
  })
  const graphql = createGraphQLRoutes(store, config)
  app.route("/", graphql.app)
  app.route(
    "/api/voice",
    createVoiceRoutes({ principal: store.principal, get: store.get }, config, fetch, store.deny),
  )
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404))
  const webRoot = resolve(resolveProjectRoot(import.meta.url), "dist/web")
  if (existsSync(webRoot)) {
    app.use("/*", serveStatic({ root: webRoot }))
    app.get("*", serveStatic({ path: resolve(webRoot, "index.html") }))
  }
  return { app, server: graphql.server }
}

const isMain = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href,
)

if (isMain) {
  const config = readConfig()
  const client = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 15_000 })
  try {
    await client.connect()
    const db = client.db(config.MONGODB_DB)
    await db.command({ ping: 1 })
    await initializeDatabase(db)
    await seedDatabase(db)
    const store = createStore(client, db)
    const { app, server: apollo } = createApiApp(store, db, config)
    const httpServer = serve({ fetch: app.fetch, port: config.API_PORT, hostname: "127.0.0.1" })
    console.log(`PayProof listening on http://127.0.0.1:${config.API_PORT}`)

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) return
      shuttingDown = true
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()))
      await apollo.stop().catch(() => {})
      await client.close().catch(() => {})
    }
    process.once("SIGINT", () => void shutdown())
    process.once("SIGTERM", () => void shutdown())
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
}
