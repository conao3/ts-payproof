import { readFileSync } from "node:fs"
import * as z from "zod"
import type { Actor } from "../../../packages/core/src/model.ts"
import {
  accountChanged,
  accountSchema,
  amountCentsSchema,
  paymentHash,
} from "../../../packages/core/src/model.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import type { Resolvers } from "./generated/resolvers.ts"
import { equalSecret, signSession } from "./auth.ts"
import type { Config } from "./config.ts"
import type { Store } from "./store.ts"
import { demoTenant } from "./store.ts"
import { runAgent } from "./agent.ts"
import { dispatchPayment } from "./payment-client.ts"

export type GraphQLContext = { actor: Actor | null; session: (value: string | null) => void }
export const typeDefs = readFileSync("schema.graphql", "utf8")
const idSchema = z.uuid()
const revisionSchema = z.number().int().nonnegative()
function input<T>(schema: z.ZodType<T>, value: unknown, field: string, hint: string): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new PayProofError("BAD_USER_INPUT", hint, field)
  return result.data
}
const invoiceId = (value: string, field: string) =>
  input(idSchema, value, field, "Select an invoice with a valid ID")
const revision = (value: number) =>
  input(revisionSchema, value, "expectedRevision", "Use the current invoice revision")
const viewer = (actor: Actor) => ({
  id: actor.id,
  role: actor.role,
  organization: "Maple Ridge Construction",
})
export type GraphQLStore = Omit<Store, "db" | "accountChanged">
export function createResolvers(store: GraphQLStore, config: Config): Resolvers {
  async function identity(context: GraphQLContext): Promise<Actor> {
    if (!context.actor) throw new PayProofError("UNAUTHENTICATED", "Sign in to continue")
    const p = await store.principal(context.actor)
    return { id: p.id, tenant: p.tenant, role: p.role }
  }
  async function action<T>(
    context: GraphQLContext,
    id: string,
    operation: (actor: Actor) => Promise<T>,
  ): Promise<T> {
    const actor = await identity(context)
    invoiceId(id, "invoiceId")
    try {
      return await operation(actor)
    } catch (error) {
      if (error instanceof PayProofError) await store.deny(actor, id, error.message)
      throw error
    }
  }

  return {
    Invoice: {
      id: (i) => i._id,
      paymentHash: (i) => (i.proposal && i.vendor ? paymentHash(i) : null),
      accountChanged: (i) => accountChanged(i),
    },
    Vendor: { id: (v) => v._id },
    Payment: { id: (p) => p._id },
    Query: {
      viewer: async (_, __, context) => (context.actor ? viewer(await identity(context)) : null),
      invoices: async (_, __, context) => store.list(await identity(context)),
      invoice: async (_, args, context) => {
        const actor = await identity(context)
        return store.get(actor, invoiceId(args.id, "id"))
      },
      vendors: async (_, __, context) => store.vendorList(await identity(context)),
    },
    Mutation: {
      login: async (_, args, context) => {
        const keyResult = z.string().min(16).max(300).safeParse(args.accessKey)
        if (!keyResult.success)
          throw new PayProofError("UNAUTHENTICATED", "That access key is not valid")
        const key = keyResult.data
        const role = equalSecret(key, config.OPERATOR_ACCESS_KEY)
          ? "operator"
          : equalSecret(key, config.APPROVER_ACCESS_KEY)
            ? "approver"
            : null
        if (!role) throw new PayProofError("UNAUTHENTICATED", "That access key is not valid")
        const actor: Actor = { id: `${demoTenant}-${role}`, tenant: demoTenant, role }
        await store.principal(actor)
        context.session(signSession(actor, config.SESSION_SIGNING_KEY))
        return viewer(actor)
      },
      logout: (_, __, context) => {
        context.session(null)
        return true
      },
      submitInvoiceEmail: async (_, args, context) => {
        const actor = await identity(context)
        return store.submit(
          actor,
          input(
            z
              .string()
              .max(30_000)
              .refine((email) => email.trim().length >= 20),
            args.email,
            "email",
            "Provide an invoice email with at least 20 characters of content and at most 30,000 characters overall",
          ),
          input(
            z
              .string()
              .min(10)
              .max(100)
              .refine((key) => key.trim().length > 0),
            args.idempotencyKey,
            "idempotencyKey",
            "Use a non-blank submission key of 10 to 100 characters",
          ),
        )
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
