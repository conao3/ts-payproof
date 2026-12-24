import { describe, expect, it, vi } from "vite-plus/test"
import { MongoServerError, type Db } from "mongodb"
import { createPaymentApp } from "../src/index.ts"
import {
  createPaymentService,
  initializePaymentDatabase,
  paymentInputSchema,
  type PaymentInput,
} from "../src/service.ts"

const input: PaymentInput = {
  tenant: "synthetic",
  operationId: "67519c79-5ea3-4018-a948-da9ffdd8a437",
  invoiceId: "42095f81-d1f6-4002-bc00-9f23584b7eeb",
  payloadHash: "a".repeat(64),
  amountCents: 101,
  currency: "CAD",
  beneficiaryAccount: "CA-DEMO-001-0001",
}

const paymentKey = "payment-secret-key-at-least-32-random-chars-01"

describe("simulated payment ledger service and HTTP boundary", () => {
  it.each([true, false])(
    "binds a concurrent ledger operation to the exact instruction (same: %s)",
    async (same) => {
      const receipt = {
        ...input,
        _id: "synthetic:67519c79-5ea3-4018-a948-da9ffdd8a437",
        receipt: "SIM-1",
        recordedAt: "2026-11-14T15:00:00Z",
        amountCents: same ? input.amountCents : input.amountCents + 1,
      }
      const payments = {
        findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(receipt),
        insertOne: vi.fn().mockRejectedValueOnce(new MongoServerError({ code: 11000 })),
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock only the collection methods used by the ledger.
      const db = { collection: () => payments } as unknown as Db
      const result = createPaymentService(db).record(input)
      if (same) await expect(result).resolves.toBe(receipt)
      else
        await expect(result).rejects.toThrow(
          "Operation ID is already bound to different payment details",
        )
      expect(payments.insertOne).toHaveBeenCalledTimes(1)
    },
  )

  it("keeps a voided operation unpaid and never voids a recorded payment", async () => {
    const entries = new Map<string, unknown>()
    const collection = {
      findOne: async ({ _id }: { _id: string }) => entries.get(_id) ?? null,
      insertOne: async (entry: { _id: string }) => {
        if (entries.has(entry._id)) throw new MongoServerError({ code: 11000 })
        entries.set(entry._id, entry)
      },
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock only the collection methods used by the ledger.
    const service = createPaymentService({ collection: () => collection } as unknown as Db)
    const { tenant, operationId, invoiceId } = input
    const target = { tenant, operationId, invoiceId }
    expect(await service.voidOperation(target)).toEqual({ voided: true, payment: null })
    expect(await service.voidOperation(target)).toEqual({ voided: true, payment: null })
    expect(await service.find(tenant, operationId)).toBeNull()
    await expect(service.record(input)).rejects.toThrow("voided")

    const paidInput = { ...input, operationId: "8a4cf5b8-93a5-4a0e-9f6a-6f6a3b9b1c11" }
    const payment = await service.record(paidInput)
    const paidTarget = { ...target, operationId: paidInput.operationId }
    expect(await service.voidOperation(paidTarget)).toEqual({ voided: false, payment })
    await expect(service.voidOperation({ ...paidTarget, invoiceId: operationId })).rejects.toThrow(
      "different invoice",
    )
  })

  it("enforces canonical account validation and initializes collection schema and invoiceId index", async () => {
    expect(
      paymentInputSchema.parse({ ...input, beneficiaryAccount: " ca-demo-001-0001 " })
        .beneficiaryAccount,
    ).toBe("CA-DEMO-001-0001")
    expect(
      paymentInputSchema.safeParse({ ...input, beneficiaryAccount: "CA-DEMO\u200B-0001" }).success,
    ).toBe(false)
    expect(
      paymentInputSchema.safeParse({ ...input, beneficiaryAccount: "CA-DEMO\n-0001" }).success,
    ).toBe(false)
    expect(paymentInputSchema.safeParse({ ...input, beneficiaryAccount: "SHORT" }).success).toBe(
      false,
    )

    const createCollection = vi.fn(async () => {})
    const command = vi.fn(async () => ({ ok: 1 }))
    const createIndex = vi.fn(async () => "invoiceId_1")
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock DDL methods for database initialization check.
    const db = {
      listCollections: () => ({ hasNext: async () => false }),
      createCollection,
      command,
      collection: () => ({ createIndex }),
    } as unknown as Db
    await initializePaymentDatabase(db)
    expect(createCollection).toHaveBeenCalledWith("mock_payments")
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ collMod: "mock_payments" }))
    expect(createIndex).toHaveBeenCalledWith({ invoiceId: 1 })
  })

  it("enforces POST-only, API key auth, 32 KiB body limit, safe /health 503, and hides DB internals", async () => {
    const payments = {
      findOne: vi.fn(async () => null),
      insertOne: vi.fn(async () => {
        throw new Error("mongodb+srv://ledger-user:secret@cluster0.example.mongodb.net failed")
      }),
    }
    const command = vi
      .fn<() => Promise<{ ok: number }>>()
      .mockResolvedValueOnce({ ok: 1 })
      .mockRejectedValueOnce(
        new Error("mongodb+srv://ledger-user:secret@cluster0.example.mongodb.net"),
      )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock ledger database methods for HTTP boundary checks.
    const db = {
      command,
      collection: () => payments,
    } as unknown as Db

    const ledger = createPaymentApp(db, { PAYMENT_API_KEY: paymentKey })
    try {
      const healthy = await ledger.app.request("/health")
      expect(healthy.status).toBe(200)
      expect(await healthy.json()).toEqual({ service: "simulated-payment", ready: true })

      const unhealthy = await ledger.app.request("/health")
      expect(unhealthy.status).toBe(503)
      const unhealthyText = await unhealthy.text()
      expect(JSON.parse(unhealthyText)).toEqual({ service: "simulated-payment", ready: false })
      expect(unhealthyText).not.toContain("cluster0.example.mongodb.net")

      const getMethod = await ledger.app.request("/api/graphql", {
        method: "GET",
        headers: { "x-payproof-payment-key": paymentKey },
      })
      expect(getMethod.status).toBe(405)

      const unauth = await ledger.app.request("/api/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: 'query { payment(tenant: "t", operationId: "o") { id } }' }),
      })
      expect(unauth.status).toBe(401)

      const oversized = await ledger.app.request("/api/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-payproof-payment-key": paymentKey,
        },
        body: " ".repeat(33 * 1024),
      })
      expect(oversized.status).toBe(413)

      const internalFailure = await ledger.app.request("/api/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-payproof-payment-key": paymentKey,
        },
        body: JSON.stringify({
          query:
            "mutation Record($input: PaymentInput!) { recordPayment(input: $input) { id receipt } }",
          variables: { input },
        }),
      })
      const failureText = await internalFailure.text()
      expect(JSON.parse(failureText)).toMatchObject({
        errors: [
          {
            message: "The payment request could not be completed",
            extensions: { code: "INTERNAL_SERVER_ERROR" },
          },
        ],
      })
      expect(failureText).not.toContain("cluster0.example.mongodb.net")
      expect(failureText).not.toContain("stacktrace")
    } finally {
      await ledger.server.stop()
    }
  })
})
