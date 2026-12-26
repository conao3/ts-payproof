import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as z from "zod"
import type { Actor } from "../../../packages/core/src/model.ts"
import {
  accountChanged,
  accountSchema,
  amountCentsSchema,
  extractionRetryAt,
  paymentHash,
  recordedProposal,
  tenantOrganizationName,
} from "../../../packages/core/src/model.ts"
import { verifyAuditChain } from "../../../packages/core/src/audit.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import type { Resolvers } from "./generated/resolvers.ts"
import { authenticate, equalSecret, signSession, type Session } from "./auth.ts"
import type { Config } from "./config.ts"
import { demoPrincipals, demoTenant } from "./database.ts"
import { createLoginLimiter } from "./login-limiter.ts"
import type { InvoiceCursor, Store } from "./store.ts"
import { runAgent } from "./agent.ts"
import { closeFailedDispatch, dispatchPayment } from "./payment-client.ts"

export type GraphQLContext = {
  actor: Session | null
  client: string
  session: (value: string | null) => void
}
export function resolveProjectRoot(metaUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(metaUrl))
  for (let depth = 0; depth < 6; depth++) {
    if (existsSync(resolve(dir, "schema.graphql"))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dir
}

export const typeDefs = readFileSync(resolve(resolveProjectRoot(), "schema.graphql"), "utf8")
const idSchema = z.uuid()
const revisionSchema = z.number().int().nonnegative()
const DENIAL_CODES = new Set<PayProofError["code"]>([
  "FORBIDDEN",
  "UNAUTHENTICATED",
  "CONFLICT",
  "NOT_FOUND",
])
const unauthenticatedActor: Actor = {
  id: "unauthenticated",
  tenant: demoTenant,
  role: "operator",
}

function input<T>(schema: z.ZodType<T>, value: unknown, field: string, hint: string): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new PayProofError("BAD_USER_INPUT", hint, field)
  return result.data
}
const invoiceId = (value: string, field: string) =>
  input(idSchema, value, field, "Select an invoice with a valid ID")
const revision = (value: number) =>
  input(revisionSchema, value, "expectedRevision", "Use the current invoice revision")
const cursorSchema = z.tuple([z.iso.datetime(), z.uuid()])
const encodeCursor = ({ createdAt, id }: InvoiceCursor) =>
  Buffer.from(JSON.stringify([createdAt, id])).toString("base64url")
function decodeCursor(value: string): InvoiceCursor {
  let decoded: unknown = null
  try {
    decoded = JSON.parse(Buffer.from(value, "base64url").toString())
  } catch {
    // The schema below rejects the undecodable cursor with a field diagnostic.
  }
  const [createdAt, id] = input(cursorSchema, decoded, "after", "Use a cursor from an earlier page")
  return { createdAt, id }
}
const viewer = (actor: Actor) => ({
  id: actor.id,
  role: actor.role,
  organization: tenantOrganizationName(actor.tenant),
})
export function createResolvers(store: Store, config: Config): Resolvers {
  const limiter = createLoginLimiter()
  /** Requests whose anonymous denial is recorded, so that aliased fields cannot multiply writes. */
  const deniedRequests = new WeakSet<GraphQLContext>()
  async function identity(context: GraphQLContext): Promise<Actor> {
    if (!context.actor) {
      if (!deniedRequests.has(context)) {
        deniedRequests.add(context)
        await store.deny(unauthenticatedActor, null, "Sign in to continue")
      }
      throw new PayProofError("UNAUTHENTICATED", "Sign in to continue")
    }
    try {
      return await authenticate(store, context.actor)
    } catch (error) {
      if (error instanceof PayProofError && DENIAL_CODES.has(error.code))
        await store.deny(context.actor, null, error.message)
      throw error
    }
  }
  async function action<T>(
    context: GraphQLContext,
    id: string,
    operation: (actor: Actor) => Promise<T>,
  ): Promise<T> {
    const actor = await identity(context)
    const targetId = invoiceId(id, "invoiceId")
    try {
      return await operation(actor)
    } catch (error) {
      if (error instanceof PayProofError && DENIAL_CODES.has(error.code))
        await store.deny(actor, targetId, error.message)
      throw error
    }
  }

  return {
    Invoice: {
      id: (i) => i._id,
      proposal: (i) => recordedProposal(i),
      extractionRetryAt: (i) => extractionRetryAt(i),
      resyncRequired: (i, _, context) =>
        context.actor ? store.resyncRequired(context.actor, i) : false,
      auditChain: (i) => verifyAuditChain(i),
      paymentHash: (i) => (i.proposal && i.vendor ? paymentHash(i) : null),
      accountChanged: (i) => accountChanged(i),
    },
    AuditEvent: {
      actorRole: (entry) =>
        entry.actorRole ??
        (entry.actor.endsWith("-agent")
          ? "agent"
          : entry.actor.endsWith("-approver")
            ? "approver"
            : "operator"),
    },
    Vendor: { id: (v) => v._id },
    Payment: { id: (p) => p._id },
    Query: {
      viewer: async (_, __, context) => (context.actor ? viewer(await identity(context)) : null),
      invoices: async (_, args, context) => {
        const actor = await identity(context)
        const first = input(
          z.number().int().min(1).max(100),
          args.first,
          "first",
          "Request 1 to 100 invoices per page",
        )
        const { next, ...page } = await store.list(
          actor,
          first,
          args.after ? decodeCursor(args.after) : null,
        )
        return { ...page, nextCursor: next && encodeCursor(next) }
      },
      invoice: async (_, args, context) => {
        const actor = await identity(context)
        const targetId = invoiceId(args.id, "id")
        try {
          return await store.get(actor, targetId)
        } catch (error) {
          if (error instanceof PayProofError && DENIAL_CODES.has(error.code))
            await store.deny(actor, targetId, error.message)
          throw error
        }
      },
      vendors: async (_, __, context) => store.vendorList(await identity(context)),
    },
    Mutation: {
      login: async (_, args, context) => {
        if (limiter.blocked(context.client))
          throw new PayProofError("RATE_LIMITED", "Too many failed sign-ins. Try again later")
        const identities = [
          [config.OPERATOR_ACCESS_KEY, demoPrincipals.operator],
          [config.APPROVER_ACCESS_KEY, demoPrincipals.approver],
          [config.SECOND_APPROVER_ACCESS_KEY, demoPrincipals.secondApprover],
        ] as const
        const match =
          args.accessKey.length <= 300
            ? identities.find(([key]) => equalSecret(args.accessKey, key))
            : undefined
        if (!match) {
          const limited = limiter.fail(context.client)
          await store.deny(
            unauthenticatedActor,
            null,
            limited
              ? "Invalid access key login attempt. Further attempts from this client are paused"
              : "Invalid access key login attempt",
          )
          throw new PayProofError("UNAUTHENTICATED", "That access key is not valid")
        }
        const { id, role } = match[1]
        const actor: Actor = { id, tenant: demoTenant, role }
        let epoch: number
        try {
          epoch = (await store.principal(actor)).sessionEpoch ?? 0
        } catch (error) {
          if (error instanceof PayProofError && DENIAL_CODES.has(error.code))
            await store.deny(actor, null, error.message)
          throw error
        }
        context.session(signSession({ ...actor, epoch }, config.SESSION_SIGNING_KEY))
        return viewer(actor)
      },
      logout: async (_, __, context) => {
        context.session(null)
        if (context.actor) await store.revokeSessions(context.actor, context.actor.epoch)
        return true
      },
      submitInvoiceEmail: async (_, args, context) => {
        const actor = await identity(context)
        const emailText = input(
          z
            .string()
            .max(30_000)
            .refine((email) => email.trim().length >= 20),
          args.email,
          "email",
          "Provide an invoice email with at least 20 characters of content and at most 30,000 characters overall",
        )
        const submissionKey = input(
          z
            .string()
            .min(10)
            .max(100)
            .refine((key) => key.trim().length > 0),
          args.idempotencyKey,
          "idempotencyKey",
          "Use a non-blank submission key of 10 to 100 characters",
        )
        try {
          return await store.submit(actor, emailText, submissionKey)
        } catch (error) {
          if (error instanceof PayProofError && DENIAL_CODES.has(error.code))
            await store.deny(actor, null, error.message)
          throw error
        }
      },
      runInvoiceAgent: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          runAgent(store, config, actor, args.invoiceId, revision(args.expectedRevision)),
        ),
      recordIndependentVerification: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          store.verify(
            actor,
            args.invoiceId,
            revision(args.expectedRevision),
            input(
              z
                .string()
                .min(1)
                .max(100)
                .refine((ref) => ref.trim().length > 0),
              args.contactRef,
              "contactRef",
              "Choose the contact saved on the supplier record",
            ),
            input(
              z.string().trim().min(15).max(2000),
              args.evidence,
              "evidence",
              "Enter 15 to 2,000 characters describing the independent verification",
            ),
          ),
        ),
      approvePayment: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          store.approve(
            actor,
            args.invoiceId,
            revision(args.expectedRevision),
            input(
              z.string().regex(/^[a-f0-9]{64}$/),
              args.payloadHash,
              "payloadHash",
              "Review the latest payment details before approving",
            ),
          ),
        ),
      dispatchPayment: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          dispatchPayment(store, config, actor, args.invoiceId, revision(args.expectedRevision)),
        ),
      closeFailedDispatch: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          closeFailedDispatch(
            store,
            config,
            actor,
            args.invoiceId,
            revision(args.expectedRevision),
          ),
        ),
      cancelPayment: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          store.cancel(actor, args.invoiceId, revision(args.expectedRevision)),
        ),
      revisePayment: (_, args, context) =>
        action(context, args.invoiceId, (actor) =>
          store.revise(
            actor,
            args.invoiceId,
            revision(args.expectedRevision),
            input(
              amountCentsSchema,
              args.amountCents,
              "amountCents",
              "Enter a positive amount in Canadian cents, up to 100,000,000",
            ),
            input(
              accountSchema,
              args.beneficiaryAccount,
              "beneficiaryAccount",
              "Enter a valid destination account of 6 to 100 characters",
            ),
          ),
        ),
    },
  }
}
