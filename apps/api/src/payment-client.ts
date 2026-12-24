import * as z from "zod"
import type { Actor, Invoice, Payment } from "../../../packages/core/src/model.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { amountCentsSchema, assertRole, paymentHash } from "../../../packages/core/src/model.ts"
import type { Store } from "./store.ts"
import type { Config } from "./config.ts"

const paymentSchema = z.object({
  id: z.string(),
  tenant: z.string(),
  operationId: z.string(),
  invoiceId: z.string(),
  payloadHash: z.string(),
  amountCents: amountCentsSchema,
  currency: z.literal("CAD"),
  beneficiaryAccount: z.string(),
  receipt: z.string(),
  recordedAt: z.string(),
})
const fields =
  "id tenant operationId invoiceId payloadHash amountCents currency beneficiaryAccount receipt recordedAt"
async function request(config: Config, query: string, variables: unknown): Promise<unknown> {
  const response = await fetch(config.MOCK_PAYMENT_API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-payproof-payment-key": config.PAYMENT_API_KEY,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok)
    throw new Error(`Simulated payment service unavailable (HTTP ${response.status})`)
  const result = z
    .object({
      data: z.unknown().optional(),
      errors: z.array(z.object({ message: z.string() })).optional(),
    })
    .parse(await response.json())
  if (result.errors?.length) throw new Error("Simulated payment service rejected the instruction")
  return result.data
}
export async function lookupPayment(
  config: Config,
  tenant: string,
  operationId: string,
): Promise<Payment | null> {
  const raw = await request(
    config,
    `query Receipt($tenant: String!, $operationId: ID!) { payment(tenant: $tenant, operationId: $operationId) { ${fields} } }`,
    { tenant, operationId },
  )
  const result = z.object({ payment: paymentSchema.nullable() }).parse(raw)
  return result.payment ? { ...result.payment, _id: result.payment.id } : null
}
export async function recordPayment(config: Config, invoice: Invoice): Promise<Payment> {
  const raw = await request(
    config,
    `mutation Record($input: PaymentInput!) { recordPayment(input: $input) { ${fields} } }`,
    {
      input: {
        tenant: invoice.tenant,
        operationId: invoice.operationId,
        invoiceId: invoice._id,
        payloadHash: paymentHash(invoice),
        amountCents: invoice.proposal!.amountCents,
        currency: invoice.proposal!.currency,
        beneficiaryAccount: invoice.proposal!.beneficiaryAccount,
      },
    },
  )
  const result = z.object({ recordPayment: paymentSchema }).parse(raw)
  return { ...result.recordPayment, _id: result.recordPayment.id }
}
/** Ask the ledger to void an operation that has no payment. Returns the payment if one exists. */
async function voidOperation(config: Config, invoice: Invoice): Promise<Payment | null> {
  const raw = await request(
    config,
    `mutation Void($input: VoidInput!) { voidOperation(input: $input) { voided payment { ${fields} } } }`,
    {
      input: {
        tenant: invoice.tenant,
        operationId: invoice.operationId,
        invoiceId: invoice._id,
      },
    },
  )
  const { voidOperation: result } = z
    .object({
      voidOperation: z.union([
        z.object({ voided: z.literal(true), payment: z.null() }),
        z.object({ voided: z.literal(false), payment: paymentSchema }),
      ]),
    })
    .parse(raw)
  return result.payment && { ...result.payment, _id: result.payment.id }
}

/** Resolve a stuck dispatch: confirm the ledger's payment if it has one, otherwise close it unpaid. */
export async function closeFailedDispatch(
  store: Pick<Store, "get" | "agentFor" | "finishDispatch" | "closeDispatch">,
  config: Config,
  approver: Actor,
  invoiceId: string,
  revision: number,
): Promise<Invoice> {
  assertRole(approver, ["approver"])
  const invoice = await store.get(approver, invoiceId)
  if (invoice.revision !== revision || invoice.status !== "dispatching" || !invoice.operationId)
    throw new PayProofError("CONFLICT", "Invoice has no unresolved dispatch at this revision")
  let payment: Payment | null
  try {
    payment = await voidOperation(config, invoice)
  } catch (error) {
    throw new PayProofError(
      "PAYMENT_UNCERTAIN",
      "The ledger could not confirm that no payment exists. The invoice stays open",
      undefined,
      { cause: error },
    )
  }
  return payment
    ? store.finishDispatch(store.agentFor(approver), invoice, payment)
    : store.closeDispatch(approver, invoice)
}

export async function dispatchPayment(
  store: Pick<Store, "principal" | "agentFor" | "claimDispatch" | "finishDispatch" | "audit">,
  config: Config,
  operator: Actor,
  invoiceId: string,
  revision: number,
): Promise<Invoice> {
  assertRole(operator, ["operator"])
  await store.principal(operator)
  const agent = store.agentFor(operator)
  const invoice = await store.claimDispatch(agent, invoiceId, revision)
  if (invoice.status === "paid") return invoice
  if (!invoice.operationId)
    throw new PayProofError("PAYMENT_UNCERTAIN", "No authorized payment operation exists")
  let recordFailure: unknown
  try {
    let payment = await lookupPayment(config, invoice.tenant, invoice.operationId)
    if (!payment) {
      try {
        payment = await recordPayment(config, invoice)
      } catch (error) {
        recordFailure = error
        payment = await lookupPayment(config, invoice.tenant, invoice.operationId)
      }
    }
    if (!payment)
      throw new Error(
        "No ledger receipt returned",
        recordFailure !== undefined ? { cause: recordFailure } : undefined,
      )
    return await store.finishDispatch(agent, invoice, payment)
  } catch (error) {
    const isReceiptMismatch =
      error instanceof PayProofError &&
      error.message.includes("does not match the approved instruction")
    try {
      await store.audit(
        agent,
        invoiceId,
        isReceiptMismatch ? "DISPATCH_MISMATCH" : "DISPATCH_UNCERTAIN",
        isReceiptMismatch
          ? "Simulated ledger receipt did not match the approved payment instruction"
          : "Awaiting independent confirmation from simulated ledger. The same operation ID will be reused",
      )
    } catch {
      // Preserve the primary dispatch failure even if secondary audit logging fails.
    }
    if (error instanceof PayProofError) {
      if (error.cause !== undefined || recordFailure === undefined) throw error
      throw new PayProofError(error.code, error.message, error.field, { cause: recordFailure })
    }
    throw new PayProofError(
      "PAYMENT_UNCERTAIN",
      "Payment result is uncertain. Retry to verify the same operation; a new payment will not be created",
      undefined,
      { cause: error },
    )
  }
}
