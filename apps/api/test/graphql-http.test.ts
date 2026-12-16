import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test"
import { Hono } from "hono"
import type { Config } from "../src/config.ts"
import type { GraphQLStore } from "../src/graphql.ts"
import { createGraphQLRoutes } from "../src/graphql-http.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { digest, type Actor, type Invoice } from "../../../packages/core/src/model.ts"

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
  APP_ORIGIN: "https://app.example.test",
}
const id = "53a72c45-9b01-4e92-8847-cd4ad344a824"
const email = "Synthetic invoice from supplier.example for 1.01 CAD"
const submission = "synthetic-submission"
const submitQuery =
  "mutation Submit($email: String!, $key: String!) { submitInvoiceEmail(email: $email, idempotencyKey: $key) { id status sourceEmail } }"
const reviseQuery =
  "mutation Revise($id: ID!, $rev: Int!, $cents: Int!, $account: String!) { revisePayment(invoiceId: $id, expectedRevision: $rev, amountCents: $cents, beneficiaryAccount: $account) { id revision } }"
const invoiceQuery = "query Invoice($id: ID!) { invoice(id: $id) { id } }"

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
function fakeStore() {
  return {
    principal: vi.fn(async (actor: Actor) => ({
      ...actor,
      _id: actor.id,
      enabled: true,
      policyRevision: 1,
      fence: 0,
    })),
    get: vi.fn<GraphQLStore["get"]>(async () => received()),
    deny: vi.fn<GraphQLStore["deny"]>(),
    submit: vi.fn<GraphQLStore["submit"]>(async (_actor, sourceEmail) => received(sourceEmail)),
    list: vi.fn(),
    vendorList: vi.fn(),
    startExtraction: vi.fn(),
    lookupVendor: vi.fn(),
    audit: vi.fn(),
    propose: vi.fn(),
    extractionFailed: vi.fn(),
    verify: vi.fn(),
    approve: vi.fn(),
    revise: vi.fn<GraphQLStore["revise"]>(async () => ({ ...received(), revision: 1 })),
    cancel: vi.fn(),
    claimDispatch: vi.fn(),
    finishDispatch: vi.fn(),
    agentFor: vi.fn(),
  } satisfies GraphQLStore
}
let routes: ReturnType<typeof createGraphQLRoutes>
let app: Hono
let store: ReturnType<typeof fakeStore>
beforeEach(() => {
  store = fakeStore()
  routes = createGraphQLRoutes(store, config)
  app = new Hono().route("/", routes.app)
})
afterEach(async () => {
  await routes.server.stop()
})
function graph(query: string, variables: unknown, cookie?: string) {
  return app.request("/api/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: config.APP_ORIGIN,
      ...(cookie && { cookie }),
    },
    body: JSON.stringify({ query, variables }),
  })
}
async function signIn() {
  const response = await graph(
    "mutation Login($key: String!) { login(accessKey: $key) { role } }",
    { key: config.OPERATOR_ACCESS_KEY },
  )
  expect(await response.json()).toEqual({ data: { login: { role: "operator" } } })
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
