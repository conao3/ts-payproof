import { CheckCircle2, Pause, ShieldCheck, X } from "lucide-react"
import type { InvoiceViewFragment } from "./graphql/generated/graphql"
import { stateName } from "./format.ts"

export function StatusBanner({ invoice }: { invoice: InvoiceViewFragment }) {
  const held = invoice.status === "awaiting_verification"
  const paid = invoice.status === "paid"
  const closed = invoice.status === "dispatch_failed"
  return (
    <div className={`status-banner ${held ? "held" : paid ? "complete" : "neutral"}`}>
      {held ? (
        <Pause size={21} />
      ) : paid ? (
        <CheckCircle2 size={21} />
      ) : invoice.status === "cancelled" || closed ? (
        <X size={21} />
      ) : (
        <ShieldCheck size={21} />
      )}
      <div>
        <strong>{held ? "On hold. The bank details changed." : stateName(invoice.status)}</strong>
        <p>
          {held
            ? "The agent stopped this payment. Verify the new destination with your saved supplier contact."
            : paid
              ? "The simulated ledger confirms this exact approved payment."
              : invoice.status === "approved"
                ? "The payment agent may now execute this specific instruction."
                : invoice.status === "awaiting_approval"
                  ? "Your payment approver must review the amount and destination."
                  : invoice.status === "cancelled"
                    ? "No payment can be dispatched from this invoice. Its number can be submitted again."
                    : closed
                      ? "The ledger voided this operation, so it can never pay. The invoice number can be submitted again."
                      : invoice.status === "dispatching"
                        ? "Check the existing operation before retrying. The operation ID stays the same."
                        : "Every proposed action is checked before it can proceed."}
        </p>
      </div>
      <span className="banner-label">
        {paid ? "CONFIRMED" : held ? "POLICY HOLD" : closed ? "CLOSED" : "REVIEW"}
      </span>
    </div>
  )
}
