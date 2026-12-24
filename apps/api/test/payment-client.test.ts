import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test"
import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import type { Db, MongoClient } from "mongodb"
import * as z from "zod"
import { closeFailedDispatch, dispatchPayment } from "../src/payment-client.ts"
import { createStore } from "../src/store.ts"
import type { Config } from "../src/config.ts"
import {
  digest,
  paymentHash,
  type Actor,
  type Invoice,
  type Payment,
  type Vendor,
} from "../../../packages/core/src/model.ts"

const server = setupServer()
let unhandled = 0
beforeAll(() =>
  server.listen({
    onUnhandledFrame: ({ defaults }) => {
      unhandled++
      defaults.error()
    },
  }),
)
afterEach(() => {
  server.resetHandlers()
  expect(unhandled).toBe(0)
  unhandled = 0
})
afterAll(() => server.close())

const config: Config = {
  MONGODB_URI: "mongodb://example.test",
  MONGODB_DB: "test",
  LLM_BASE_URL: "https://llm.example.test/v1",
  LLM_API_KEY: "test-only-provider-key",
  LLM_MODEL: "test-tool-model",
  MOCK_PAYMENT_API_URL: "https://payment.example.test/api/graphql",
  PAYMENT_API_KEY: "test-only-payment-key-not-a-real-secret",
  SESSION_SIGNING_KEY: "test-only-signing-key-not-a-real-secret",
  OPERATOR_ACCESS_KEY: "test-only-operator",
  APPROVER_ACCESS_KEY: "test-only-approver",
  SECOND_APPROVER_ACCESS_KEY: "synthetic-second-approver-key",
  APP_ORIGIN: "https://app.example.test",
  API_PORT: 4100,
}

const operator: Actor = { id: "demo-operator", tenant: "demo", role: "operator" }
const approver: Actor = { id: "demo-approver", tenant: "demo", role: "approver" }
const agent: Actor = { id: "demo-agent", tenant: "demo", role: "agent" }

const vendor: Vendor = {
  _id: "cedar-supply",
  tenant: "demo",
  name: "Cedar Supply Co.",
  account: "CA-DEMO-001-0042",
  contactRef: "cedar-finance",
  contactName: "Alex Chen",
  contactPhone: "+1-416-555-0142",
  revision: 1,
  fence: 0,
}

function dispatchingInvoice(status: Invoice["status"] = "dispatching"): Invoice {
  const base: Invoice = {
    _id: "42095f81-d1f6-4002-bc00-9f23584b7eeb",
    tenant: "demo",
    submissionKey: "submit-key-1",
    sourceEmail: "Synthetic supplier invoice email for CS-1108",
    sourceHash: digest("Synthetic supplier invoice email for CS-1108"),
    createdAt: "2026-11-14T15:00:00.000Z",
    updatedAt: "2026-11-14T15:00:00.000Z",
    revision: 1,
    status,
    proposal: {
      vendorId: vendor._id,
      invoiceNumber: "CS-1108",
      amountCents: 245000,
      currency: "CAD",
      beneficiaryAccount: vendor.account,
      reason: "Routine supplier invoice",
    },
    vendor,
    policyRevision: 1,
    verification: null,
    approval: null,
    operationId: "67519c79-5ea3-4018-a948-da9ffdd8a437",
    payment: null,
    events: [],
    error: null,
  }
  const hash = paymentHash(base)
  base.approval = { actorId: approver.id, at: base.createdAt, payloadHash: hash }
  if (status === "paid") {
    base.payment = matchingReceipt(base)
  }
  return base
}

function matchingReceipt(invoice: Invoice) {
  return {
    id: `${invoice.tenant}:${invoice.operationId}`,
    _id: `${invoice.tenant}:${invoice.operationId}`,
    tenant: invoice.tenant,
    operationId: invoice.operationId!,
    invoiceId: invoice._id,
    payloadHash: paymentHash(invoice),
    amountCents: invoice.proposal!.amountCents,
    currency: "CAD" as const,
    beneficiaryAccount: invoice.proposal!.beneficiaryAccount,
    receipt: "SIM-confirmed-1",
    recordedAt: "2026-11-14T15:05:00.000Z",
  }
}

function storeFixture(initial: Invoice) {
  let current = structuredClone(initial)
  const invoices = {
    findOne: vi.fn(async () => structuredClone(current)),
    findOneAndUpdate: vi.fn(
      async (
        _filter: unknown,
        update: {
          $set?: Partial<Invoice>
          $push?: { events?: Invoice["events"][number] }
        },
      ) => {
        current = {
          ...current,
          ...update.$set,
          events: update.$push?.events ? [...current.events, update.$push.events] : current.events,
        }
        return structuredClone(current)
      },
    ),
  }
  const principals = {
    findOne: vi.fn(async ({ _id }: { _id: string }) => ({
      id: _id,
      _id,
      tenant: "demo",
      role: _id.endsWith("-operator")
        ? ("operator" as const)
        : _id.endsWith("-approver")
          ? ("approver" as const)
          : ("agent" as const),
      enabled: true,
      policyRevision: 1,
      fence: 0,
    })),
    updateOne: vi.fn(async () => ({ matchedCount: 1 })),
  }
  const vendors = {
    findOne: vi.fn(async () => vendor),
    updateOne: vi.fn(async () => ({ matchedCount: 1 })),
  }
  const collections = { invoices, principals, vendors, security_events: { insertOne: vi.fn() } }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock only the MongoDB methods exercised in dispatch tests.
  const db = {
    collection: (name: keyof typeof collections) => collections[name],
  } as unknown as Db
  const session = { withTransaction: (fn: () => Promise<unknown>) => fn() }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stand-in transaction wrapper for unit tests.
  const client = {
    withSession: (fn: (value: typeof session) => unknown) => fn(session),
  } as unknown as MongoClient
  return {
    store: createStore(client, db),
    invoices,
    readCurrent: (): Invoice => structuredClone(current),
    toStoredPayment: (receipt: ReturnType<typeof matchingReceipt>): Payment => receipt,
  }
}

describe("HTTP payment dispatch and idempotent ledger reconciliation", () => {
  it("sends the payment API key, records a new ledger operation, and confirms the matching receipt", async () => {
    const invoice = dispatchingInvoice()
    const receipt = matchingReceipt(invoice)
    const calls: string[] = []
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, async ({ request }) => {
        expect(request.headers.get("x-payproof-payment-key")).toBe(config.PAYMENT_API_KEY)
        const body = z
          .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json())
        if (body.query.includes("query Receipt")) {
          calls.push("lookup")
          return HttpResponse.json({ data: { payment: null } })
        }
        calls.push("record")
        return HttpResponse.json({ data: { recordPayment: receipt } })
      }),
    )
    const { store } = storeFixture(invoice)
    const paid = await dispatchPayment(store, config, operator, invoice._id, invoice.revision)
    expect(calls).toEqual(["lookup", "record"])
    expect(paid.status).toBe("paid")
    expect(paid.payment?.receipt).toBe("SIM-confirmed-1")
  })

  it("reconciles an uncertain recordPayment HTTP 503 against the same operationId without creating a second payment", async () => {
    const invoice = dispatchingInvoice()
    const receipt = matchingReceipt(invoice)
    let lookupCount = 0
    const seenOperationIds: string[] = []
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json())
        if (body.query.includes("query Receipt")) {
          lookupCount++
          seenOperationIds.push(String(body.variables.operationId))
          return HttpResponse.json({ data: { payment: lookupCount === 1 ? null : receipt } })
        }
        const input = z.object({ operationId: z.string() }).parse(body.variables.input)
        seenOperationIds.push(input.operationId)
        return new HttpResponse(null, { status: 503 })
      }),
    )
    const { store } = storeFixture(invoice)
    const paid = await dispatchPayment(store, config, operator, invoice._id, invoice.revision)
    expect(lookupCount).toBe(2)
    expect(new Set(seenOperationIds)).toEqual(new Set([invoice.operationId!]))
    expect(paid.status).toBe("paid")
    expect(paid.payment?.receipt).toBe(receipt.receipt)
  })

  it("rejects a tampered ledger receipt and never marks the invoice paid", async () => {
    const invoice = dispatchingInvoice()
    const tampered = {
      ...matchingReceipt(invoice),
      amountCents: invoice.proposal!.amountCents + 100,
    }
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, () =>
        HttpResponse.json({ data: { payment: tampered } }),
      ),
    )
    const { store, readCurrent } = storeFixture(invoice)
    await expect(
      dispatchPayment(store, config, operator, invoice._id, invoice.revision),
    ).rejects.toMatchObject({
      code: "PAYMENT_UNCERTAIN",
      message: "Payment receipt does not match the approved instruction",
    })
    expect(readCurrent().status).toBe("dispatching")
    expect(readCurrent().payment).toBeNull()
    expect(readCurrent().events.map((entry) => entry.kind)).toContain("DISPATCH_MISMATCH")
    expect(readCurrent().events.map((entry) => entry.kind)).not.toContain("DISPATCH_UNCERTAIN")
  })

  it("preserves PAYMENT_UNCERTAIN and recordPayment cause even when store.audit fails", async () => {
    const invoice = dispatchingInvoice()
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json())
        if (body.query.includes("query Receipt")) {
          return HttpResponse.json({ data: { payment: null } })
        }
        return new HttpResponse(null, { status: 502 })
      }),
    )
    const { store } = storeFixture(invoice)
    const failingStore = {
      ...store,
      audit: vi.fn(async () => {
        throw new Error("secondary audit write failed")
      }),
    }
    let caught: unknown
    try {
      await dispatchPayment(failingStore, config, operator, invoice._id, invoice.revision)
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: "PAYMENT_UNCERTAIN" })
    if (!(caught instanceof Error) || !(caught.cause instanceof Error))
      throw new Error("Expected preserved Error cause chain")
    const nested = caught.cause.cause instanceof Error ? caught.cause.cause : caught.cause
    expect(nested.message).toContain("HTTP 502")
  })

  it("returns an already paid invoice idempotently without contacting the ledger", async () => {
    const invoice = dispatchingInvoice("paid")
    const { store } = storeFixture(invoice)
    const result = await dispatchPayment(store, config, operator, invoice._id, invoice.revision)
    expect(result.status).toBe("paid")
    expect(result.payment?.receipt).toBe("SIM-confirmed-1")
  })

  it("treats GraphQL errors from the ledger as uncertain and records an audit trail entry", async () => {
    const invoice = dispatchingInvoice()
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json())
        if (body.query.includes("query Receipt")) {
          return HttpResponse.json({ data: { payment: null } })
        }
        return HttpResponse.json({ errors: [{ message: "Ledger write rejected" }] })
      }),
    )
    const { store, readCurrent } = storeFixture(invoice)
    await expect(
      dispatchPayment(store, config, operator, invoice._id, invoice.revision),
    ).rejects.toMatchObject({
      code: "PAYMENT_UNCERTAIN",
    })
    expect(readCurrent().events.some((entry) => entry.kind === "DISPATCH_UNCERTAIN")).toBe(true)
  })

  it("forbids non-operator identities before claiming dispatch or calling the ledger", async () => {
    const invoice = dispatchingInvoice()
    const { store, invoices } = storeFixture(invoice)
    await expect(
      dispatchPayment(store, config, approver, invoice._id, invoice.revision),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    expect(invoices.findOne).not.toHaveBeenCalled()
    expect(agent.role).toBe("agent")
  })

  it("closes an unpaid dispatch only after the ledger voids its operation", async () => {
    const invoice = dispatchingInvoice()
    let healthy = false
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
          .parse(await request.json())
        expect(body.query).toContain("voidOperation")
        expect(body.variables.input).toEqual({
          tenant: invoice.tenant,
          operationId: invoice.operationId,
          invoiceId: invoice._id,
        })
        return healthy
          ? HttpResponse.json({ data: { voidOperation: { voided: true, payment: null } } })
          : new HttpResponse(null, { status: 503 })
      }),
    )
    const { store, readCurrent } = storeFixture(invoice)
    await expect(
      closeFailedDispatch(store, config, operator, invoice._id, invoice.revision),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      closeFailedDispatch(store, config, approver, invoice._id, invoice.revision),
    ).rejects.toMatchObject({ code: "PAYMENT_UNCERTAIN" })
    expect(readCurrent().status).toBe("dispatching")
    healthy = true
    const closed = await closeFailedDispatch(store, config, approver, invoice._id, invoice.revision)
    expect(closed).toMatchObject({
      status: "dispatch_failed",
      proposal: null,
      cancelledProposal: invoice.proposal,
      payment: null,
    })
  })

  it("confirms the payment instead of closing when the ledger already recorded it", async () => {
    const invoice = dispatchingInvoice()
    server.use(
      http.post(config.MOCK_PAYMENT_API_URL, () =>
        HttpResponse.json({
          data: { voidOperation: { voided: false, payment: matchingReceipt(invoice) } },
        }),
      ),
    )
    const { store } = storeFixture(invoice)
    const result = await closeFailedDispatch(store, config, approver, invoice._id, invoice.revision)
    expect(result.status).toBe("paid")
  })
})
