import * as z from "zod"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test"
import { Hono } from "hono"
import type { Db, MongoClient } from "mongodb"
import type { Config } from "../src/config.ts"
import { resolveProjectRoot, typeDefs } from "../src/graphql.ts"
import { createGraphQLRoutes } from "../src/graphql-http.ts"
import { LOGIN_WINDOW_MS, MAX_LOGIN_FAILURES } from "../src/login-limiter.ts"
import { createApiApp } from "../src/index.ts"
import { createStore, type Store } from "../src/store.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { digest, type Actor, type Invoice, type Vendor } from "../../../packages/core/src/model.ts"

const config: Config = {
  MONGODB_URI: "mongodb://database.example.test",
  MONGODB_DB: "synthetic",
  LLM_BASE_URL: "https://model.example.test",
  LLM_API_KEY: "synthetic-model-key",
  LLM_MODEL: "synthetic-model",
  MOCK_PAYMENT_API_URL: "https://ledger.example.test",
  PAYMENT_API_KEY: "synthetic-payment-key-not-a-real-secret",
  SESSION_SIGNING_KEY: "synthetic-signing-key-not-a-real-secret",
  OPERATOR_ACCESS_KEY: "synthetic-operator-access-key",
  APPROVER_ACCESS_KEY: "synthetic-approver-access-key",
  SECOND_APPROVER_ACCESS_KEY: "synthetic-second-approver-key",
  APP_ORIGIN: "https://app.example.test",
  API_PORT: 4100,
}
const id = "53a72c45-9b01-4e92-8847-cd4ad344a824"
const email = "Synthetic invoice from supplier.example for 1.01 CAD"
const submission = "synthetic-submission"
const submitQuery =
  "mutation Submit($email: String!, $key: String!) { submitInvoiceEmail(email: $email, idempotencyKey: $key) { id status sourceEmail } }"
const reviseQuery =
  "mutation Revise($id: ID!, $rev: Int!, $cents: Int!, $account: String!) { revisePayment(invoiceId: $id, expectedRevision: $rev, amountCents: $cents, beneficiaryAccount: $account) { id revision } }"
const invoiceQuery = "query Invoice($id: ID!) { invoice(id: $id) { id } }"

const sampleVendor: Vendor = {
  _id: "cedar-supply",
  tenant: "maple-ridge",
  name: "Cedar Supply Co.",
  account: "CA-DEMO-001-0042",
  contactRef: "cedar-finance",
  contactName: "Alex Chen",
  contactPhone: "+1-416-555-0142",
  revision: 1,
  fence: 0,
}

function received(sourceEmail = email): Invoice {
  return {
    _id: id,
    tenant: "maple-ridge",
    submissionKey: submission,
    sourceEmail,
    sourceHash: digest(sourceEmail),
    createdAt: "2026-11-14T15:00:00Z",
    updatedAt: "2026-11-14T15:00:00Z",
    revision: 0,
    status: "received",
    proposal: null,
    vendor: null,
    policyRevision: 1,
    verification: null,
    approval: null,
    operationId: null,
    payment: null,
    events: [],
    error: null,
  }
}
const summary = {
  id,
  createdAt: "2026-11-14T15:00:00.000Z",
  updatedAt: "2026-11-14T15:00:00.000Z",
  revision: 0,
  status: "received" as const,
  vendorName: null,
  invoiceNumber: null,
  amountCents: null,
}
function fakeStore() {
  const epochs = new Map<string, number>()
  return {
    revokeSessions: vi.fn(async (actor: Actor, epoch: number) => {
      if ((epochs.get(actor.id) ?? 0) === epoch) epochs.set(actor.id, epoch + 1)
    }),
    resyncRequired: vi.fn(async () => false),
    closeDispatch: vi.fn(),
    principal: vi.fn(async ({ id: actorId, tenant, role }: Actor) => ({
      id: actorId,
      tenant,
      role,
      sessionEpoch: epochs.get(actorId) ?? 0,
      _id: actorId,
      enabled: true,
      policyRevision: 1,
      fence: 0,
    })),
    get: vi.fn<Store["get"]>(async () => received()),
    deny: vi.fn<Store["deny"]>(),
    submit: vi.fn<Store["submit"]>(async (_actor, sourceEmail) => received(sourceEmail)),
    list: vi.fn<Store["list"]>(async () => ({
      items: [summary],
      next: { createdAt: summary.createdAt, id },
      totalCount: 2,
      awaitingReviewCount: 1,
    })),
    vendorList: vi.fn<Store["vendorList"]>(async () => [sampleVendor]),
    startExtraction: vi.fn(),
    lookupVendor: vi.fn(),
    audit: vi.fn(),
    propose: vi.fn(),
    extractionFailed: vi.fn(),
    verify: vi.fn(),
    approve: vi.fn(),
    revise: vi.fn<Store["revise"]>(async () => ({ ...received(), revision: 1 })),
    cancel: vi.fn(),
    claimDispatch: vi.fn(),
    finishDispatch: vi.fn(),
    agentFor: vi.fn((actor: Actor) => ({
      id: `${actor.tenant}-agent`,
      tenant: actor.tenant,
      role: "agent" as const,
    })),
  } satisfies Store
}
let routes: ReturnType<typeof createGraphQLRoutes>
let app: Hono
let store: ReturnType<typeof fakeStore>
beforeEach(() => {
  store = fakeStore()
  routes = createGraphQLRoutes(store, config)
  const host = new Hono()
  host.route("/", routes.app)
  app = host
})
afterEach(async () => {
  await routes.server.stop().catch(() => {})
})
function graph(query: string, variables: unknown, cookie?: string, targetApp: Hono = app) {
  return targetApp.request("/api/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: config.APP_ORIGIN,
      ...(cookie && { cookie }),
    },
    body: JSON.stringify({ query, variables }),
  })
}
async function signIn(
  key = config.OPERATOR_ACCESS_KEY,
  expectedRole: "operator" | "approver" = "operator",
  targetApp: Hono = app,
) {
  const response = await graph(
    "mutation Login($key: String!) { login(accessKey: $key) { role } }",
    { key },
    undefined,
    targetApp,
  )
  expect(await response.json()).toEqual({ data: { login: { role: expectedRole } } })
  const header = response.headers.get("set-cookie")
  expect(header).toContain("HttpOnly")
  expect(header).toContain("Secure")
  expect(header).toContain("SameSite=Strict")
  return header!.split(";")[0]!
}

it("uses the production HTTP route, session, and same-origin handling", async () => {
  const response = await graph(submitQuery, { email, key: submission }, await signIn())
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toEqual({
    data: { submitInvoiceEmail: { id, status: "received", sourceEmail: email } },
  })
  expect(store.submit).toHaveBeenCalledWith(
    expect.objectContaining({ tenant: "maple-ridge", role: "operator" }),
    email,
    submission,
  )
  const unauthenticated = await graph(invoiceQuery, { id })
  expect(await unauthenticated.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })
  const crossOrigin = await app.request("/api/graphql", {
    method: "POST",
    headers: { origin: "https://other.example.test" },
  })
  expect(crossOrigin.status).toBe(403)
})

it("serves viewer, invoices, vendors, and clears the session cookie on logout", async () => {
  const anonymousViewer = await graph("query { viewer { id role } }", {})
  expect(await anonymousViewer.json()).toEqual({ data: { viewer: null } })

  const unauthList = await graph("query { invoices { totalCount } }", {})
  expect(await unauthList.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })
  const unauthVendors = await graph("query { vendors { id } }", {})
  expect(await unauthVendors.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })

  const cookie = await signIn()
  const signedViewer = await graph("query { viewer { id role organization } }", {}, cookie)
  expect(await signedViewer.json()).toEqual({
    data: {
      viewer: {
        id: "maple-ridge-operator",
        role: "operator",
        organization: "Maple Ridge Construction",
      },
    },
  })

  const workspace = await graph(
    "query { invoices { items { id status } nextCursor totalCount awaitingReviewCount } vendors { id name account } }",
    {},
    cookie,
  )
  const workspaceBody = await workspace.json()
  expect(workspaceBody).toEqual({
    data: {
      invoices: {
        items: [{ id, status: "received" }],
        nextCursor: expect.any(String),
        totalCount: 2,
        awaitingReviewCount: 1,
      },
      vendors: [
        {
          id: sampleVendor._id,
          name: sampleVendor.name,
          account: sampleVendor.account,
        },
      ],
    },
  })

  expect(store.list).toHaveBeenLastCalledWith(expect.anything(), 25, null)
  const pageQuery =
    "query Page($after: String) { invoices(first: 5, after: $after) { totalCount } }"
  await graph(pageQuery, { after: workspaceBody.data.invoices.nextCursor }, cookie)
  expect(store.list).toHaveBeenLastCalledWith(expect.anything(), 5, {
    createdAt: summary.createdAt,
    id,
  })
  const badCursor = await graph(pageQuery, { after: "not-a-cursor" }, cookie)
  expect(await badCursor.json()).toMatchObject({
    errors: [{ extensions: { code: "BAD_USER_INPUT", field: "after" } }],
  })

  const loggedOut = await graph("mutation { logout }", {}, cookie)
  expect(await loggedOut.json()).toEqual({ data: { logout: true } })
  const clearedHeader = loggedOut.headers.get("set-cookie") ?? ""
  expect(clearedHeader).toContain("payproof_session=;")
  const replayed = await graph("query { vendors { id } }", {}, cookie)
  expect(await replayed.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })
  const signedInAgain = await graph("query { vendors { id } }", {}, await signIn())
  expect(await signedInAgain.json()).toHaveProperty("data.vendors")
})

it("enforces operator and approver role boundaries across GraphQL mutations", async () => {
  const currentInvoice: Invoice = {
    ...received(),
    revision: 1,
    status: "awaiting_approval",
    proposal: {
      vendorId: sampleVendor._id,
      invoiceNumber: "CS-1108",
      amountCents: 245000,
      currency: "CAD",
      beneficiaryAccount: sampleVendor.account,
      reason: "Routine invoice",
    },
    vendor: sampleVendor,
  }
  const collections = {
    invoices: {
      findOne: vi.fn(async () => structuredClone(currentInvoice)),
      updateOne: vi.fn(async () => ({ matchedCount: 1 })),
      insertOne: vi.fn(),
      findOneAndUpdate: vi.fn(),
    },
    vendors: { findOne: vi.fn(async () => sampleVendor), updateOne: vi.fn() },
    principals: {
      findOne: vi.fn(async ({ _id, role }: { _id: string; role: Actor["role"] }) => ({
        _id,
        id: _id,
        tenant: "maple-ridge",
        role,
        enabled: true,
        policyRevision: 1,
        fence: 0,
      })),
      updateOne: vi.fn(),
    },
    security_events: { insertOne: vi.fn() },
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock MongoDB collections for HTTP role-boundary checks.
  const db = { collection: (name: keyof typeof collections) => collections[name] } as unknown as Db
  const session = { withTransaction: (fn: () => Promise<unknown>) => fn() }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stand-in transaction session.
  const client = {
    withSession: (fn: (s: typeof session) => unknown) => fn(session),
  } as unknown as MongoClient

  const realRoutes = createGraphQLRoutes(createStore(client, db), config)
  const realApp = new Hono()
  realApp.route("/", realRoutes.app)
  try {
    const operatorCookie = await signIn(config.OPERATOR_ACCESS_KEY, "operator", realApp)
    const approverCookie = await signIn(config.APPROVER_ACCESS_KEY, "approver", realApp)

    const operatorVerify = await graph(
      'mutation Verify($id: ID!, $rev: Int!) { recordIndependentVerification(invoiceId: $id, expectedRevision: $rev, contactRef: "cedar-finance", evidence: "Confirmed details directly with saved supplier phone") { id } }',
      { id, rev: 1 },
      operatorCookie,
      realApp,
    )
    expect(await operatorVerify.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })

    const operatorApprove = await graph(
      "mutation Approve($id: ID!, $rev: Int!, $hash: String!) { approvePayment(invoiceId: $id, expectedRevision: $rev, payloadHash: $hash) { id } }",
      { id, rev: 1, hash: "a".repeat(64) },
      operatorCookie,
      realApp,
    )
    expect(await operatorApprove.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })

    const approverSubmit = await graph(
      submitQuery,
      { email, key: submission },
      approverCookie,
      realApp,
    )
    expect(await approverSubmit.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })

    const approverRunAgent = await graph(
      "mutation Run($id: ID!, $rev: Int!) { runInvoiceAgent(invoiceId: $id, expectedRevision: $rev) { id } }",
      { id, rev: 1 },
      approverCookie,
      realApp,
    )
    expect(await approverRunAgent.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })

    const approverDispatch = await graph(
      "mutation Dispatch($id: ID!, $rev: Int!) { dispatchPayment(invoiceId: $id, expectedRevision: $rev) { id } }",
      { id, rev: 1 },
      approverCookie,
      realApp,
    )
    expect(await approverDispatch.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })

    const approverRevise = await graph(
      reviseQuery,
      { id, rev: 1, cents: 250000, account: "CA-DEMO-001-0042" },
      approverCookie,
      realApp,
    )
    expect(await approverRevise.json()).toMatchObject({
      errors: [{ extensions: { code: "FORBIDDEN" } }],
    })
  } finally {
    await realRoutes.server.stop()
  }
})

it("returns field diagnostics for blank source and bad invoice IDs without changing audit state", async () => {
  const cookie = await signIn()
  const blank = await graph(submitQuery, { email: " ".repeat(24), key: submission }, cookie)
  expect(await blank.json()).toMatchObject({
    errors: [{ extensions: { code: "BAD_USER_INPUT", field: "email" } }],
  })
  const malformed = await graph(invoiceQuery, { id: "not-a-uuid" }, cookie)
  expect(await malformed.json()).toMatchObject({
    errors: [{ extensions: { code: "BAD_USER_INPUT", field: "id" } }],
  })
  expect(store.submit).not.toHaveBeenCalled()
  expect(store.get).not.toHaveBeenCalled()
  expect(store.deny).not.toHaveBeenCalled()
})

it("rejects out-of-range cents and passes exact cents and a normalized account to a valid revision", async () => {
  const cookie = await signIn()
  const args = { id, rev: 0, account: " ca-demo-001-0042 " }
  const outside = await graph(reviseQuery, { ...args, cents: 100_000_001 }, cookie)
  expect(await outside.json()).toMatchObject({
    errors: [{ extensions: { code: "BAD_USER_INPUT", field: "amountCents" } }],
  })
  expect(store.revise).not.toHaveBeenCalled()
  const accepted = await graph(reviseQuery, { ...args, cents: 101 }, cookie)
  expect(await accepted.json()).toEqual({ data: { revisePayment: { id, revision: 1 } } })
  expect(store.revise).toHaveBeenCalledWith(expect.anything(), id, 0, 101, "CA-DEMO-001-0042")
})

it("preserves explicitly safe application errors without exposing their causes or unknown errors", async () => {
  const cookie = await signIn()
  const internalError = new Error("synthetic storage internals")
  store.submit.mockRejectedValueOnce(
    new PayProofError("SUBMISSION_CONFLICT", "Submission key is already in use", undefined, {
      cause: internalError,
    }),
  )
  store.submit.mockRejectedValueOnce(internalError)
  const conflict = await graph(submitQuery, { email, key: submission }, cookie)
  expect(await conflict.json()).toMatchObject({
    errors: [
      { message: "Submission key is already in use", extensions: { code: "SUBMISSION_CONFLICT" } },
    ],
  })
  const failed = await graph(submitQuery, { email, key: submission }, cookie)
  const body = await failed.json()
  expect(body).toMatchObject({
    errors: [
      {
        message: "The request could not be completed",
        extensions: { code: "INTERNAL_SERVER_ERROR" },
      },
    ],
  })
  expect(JSON.stringify(body)).not.toContain(internalError.message)
})

it("rejects oversized GraphQL bodies before executing a resolver", async () => {
  const response = await graph(submitQuery, { email: " ".repeat(256 * 1024), key: submission })
  expect(response.status).toBe(413)
  expect(store.principal).not.toHaveBeenCalled()
  expect(store.submit).not.toHaveBeenCalled()
})

it("rejects missing Origin, cross-site Sec-Fetch-Site, GET requests, and disables production introspection", async () => {
  const missingOrigin = await app.request("/api/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "query { viewer { id } }" }),
  })
  expect(missingOrigin.status).toBe(403)

  const crossSiteFetch = await app.request("/api/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: config.APP_ORIGIN,
      "sec-fetch-site": "cross-site",
    },
    body: JSON.stringify({ query: "query { viewer { id } }" }),
  })
  expect(crossSiteFetch.status).toBe(403)

  const getMethod = await app.request("/api/graphql?query=%7Bviewer%7Bid%7D%7D", {
    method: "GET",
    headers: { origin: config.APP_ORIGIN },
  })
  expect(getMethod.status).toBe(405)

  const previousNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = "production"
  const prodRoutes = createGraphQLRoutes(store, config)
  const prodApp = new Hono()
  prodApp.route("/", prodRoutes.app)
  try {
    const introspection = await graph(
      "query { __schema { queryType { name } } }",
      {},
      undefined,
      prodApp,
    )
    expect(await introspection.json()).toMatchObject({
      errors: [expect.objectContaining({ message: expect.stringMatching(/introspection/i) })],
    })
  } finally {
    process.env.NODE_ENV = previousNodeEnv
    await prodRoutes.server.stop()
  }
})

it("applies global security headers, returns JSON 404 for unknown /api/* routes, and handles /health failures safely", async () => {
  const ping = vi
    .fn<() => Promise<{ ok: number }>>()
    .mockResolvedValueOnce({ ok: 1 })
    .mockRejectedValueOnce(new Error("mongodb+srv://secret-user:pw@cluster0.example.mongodb.net"))
  const api = createApiApp(store, { command: ping }, config)
  try {
    const okHealth = await api.app.request("/health")
    expect(okHealth.status).toBe(200)
    expect(okHealth.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
    expect(okHealth.headers.get("x-frame-options")).toBe("DENY")
    expect(okHealth.headers.get("x-content-type-options")).toBe("nosniff")
    expect(okHealth.headers.get("referrer-policy")).toBe("no-referrer")
    expect(await okHealth.json()).toMatchObject({ ready: true })

    const failedHealth = await api.app.request("/health")
    expect(failedHealth.status).toBe(503)
    const failedText = await failedHealth.text()
    expect(JSON.parse(failedText)).toEqual({ ready: false })
    expect(failedText).not.toContain("cluster0.example.mongodb.net")

    const unknownApi = await api.app.request("/api/unknown-endpoint")
    expect(unknownApi.status).toBe(404)
    expect(unknownApi.headers.get("content-type")).toContain("application/json")
    expect(await unknownApi.json()).toEqual({ error: "Not found" })
  } finally {
    await api.server.stop()
  }
})

it("records security denials on failed login, disabled principal, and forbidden submit without logging secrets or duplicating operational failures", async () => {
  const wrongSecret = "wrong-secret-access-key-that-must-never-be-logged"
  const badLogin = await graph(
    "mutation Login($key: String!) { login(accessKey: $key) { role } }",
    { key: wrongSecret },
  )
  expect(await badLogin.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })
  expect(store.deny).toHaveBeenCalledWith(
    expect.objectContaining({ id: "unauthenticated" }),
    null,
    expect.any(String),
  )
  expect(JSON.stringify(store.deny.mock.calls)).not.toContain(wrongSecret)

  store.deny.mockClear()
  const cookie = await signIn()
  const negativeRevision = await graph(
    reviseQuery,
    { id, rev: -1, cents: 101, account: "CA-DEMO-001-0042" },
    cookie,
  )
  expect(await negativeRevision.json()).toMatchObject({
    errors: [{ extensions: { code: "BAD_USER_INPUT", field: "expectedRevision" } }],
  })
  expect(store.deny).not.toHaveBeenCalled()

  store.startExtraction.mockRejectedValueOnce(
    new PayProofError("AGENT_UNAVAILABLE", "Language model request failed (HTTP 503)"),
  )
  const agentUnavailable = await graph(
    "mutation Run($id: ID!, $rev: Int!) { runInvoiceAgent(invoiceId: $id, expectedRevision: $rev) { id } }",
    { id, rev: 0 },
    cookie,
  )
  expect(await agentUnavailable.json()).toMatchObject({
    errors: [{ extensions: { code: "AGENT_UNAVAILABLE" } }],
  })
  expect(store.deny).not.toHaveBeenCalled()

  store.principal.mockRejectedValueOnce(
    new PayProofError("FORBIDDEN", "This identity is disabled or unavailable"),
  )
  const disabledCall = await graph(invoiceQuery, { id }, cookie)
  expect(await disabledCall.json()).toMatchObject({
    errors: [{ extensions: { code: "FORBIDDEN" } }],
  })
  expect(store.deny).toHaveBeenCalledWith(
    expect.objectContaining({ id: "maple-ridge-operator" }),
    null,
    "This identity is disabled or unavailable",
  )

  store.deny.mockClear()
  store.submit.mockRejectedValueOnce(
    new PayProofError("FORBIDDEN", "This identity does not have permission for that action"),
  )
  const forbiddenSubmit = await graph(submitQuery, { email, key: submission }, cookie)
  expect(await forbiddenSubmit.json()).toMatchObject({
    errors: [{ extensions: { code: "FORBIDDEN" } }],
  })
  expect(store.deny).toHaveBeenCalledWith(
    expect.objectContaining({ id: "maple-ridge-operator" }),
    null,
    "This identity does not have permission for that action",
  )
})

it("records one denial per anonymous request, however many fields it aliases", async () => {
  const fields = Array.from({ length: 50 }, (_, index) => `a${index}: vendors { id }`).join(" ")
  const response = await graph(`query { ${fields} }`, {})
  expect(await response.json()).toMatchObject({
    errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
  })
  expect(store.deny).toHaveBeenCalledOnce()
  await graph(`query { ${fields} }`, {})
  expect(store.deny).toHaveBeenCalledTimes(2)
})

it("resolves schema.graphql and project root independently of process.cwd()", () => {
  const graphqlModuleUrl = new URL("../src/graphql.ts", import.meta.url).href
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const mod = await import(${JSON.stringify(graphqlModuleUrl)}); console.log(JSON.stringify({ root: mod.resolveProjectRoot(), hasInvoice: mod.typeDefs.includes("type Invoice") }))`,
    ],
    { cwd: "/tmp", encoding: "utf8" },
  )
  const parsed = z
    .object({ root: z.string(), hasInvoice: z.boolean() })
    .parse(JSON.parse(output.trim()))
  expect(parsed.root).toBe(fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, ""))
  expect(parsed.hasInvoice).toBe(true)
  expect(resolveProjectRoot()).toBe(parsed.root)
  expect(typeDefs).toContain("type Invoice")
})

it("resolves actorRole fallback for legacy AuditEvent records missing actorRole", async () => {
  const legacyEvents: Invoice["events"] = [
    {
      id: "evt-1",
      at: "2026-11-14T15:00:00Z",
      actor: "maple-ridge-operator",
      kind: "submitted",
      reason: "Legacy submitted event",
      revision: 0,
    },
    {
      id: "evt-2",
      at: "2026-11-14T15:01:00Z",
      actor: "maple-ridge-agent",
      kind: "proposed",
      reason: "Legacy agent event",
      revision: 1,
    },
    {
      id: "evt-3",
      at: "2026-11-14T15:02:00Z",
      actor: "maple-ridge-approver",
      kind: "approved",
      reason: "Legacy approver event",
      revision: 2,
    },
    {
      id: "evt-4",
      at: "2026-11-14T15:03:00Z",
      actor: "custom-actor",
      actorRole: "approver",
      kind: "approved",
      reason: "Explicit actorRole preserved",
      revision: 3,
    },
  ]
  store.get.mockResolvedValueOnce({ ...received(), events: legacyEvents })

  const cookie = await signIn(config.OPERATOR_ACCESS_KEY)
  const response = await graph(
    "query Invoice($id: ID!) { invoice(id: $id) { id auditChain { status sealedEvents } events { id actor actorRole } } }",
    { id },
    cookie,
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    data: {
      invoice: {
        id,
        auditChain: { status: "unsealed", sealedEvents: 0 },
        events: [
          { id: "evt-1", actor: "maple-ridge-operator", actorRole: "operator" },
          { id: "evt-2", actor: "maple-ridge-agent", actorRole: "agent" },
          { id: "evt-3", actor: "maple-ridge-approver", actorRole: "approver" },
          { id: "evt-4", actor: "custom-actor", actorRole: "approver" },
        ],
      },
    },
  })
})

it("pauses sign-in after repeated failures, even for a valid key, and recovers after the window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    const login = "mutation Login($key: String!) { login(accessKey: $key) { id } }"
    for (let attempt = 0; attempt < MAX_LOGIN_FAILURES; attempt++) {
      const failed = await graph(login, { key: "wrong-access-key-value" })
      expect(await failed.json()).toMatchObject({
        errors: [{ extensions: { code: "UNAUTHENTICATED" } }],
      })
    }
    const paused = await graph(login, { key: config.SECOND_APPROVER_ACCESS_KEY })
    expect(await paused.json()).toMatchObject({
      errors: [{ extensions: { code: "RATE_LIMITED" } }],
    })
    expect(store.deny).toHaveBeenCalledTimes(MAX_LOGIN_FAILURES)
    vi.setSystemTime(Date.now() + LOGIN_WINDOW_MS)
    const recovered = await graph(login, { key: config.SECOND_APPROVER_ACCESS_KEY })
    expect(await recovered.json()).toEqual({ data: { login: { id: "maple-ridge-approver-2" } } })
  } finally {
    vi.useRealTimers()
  }
})
