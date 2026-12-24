export const money = (cents: number) =>
  new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100)
export const time = (at: string) =>
  new Intl.DateTimeFormat("en-CA", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(at))

const stateNames: Record<string, string> = {
  received: "Ready to process",
  extracting: "Agent working",
  awaiting_verification: "Verification needed",
  awaiting_approval: "Ready for approval",
  approved: "Approved",
  dispatching: "Confirming payment",
  paid: "Payment confirmed",
  cancelled: "Cancelled",
  extraction_failed: "Needs attention",
  dispatch_failed: "Closed without payment",
}
export const stateName = (status: string) => stateNames[status] ?? status
