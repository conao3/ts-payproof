import { expect, it, vi } from "vite-plus/test"
import { MongoServerError, type Db } from "mongodb"
import { createPaymentService, type PaymentInput } from "../src/service.ts"

const input: PaymentInput = {
  tenant: "synthetic",
  operationId: "67519c79-5ea3-4018-a948-da9ffdd8a437",
  invoiceId: "42095f81-d1f6-4002-bc00-9f23584b7eeb",
  payloadHash: "a".repeat(64),
  amountCents: 101,
  currency: "CAD",
  beneficiaryAccount: "CA-DEMO-001-0001",
}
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
