import { ShieldCheck, TriangleAlert } from "lucide-react"
import type { InvoiceViewFragment } from "./graphql/generated/graphql"
import { time } from "./format.ts"

const WARNING = /BLOCKED|DENIED|INVALIDATED|FAILED|UNCERTAIN|MISMATCH/
const roleNames = {
  agent: "payproof agent",
  approver: "Payment approver",
  operator: "Finance operator",
}

function ChainStatus({ events, auditChain }: Pick<InvoiceViewFragment, "events" | "auditChain">) {
  if (auditChain.status === "broken") {
    const position = events.findIndex((e) => e.id === auditChain.brokenEventId) + 1
    return (
      <p className="error" role="alert">
        <TriangleAlert size={16} />
        The hash chain breaks at action {position}. This trail was changed outside payproof.
      </p>
    )
  }
  const unsealed = events.length - auditChain.sealedEvents
  return (
    <p className="chain-status">
      <ShieldCheck size={16} />
      {auditChain.status === "unsealed"
        ? "These actions have no hash chain."
        : `Hash chain verified for ${auditChain.sealedEvents} actions.`}
      {auditChain.status === "valid" &&
        unsealed > 0 &&
        ` The first ${unsealed} have no hash of their own.`}
    </p>
  )
}

export function AuditTimeline({
  events,
  auditChain,
}: Pick<InvoiceViewFragment, "events" | "auditChain">) {
  return (
    <section className="audit-section">
      <div className="section-title">
        <h2>Decision trail</h2>
        <span>{events.length} recorded actions</span>
      </div>
      <ChainStatus events={events} auditChain={auditChain} />
      <ol className="timeline">
        {events.map((e) => (
          <li key={e.id}>
            <span className={`event-dot ${WARNING.test(e.kind) ? "warning" : ""}`} />
            <div className="event-header">
              <strong>{e.kind.toLowerCase().replaceAll("_", " ")}</strong>
              <time>{time(e.at)}</time>
            </div>
            <p>{e.reason}</p>
            <span className="event-actor">
              {roleNames[e.actorRole]} ({e.actor}) / revision {e.revision}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}
