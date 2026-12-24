import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MongoClient, type Db } from "mongodb"
import { serve } from "@hono/node-server"
import { ApolloServer } from "@apollo/server"
import { unwrapResolverError } from "@apollo/server/errors"
import { startServerAndCreateHonoHandler } from "@conao3/apollo-server-integration-hono"
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import * as z from "zod"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { equalSecret, isPlaceholderValue } from "../../../packages/core/src/secret.ts"
import { createPaymentService, initializePaymentDatabase } from "./service.ts"

const paymentConfigSchema = z.object({
  PAYMENT_MONGODB_URI: z
    .string()
    .min(1)
    .refine((value) => !isPlaceholderValue(value), {
      message: "Replace placeholder PAYMENT_MONGODB_URI before starting the payment service",
    }),
  PAYMENT_MONGODB_DB: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  PAYMENT_API_KEY: z
    .string()
    .min(32)
    .refine((value) => !isPlaceholderValue(value), {
      message: "Replace placeholder PAYMENT_API_KEY before starting the payment service",
    }),
  PAYMENT_PORT: z.coerce.number().int().min(1).max(65535).default(4101),
})
export type PaymentConfig = z.infer<typeof paymentConfigSchema>

export function readPaymentConfig(env: NodeJS.ProcessEnv = process.env): PaymentConfig {
  return paymentConfigSchema.parse(env)
}

const typeDefs = `type Payment { id: ID!, tenant: String!, operationId: ID!, invoiceId: ID!, payloadHash: String!, amountCents: Int!, currency: String!, beneficiaryAccount: String!, receipt: String!, recordedAt: String! } input PaymentInput { tenant: String!, operationId: ID!, invoiceId: ID!, payloadHash: String!, amountCents: Int!, currency: String!, beneficiaryAccount: String! } input VoidInput { tenant: String!, operationId: ID!, invoiceId: ID! } type VoidResult { voided: Boolean!, payment: Payment } type Query { payment(tenant: String!, operationId: ID!): Payment } type Mutation { recordPayment(input: PaymentInput!): Payment! voidOperation(input: VoidInput!): VoidResult! }`

export function createPaymentApp(db: Db, config: Pick<PaymentConfig, "PAYMENT_API_KEY">) {
  const service = createPaymentService(db)
  const app = new Hono()
  app.onError((_error, c) => c.json({ error: "The payment request could not be completed" }, 500))
  app.get("/health", async (c) => {
    try {
      await db.command({ ping: 1 })
      return c.json({ service: "simulated-payment", ready: true })
    } catch {
      return c.json({ service: "simulated-payment", ready: false }, 503)
    }
  })
  app.use("/api/graphql", async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("X-Content-Type-Options", "nosniff")
    if (c.req.method !== "POST") return c.json({ error: "Method not allowed" }, 405)
    const header = c.req.header("x-payproof-payment-key")
    if (!header || !equalSecret(header, config.PAYMENT_API_KEY))
      return c.json({ error: "Unauthorized" }, 401)
    return await next()
  })
  app.use(
    "/api/graphql",
    bodyLimit({
      maxSize: 32 * 1024,
      onError: (c) => c.json({ error: "Payment request body exceeds 32 KiB" }, 413),
    }),
  )
  const server = new ApolloServer({
    typeDefs,
    includeStacktraceInErrorResponses: false,
    introspection: false,
    formatError(formatted, error) {
      const original = unwrapResolverError(error)
      if (original instanceof PayProofError) {
        return {
          ...formatted,
          message: original.message,
          extensions: { code: original.code },
        }
      }
      if (!formatted.path) return formatted
      return {
        ...formatted,
        message: "The payment request could not be completed",
        extensions: { code: "INTERNAL_SERVER_ERROR" },
      }
    },
    resolvers: {
      Payment: { id: (p: { _id: string }) => p._id },
      Query: {
        payment: (_: unknown, args: { tenant: string; operationId: string }) =>
          service.find(args.tenant, args.operationId),
      },
      Mutation: {
        recordPayment: (_: unknown, args: { input: unknown }) => service.record(args.input),
        voidOperation: (_: unknown, args: { input: unknown }) => service.voidOperation(args.input),
      },
    },
  })
  app.post("/api/graphql", startServerAndCreateHonoHandler(server))
  return { app, server }
}

const isMain = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href,
)

if (isMain) {
  const config = readPaymentConfig()
  const client = new MongoClient(config.PAYMENT_MONGODB_URI, { serverSelectionTimeoutMS: 15_000 })
  try {
    await client.connect()
    const db = client.db(config.PAYMENT_MONGODB_DB)
    await db.command({ ping: 1 })
    await initializePaymentDatabase(db)
    const { app, server: apollo } = createPaymentApp(db, config)
    const httpServer = serve({
      fetch: app.fetch,
      port: config.PAYMENT_PORT,
      hostname: "127.0.0.1",
    })
    console.log(`Simulated payment ledger listening on http://127.0.0.1:${config.PAYMENT_PORT}`)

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
