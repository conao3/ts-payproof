import { MongoClient } from "mongodb"
import { serve } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { Hono } from "hono"
import { readConfig } from "./config.ts"
import { createStore, initializeDatabase, seedDatabase } from "./store.ts"
import { createGraphQLRoutes } from "./graphql-http.ts"
import { createVoiceRoutes } from "./voice-http.ts"

const config = readConfig()
const client = new MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 15_000 })
await client.connect()
const db = client.db(config.MONGODB_DB)
await db.command({ ping: 1 })
await initializeDatabase(db)
await seedDatabase(db)
const store = createStore(client, db)
const app = new Hono()
app.get("/health", async (c) => {
  await db.command({ ping: 1 })
  return c.json({ ready: true, storage: "MongoDB Atlas", payment: "simulated" })
})
app.route("/", createGraphQLRoutes(store, config).app)
app.route("/api/voice", createVoiceRoutes({ principal: store.principal, get: store.get }, config))
app.use("/*", serveStatic({ root: "./dist/web" }))
app.get("*", serveStatic({ path: "./dist/web/index.html" }))
serve({ fetch: app.fetch, port: 4100, hostname: "127.0.0.1" })
console.log("PayProof listening on http://127.0.0.1:4100")
