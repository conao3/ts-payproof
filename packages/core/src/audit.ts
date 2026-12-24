import { digest, type AuditEvent, type Invoice } from "./model.ts"

type AuditTrail = Pick<Invoice, "_id" | "tenant" | "events">
export type AuditChain = {
  status: "valid" | "broken" | "unsealed"
  sealedEvents: number
  brokenEventId: string | null
}

const content = (entry: AuditEvent) => [
  entry.id,
  entry.at,
  entry.actor,
  entry.actorRole ?? null,
  entry.kind,
  entry.reason,
  entry.revision,
]

/** The first link binds the invoice identity and any events recorded without a hash. */
function genesis(trail: AuditTrail, unsealed: readonly AuditEvent[]): string {
  return digest(["payproof-audit-v1", trail.tenant, trail._id, unsealed.map(content)])
}

function eventHash(trail: AuditTrail, index: number, prevHash: string, entry: AuditEvent): string {
  return digest([trail.tenant, trail._id, index, prevHash, content(entry)])
}

export function sealEvent(trail: AuditTrail, entry: AuditEvent): AuditEvent {
  const sealed = trail.events.some((existing) => existing.hash !== undefined)
  const prevHash = sealed ? (trail.events.at(-1)?.hash ?? "") : genesis(trail, trail.events)
  return { ...entry, prevHash, hash: eventHash(trail, trail.events.length, prevHash, entry) }
}

export function verifyAuditChain(trail: AuditTrail): AuditChain {
  const start = trail.events.findIndex((entry) => entry.hash !== undefined)
  if (start === -1) return { status: "unsealed", sealedEvents: 0, brokenEventId: null }
  let expected = genesis(trail, trail.events.slice(0, start))
  for (const [offset, entry] of trail.events.slice(start).entries()) {
    if (
      entry.prevHash !== expected ||
      entry.hash !== eventHash(trail, start + offset, expected, entry)
    )
      return { status: "broken", sealedEvents: offset, brokenEventId: entry.id }
    expected = entry.hash
  }
  return { status: "valid", sealedEvents: trail.events.length - start, brokenEventId: null }
}
