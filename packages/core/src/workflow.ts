import type { Role } from "./model.ts"

export const invoiceStatuses = [
  "received",
  "extracting",
  "awaiting_verification",
  "awaiting_approval",
  "approved",
  "dispatching",
  "paid",
  "cancelled",
  "extraction_failed",
  "dispatch_failed",
] as const
export type InvoiceStatus = (typeof invoiceStatuses)[number]

export const workflowActions = [
  "start_extraction",
  "propose",
  "fail_extraction",
  "verify",
  "approve",
  "revise",
  "cancel",
  "claim_dispatch",
  "confirm_payment",
  "close_dispatch",
] as const
export type WorkflowAction = (typeof workflowActions)[number]

export const workflowFactNames = [
  "accountChanged",
  "leaseExpired",
  "ownsLease",
  "verificationCovers",
  "approvalCovers",
  "independentApprover",
  "authorityCurrent",
  "ledgerConfirms",
  "ledgerVoided",
] as const
export type WorkflowFacts = Record<(typeof workflowFactNames)[number], boolean>

export const noFacts: WorkflowFacts = {
  accountChanged: false,
  leaseExpired: false,
  ownsLease: false,
  verificationCovers: false,
  approvalCovers: false,
  independentApprover: false,
  authorityCurrent: false,
  ledgerConfirms: false,
  ledgerVoided: false,
}

const OPEN_PAYMENT: readonly InvoiceStatus[] = [
  "awaiting_verification",
  "awaiting_approval",
  "approved",
]
const CANCELLABLE: readonly InvoiceStatus[] = [
  "received",
  "extracting",
  "extraction_failed",
  ...OPEN_PAYMENT,
]

/**
 * Decide the status that follows an action, or null when the action is refused.
 * proofs/Payproof/Workflow.lean specifies the same function and proves its safety properties.
 */
export function nextStatus(
  status: InvoiceStatus,
  action: WorkflowAction,
  role: Role,
  facts: WorkflowFacts,
): InvoiceStatus | null {
  const destinationCleared =
    !facts.accountChanged || (facts.verificationCovers && facts.independentApprover)
  const review = facts.accountChanged ? "awaiting_verification" : "awaiting_approval"
  switch (action) {
    case "start_extraction":
      return role === "operator" &&
        (status === "received" ||
          status === "extraction_failed" ||
          (status === "extracting" && facts.leaseExpired))
        ? "extracting"
        : null
    case "propose":
      return role === "agent" && status === "extracting" && facts.ownsLease ? review : null
    case "fail_extraction":
      return role === "agent" && status === "extracting" && facts.ownsLease
        ? "extraction_failed"
        : null
    case "verify":
      return role === "approver" && status === "awaiting_verification" && facts.authorityCurrent
        ? "awaiting_approval"
        : null
    case "approve":
      return role === "approver" &&
        status === "awaiting_approval" &&
        facts.authorityCurrent &&
        destinationCleared
        ? "approved"
        : null
    case "revise":
      return role === "operator" && OPEN_PAYMENT.includes(status) ? review : null
    case "cancel":
      return role !== "agent" && CANCELLABLE.includes(status) ? "cancelled" : null
    case "claim_dispatch":
      return role === "agent" &&
        status === "approved" &&
        facts.approvalCovers &&
        facts.authorityCurrent &&
        destinationCleared
        ? "dispatching"
        : null
    case "confirm_payment":
      return role === "agent" && status === "dispatching" && facts.ledgerConfirms ? "paid" : null
    case "close_dispatch":
      return role === "approver" && status === "dispatching" && facts.ledgerVoided
        ? "dispatch_failed"
        : null
    default:
      action satisfies never
      return null
  }
}
