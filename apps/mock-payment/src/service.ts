import { randomUUID } from "node:crypto"
import { MongoServerError, type Db } from "mongodb"
import * as z from "zod"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { accountSchema, amountCentsSchema, type Payment } from "../../../packages/core/src/model.ts"

export const paymentInputSchema = z.object({
  tenant: z.string().min(1).max(100),
  operationId: z.uuid(),
  invoiceId: z.uuid(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  amountCents: amountCentsSchema,
  currency: z.literal("CAD"),
  beneficiaryAccount: accountSchema,
})
const voidInputSchema = paymentInputSchema.pick({
  tenant: true,
  operationId: true,
  invoiceId: true,
})
/** Occupies an operation's unique ID so that no payment can be recorded under it. */
type VoidedOperation = z.infer<typeof voidInputSchema> & { _id: string; voidedAt: string }
type LedgerEntry = Payment | VoidedOperation
const isVoided = (entry: LedgerEntry): entry is VoidedOperation => "voidedAt" in entry
export type PaymentInput = z.infer<typeof paymentInputSchema>
export function samePayment(existing: Payment, input: PaymentInput): boolean {
  return (
    existing.tenant === input.tenant &&
    existing.operationId === input.operationId &&
    existing.invoiceId === input.invoiceId &&
    existing.payloadHash === input.payloadHash &&
    existing.amountCents === input.amountCents &&
    existing.currency === input.currency &&
    existing.beneficiaryAccount === input.beneficiaryAccount
  )
}

export async function initializePaymentDatabase(db: Db): Promise<void> {
  if (!(await db.listCollections({ name: "mock_payments" }).hasNext()))
    await db.createCollection("mock_payments")
  await db.command({
    collMod: "mock_payments",
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenant", "operationId", "invoiceId"],
        oneOf: [
          {
            required: [
              "payloadHash",
              "amountCents",
              "currency",
              "beneficiaryAccount",
              "receipt",
              "recordedAt",
            ],
          },
          { required: ["voidedAt"] },
        ],
        properties: {
          tenant: { bsonType: "string" },
          operationId: { bsonType: "string" },
          invoiceId: { bsonType: "string" },
          payloadHash: { bsonType: "string" },
          amountCents: { bsonType: "number", minimum: 1 },
          currency: { enum: ["CAD"] },
          beneficiaryAccount: { bsonType: "string" },
          receipt: { bsonType: "string" },
          recordedAt: { bsonType: "string" },
          voidedAt: { bsonType: "string" },
        },
      },
    },
    validationLevel: "strict",
    validationAction: "error",
  })
  await db.collection("mock_payments").createIndex({ invoiceId: 1 })
}

const entryId = (tenant: string, operationId: string) => `${tenant}:${operationId}`

export function createPaymentService(db: Db) {
  const entries = db.collection<LedgerEntry>("mock_payments")
  /** Insert an entry, or return the one that already holds the operation ID. */
  async function claim(entry: LedgerEntry): Promise<LedgerEntry> {
    const lookup = () => entries.findOne({ _id: entry._id, tenant: entry.tenant })
    const previous = await lookup()
    if (previous) return previous
    try {
      await entries.insertOne(entry)
      return entry
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        const concurrent = await lookup()
        if (concurrent) return concurrent
      }
      throw error
    }
  }
  async function find(tenant: string, operationId: string): Promise<Payment | null> {
    const entry = await entries.findOne({ _id: entryId(tenant, operationId), tenant })
    return entry && !isVoided(entry) ? entry : null
  }
  async function record(raw: unknown): Promise<Payment> {
    const parsed = paymentInputSchema.safeParse(raw)
    if (!parsed.success) throw new PayProofError("BAD_USER_INPUT", "Invalid payment instruction")
    const input = parsed.data
    const held = await claim({
      ...input,
      _id: entryId(input.tenant, input.operationId),
      receipt: "SIM-" + randomUUID(),
      recordedAt: new Date().toISOString(),
    })
    if (isVoided(held))
      throw new PayProofError("CONFLICT", "Operation ID is voided and cannot record a payment")
    if (!samePayment(held, input))
      throw new PayProofError(
        "CONFLICT",
        "Operation ID is already bound to different payment details",
      )
    return held
  }
  /** Permanently block an operation that has no payment, or return the payment it recorded. */
  async function voidOperation(
    raw: unknown,
  ): Promise<{ voided: true; payment: null } | { voided: false; payment: Payment }> {
    const parsed = voidInputSchema.safeParse(raw)
    if (!parsed.success) throw new PayProofError("BAD_USER_INPUT", "Invalid void instruction")
    const input = parsed.data
    const held = await claim({
      ...input,
      _id: entryId(input.tenant, input.operationId),
      voidedAt: new Date().toISOString(),
    })
    if (held.invoiceId !== input.invoiceId)
      throw new PayProofError("CONFLICT", "Operation ID belongs to a different invoice")
    return isVoided(held) ? { voided: true, payment: null } : { voided: false, payment: held }
  }
  return { find, record, voidOperation }
}
