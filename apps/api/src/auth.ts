import { createHmac } from "node:crypto"
import * as z from "zod"
import type { Actor } from "../../../packages/core/src/model.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { equalSecret } from "../../../packages/core/src/secret.ts"
import type { Store } from "./store.ts"

export { equalSecret }

export type Session = Actor & { epoch: number }

const sessionSchema = z.object({
  id: z.string(),
  tenant: z.string(),
  role: z.enum(["operator", "approver"]),
  epoch: z.number().int().nonnegative(),
  exp: z.number(),
})
export function signSession(session: Session, secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ ...session, exp: Date.now() + 8 * 60 * 60 * 1000 }),
  ).toString("base64url")
  return payload + "." + createHmac("sha256", secret).update(payload).digest("base64url")
}
export function readSession(token: string | undefined, secret: string): Session | null {
  if (!token) return null
  const [payload, signature, extra] = token.split(".")
  if (!payload || !signature || extra) return null
  if (!equalSecret(signature, createHmac("sha256", secret).update(payload).digest("base64url")))
    return null
  try {
    const value = sessionSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString()))
    const { exp, ...session } = value
    return exp > Date.now() ? session : null
  } catch {
    return null
  }
}

/** Resolve a signed session to its live identity. Signing out advances the epoch and ends it. */
export async function authenticate(
  store: Pick<Store, "principal">,
  session: Session,
): Promise<Actor> {
  const p = await store.principal(session)
  if ((p.sessionEpoch ?? 0) !== session.epoch)
    throw new PayProofError("UNAUTHENTICATED", "Your session has ended. Sign in again")
  return { id: p.id, tenant: p.tenant, role: p.role }
}
