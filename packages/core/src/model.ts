import { createHash } from "node:crypto"
import * as z from "zod"
import { PayProofError } from "./errors.ts"
import { MAX_PAYMENT_CENTS } from "./money.ts"
import { nextStatus, noFacts, type InvoiceStatus, type WorkflowFacts } from "./workflow.ts"

export type { InvoiceStatus }

const canonicalIdentifier = (minimum: number) =>
  z
    .string()
    .transform((value) => value.normalize("NFKC").trim().toUpperCase())
    .pipe(
      z
        .string()
        .min(minimum)
        .max(100)
        .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
    )

export const amountCentsSchema = z.number().int().positive().max(MAX_PAYMENT_CENTS)
export const accountSchema = canonicalIdentifier(6)

export function normalizeAccount(account: string): string {
  const parsed = accountSchema.safeParse(account)
  return parsed.success ? parsed.data : account.normalize("NFKC").trim().toUpperCase()
}

const TENANT_ORGANIZATIONS: Record<string, string> = {
  "maple-ridge": "Maple Ridge Construction",
}

export function tenantOrganizationName(tenant: string): string {
  const known = TENANT_ORGANIZATIONS[tenant]
  if (known) return known
  const words = tenant
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
  return words.length > 0 ? words.join(" ") : "Organization"
}

export const proposalSchema = z.strictObject({
  vendorId: z.string().min(1).max(100),
  invoiceNumber: canonicalIdentifier(1),
  amountCents: amountCentsSchema,
  currency: z.literal("CAD"),
  beneficiaryAccount: accountSchema,
  reason: z.string().trim().min(1).max(2000),
})
export type Proposal = z.infer<typeof proposalSchema>
export type Role = "operator" | "approver" | "agent"
export type Actor = { id: string; tenant: string; role: Role }
export type Vendor = {
  _id: string
  tenant: string
  name: string
  account: string
  contactRef: string
  contactName: string
  contactPhone: string
  revision: number
  fence: number
}
export type Principal = Actor & {
  _id: string
  enabled: boolean
  policyRevision: number
  fence: number
  sessionEpoch?: number
}
export type AuditEvent = {
  id: string
  at: string
  actor: string
  actorRole?: Role
  kind: string
  reason: string
  revision: number
  prevHash?: string
  hash?: string
}
export type Verification = {
  actorId: string
  at: string
  contactRef: string
  evidence: string
  payloadHash: string
}
export type Approval = { actorId: string; at: string; payloadHash: string }
export type Payment = {
  _id: string
  tenant: string
  operationId: string
  invoiceId: string
  payloadHash: string
  amountCents: number
  currency: "CAD"
  beneficiaryAccount: string
  receipt: string
  recordedAt: string
}
export type Invoice = {
  _id: string
  tenant: string
  submissionKey: string
  sourceEmail: string
  sourceHash: string
  createdAt: string
  updatedAt: string
  revision: number
  status: InvoiceStatus
  /** Start time of the current extraction run. It is also the lease token that fences older runs. */
  extractingSince?: string | null
  proposal: Proposal | null
  /** Details of a closed, unpaid invoice. Moving them here releases the supplier invoice number. */
  cancelledProposal?: Proposal | null
  vendor: Vendor | null
  policyRevision: number
  verification: Verification | null
  approval: Approval | null
  operationId: string | null
  payment: Payment | null
  events: AuditEvent[]
  error: string | null
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export function digest(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

export function paymentHash(invoice: Invoice): string {
  if (!invoice.proposal || !invoice.vendor) throw new Error("Invoice has no payment proposal")
  return digest([
    invoice.tenant,
    invoice._id,
    invoice.revision,
    invoice.sourceHash,
    invoice.proposal.vendorId,
    invoice.vendor.revision,
    invoice.proposal.invoiceNumber,
    invoice.proposal.amountCents,
    invoice.proposal.currency,
    normalizeAccount(invoice.proposal.beneficiaryAccount),
    invoice.policyRevision,
  ])
}

/** The payment details to show, including those of a closed, unpaid invoice. */
export function recordedProposal(invoice: Invoice): Proposal | null {
  return invoice.proposal ?? invoice.cancelledProposal ?? null
}

export function accountChanged(invoice: Invoice): boolean {
  const proposal = recordedProposal(invoice)
  return Boolean(
    proposal &&
    invoice.vendor &&
    normalizeAccount(proposal.beneficiaryAccount) !== normalizeAccount(invoice.vendor.account),
  )
}

/** Longer than the agent's complete turn budget, so only an abandoned run can expire. */
export const EXTRACTION_LEASE_MS = 10 * 60 * 1000

export function extractionRetryAt(invoice: Invoice): string | null {
  if (invoice.status !== "extracting") return null
  const since = Date.parse(invoice.extractingSince ?? invoice.updatedAt)
  return new Date(since + EXTRACTION_LEASE_MS).toISOString()
}

/** Whether the supplier and policy that an invoice was checked against are still the live ones. */
export function authorityCurrent(
  invoice: Invoice,
  vendor: Vendor | null,
  policyRevision: number,
): boolean {
  return Boolean(
    vendor &&
    invoice.vendor &&
    vendor.revision === invoice.vendor.revision &&
    normalizeAccount(vendor.account) === normalizeAccount(invoice.vendor.account) &&
    policyRevision === invoice.policyRevision,
  )
}

/** Facts that the invoice itself establishes. `approverId` is the person whose approval counts. */
export function paymentFacts(invoice: Invoice, approverId: string | undefined): WorkflowFacts {
  const hash = invoice.proposal && invoice.vendor ? paymentHash(invoice) : null
  return {
    ...noFacts,
    accountChanged: accountChanged(invoice),
    verificationCovers: hash !== null && invoice.verification?.payloadHash === hash,
    approvalCovers: hash !== null && invoice.approval?.payloadHash === hash,
    independentApprover: Boolean(
      approverId && invoice.verification && invoice.verification.actorId !== approverId,
    ),
  }
}

export function requireTransition(...args: Parameters<typeof nextStatus>): InvoiceStatus {
  const next = nextStatus(...args)
  if (!next) throw new PayProofError("CONFLICT", "This invoice state does not allow that action")
  return next
}

export function assertRole(actor: Actor, roles: Role[]): void {
  if (!roles.includes(actor.role))
    throw new PayProofError("FORBIDDEN", "This identity does not have permission for that action")
}

export function assertCanApprove(invoice: Invoice, actor: Actor, expectedHash: string): string {
  assertRole(actor, ["approver"])
  if (actor.tenant !== invoice.tenant) throw new PayProofError("NOT_FOUND", "Invoice not found")
  if (invoice.status === "awaiting_verification")
    throw new PayProofError(
      "CONFLICT",
      "Independent verification with the saved contact is required",
    )
  if (invoice.status !== "awaiting_approval")
    throw new PayProofError("CONFLICT", "Invoice is not awaiting approval")
  const hash = paymentHash(invoice)
  if (expectedHash !== hash)
    throw new PayProofError("CONFLICT", "Payment details changed. Review them again")
  if (
    accountChanged(invoice) &&
    (!invoice.verification || invoice.verification.payloadHash !== hash)
  )
    throw new PayProofError(
      "CONFLICT",
      "Independent verification with the saved contact is required",
    )
  assertIndependentApprover(invoice, actor.id)
  return hash
}

function assertIndependentApprover(invoice: Invoice, approverId: string): void {
  if (accountChanged(invoice) && invoice.verification?.actorId === approverId)
    throw new PayProofError(
      "FORBIDDEN",
      "A changed account needs two people. Ask an approver other than the verifier to approve it",
    )
}

export function assertDispatchable(invoice: Invoice, actor: Actor): string {
  assertRole(actor, ["agent"])
  if (actor.tenant !== invoice.tenant) throw new PayProofError("NOT_FOUND", "Invoice not found")
  if (invoice.status !== "approved") throw new PayProofError("CONFLICT", "Payment is not approved")
  const hash = paymentHash(invoice)
  if (invoice.approval?.payloadHash !== hash)
    throw new PayProofError("CONFLICT", "Approval does not cover these payment details")
  if (accountChanged(invoice) && invoice.verification?.payloadHash !== hash)
    throw new PayProofError("CONFLICT", "Verification does not cover these payment details")
  assertIndependentApprover(invoice, invoice.approval.actorId)
  return hash
}
