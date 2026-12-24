import { randomUUID } from "node:crypto"
import {
  MongoServerError,
  WriteConcern,
  type ClientSession,
  type Db,
  type Filter,
  type MongoClient,
} from "mongodb"
import type {
  Actor,
  AuditEvent,
  Invoice,
  InvoiceStatus,
  Principal,
  Proposal,
  Vendor,
  Payment,
} from "../../../packages/core/src/model.ts"
import {
  accountSchema,
  amountCentsSchema,
  assertCanApprove,
  assertDispatchable,
  assertRole,
  authorityCurrent,
  accountChanged,
  digest,
  EXTRACTION_LEASE_MS,
  paymentFacts,
  paymentHash,
  proposalSchema,
  recordedProposal,
  requireTransition,
} from "../../../packages/core/src/model.ts"
import { sealEvent } from "../../../packages/core/src/audit.ts"
import { nextStatus, noFacts } from "../../../packages/core/src/workflow.ts"
import { PayProofError } from "../../../packages/core/src/errors.ts"

export const MAX_INVOICE_DENIALS = 10
const APPEND_ATTEMPTS = 8
const REVIEW_STATUSES: InvoiceStatus[] = ["awaiting_verification", "awaiting_approval"]
const AUTHORITY_CHANGED =
  "Supplier or policy changed since this proposal. Ask the operator to save an amendment, then review the current details"

export type InvoiceCursor = { createdAt: string; id: string }
type Change = { kind: string; reason: string; revision: number; set?: Partial<Invoice> }

export function event(actor: Actor, kind: string, reason: string, revision: number): AuditEvent {
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    actor: actor.id,
    actorRole: actor.role,
    kind,
    reason,
    revision,
  }
}

export function createStore(client: MongoClient, db: Db) {
  const invoices = db.collection<Invoice>("invoices")
  const vendors = db.collection<Vendor>("vendors")
  const principals = db.collection<Principal>("principals")
  async function principal(actor: Actor, session?: ClientSession): Promise<Principal> {
    const p = await principals.findOne(
      { _id: actor.id, tenant: actor.tenant, role: actor.role, enabled: true },
      { session },
    )
    if (!p) throw new PayProofError("FORBIDDEN", "This identity is disabled or unavailable")
    return p
  }
  /** End every session of this identity, unless its sessions already ended after this one began. */
  async function revokeSessions(actor: Actor, epoch: number): Promise<void> {
    await principals.updateOne(
      {
        _id: actor.id,
        tenant: actor.tenant,
        ...(epoch === 0
          ? { $or: [{ sessionEpoch: 0 }, { sessionEpoch: { $exists: false } }] }
          : { sessionEpoch: epoch }),
      },
      { $inc: { sessionEpoch: 1 } },
    )
  }
  async function get(actor: Actor, id: string, session?: ClientSession): Promise<Invoice> {
    await principal(actor, session)
    const invoice = await invoices.findOne({ _id: id, tenant: actor.tenant }, { session })
    if (!invoice) throw new PayProofError("NOT_FOUND", "Invoice not found")
    return invoice
  }
  /**
   * Apply a change and append its sealed audit event in one write. The write succeeds only while
   * the revision, status, and trail length still match, so two appends never share a predecessor.
   * An append that lost to another audit entry is sealed again. Returns null after a state change.
   */
  async function commit(
    actor: Actor,
    invoice: Invoice,
    change: Change,
    guard: Filter<Invoice> = {},
    session?: ClientSession,
  ): Promise<Invoice | null> {
    const state: Filter<Invoice> = {
      _id: invoice._id,
      tenant: actor.tenant,
      revision: invoice.revision,
      status: invoice.status,
      ...guard,
    }
    let current: Invoice | null = invoice
    for (let attempt = 0; attempt < APPEND_ATTEMPTS && current; attempt++) {
      const entry = sealEvent(current, event(actor, change.kind, change.reason, change.revision))
      const updated = await invoices.findOneAndUpdate(
        { ...state, events: { $size: current.events.length } },
        {
          $push: { events: entry },
          ...(change.set && { $set: { ...change.set, updatedAt: new Date().toISOString() } }),
        },
        { returnDocument: "after", session },
      )
      if (updated) return updated
      current = await invoices.findOne(state, { session })
    }
    return null
  }
  async function deny(actor: Actor, id: string | null, reason: string): Promise<void> {
    const current = id ? await invoices.findOne({ _id: id, tenant: actor.tenant }) : null
    const deniedCount = current
      ? current.events.filter((existing) => existing.kind === "ACTION_DENIED").length
      : 0
    if (current && deniedCount < MAX_INVOICE_DENIALS && current.events.length < 200) {
      const recorded = await commit(actor, current, {
        kind: "ACTION_DENIED",
        reason,
        revision: current.revision,
      })
      if (recorded) return
    }
    await db.collection("security_events").insertOne({
      ...event(actor, "ACTION_DENIED", reason, current?.revision ?? 0),
      at: new Date(),
      tenant: actor.tenant,
      targetId: id,
    })
  }
  async function submit(
    actor: Actor,
    sourceEmail: string,
    submissionKey: string,
  ): Promise<Invoice> {
    assertRole(actor, ["operator"])
    const p = await principal(actor)
    const sourceHash = digest(sourceEmail)
    const binding = { tenant: actor.tenant, submissionKey }
    function checkBinding(existing: Invoice): Invoice {
      if (existing.sourceHash !== sourceHash)
        throw new PayProofError(
          "SUBMISSION_CONFLICT",
          "Submission key is already bound to different email content",
        )
      return existing
    }
    const existing = await invoices.findOne(binding)
    if (existing) return checkBinding(existing)
    const now = new Date().toISOString()
    const invoice: Invoice = {
      _id: randomUUID(),
      tenant: actor.tenant,
      submissionKey,
      sourceEmail,
      sourceHash,
      createdAt: now,
      updatedAt: now,
      revision: 0,
      status: "received",
      extractingSince: null,
      proposal: null,
      cancelledProposal: null,
      vendor: null,
      policyRevision: p.policyRevision,
      verification: null,
      approval: null,
      operationId: null,
      payment: null,
      events: [],
      error: null,
    }
    invoice.events.push(
      sealEvent(
        invoice,
        event(actor, "EMAIL_RECEIVED", "Invoice email received for review", invoice.revision),
      ),
    )
    try {
      await invoices.insertOne(invoice)
      return invoice
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        const concurrent = await invoices.findOne(binding)
        if (concurrent) return checkBinding(concurrent)
      }
      throw error
    }
  }
  async function startExtraction(actor: Actor, id: string, revision: number): Promise<Invoice> {
    assertRole(actor, ["operator"])
    const current = await get(actor, id)
    const now = new Date()
    const leaseExpired =
      now.getTime() - Date.parse(current.extractingSince ?? current.updatedAt) >=
      EXTRACTION_LEASE_MS
    const next =
      current.revision === revision
        ? nextStatus(current.status, "start_extraction", actor.role, { ...noFacts, leaseExpired })
        : null
    const resumed = current.status === "extracting"
    const updated =
      next &&
      (await commit(
        actor,
        current,
        {
          kind: resumed ? "AGENT_RESTARTED" : "AGENT_STARTED",
          reason: resumed
            ? "The earlier agent run stopped responding. Its lease expired and a new run took over"
            : "Delegated invoice lookup and payment proposal to payproof agent",
          revision,
          set: { status: next, extractingSince: now.toISOString(), error: null },
        },
        { extractingSince: current.extractingSince ?? null },
      ))
    if (!updated)
      throw new PayProofError(
        "CONFLICT",
        "Invoice changed or another agent is already processing it",
      )
    return updated
  }
  async function lookupVendor(actor: Actor, rawName: string): Promise<Vendor | null> {
    await principal(actor)
    const name = rawName.normalize("NFKC").trim()
    if (name.length < 2) return null
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const exact = await vendors.findOne({
      tenant: actor.tenant,
      $or: [{ _id: name }, { name: { $regex: `^${escaped}$`, $options: "i" } }],
    })
    if (exact) return exact
    const partial = await vendors
      .find({ tenant: actor.tenant, name: { $regex: escaped, $options: "i" } })
      .sort({ _id: 1 })
      .limit(2)
      .toArray()
    return partial.length === 1 ? (partial[0] ?? null) : null
  }
  async function audit(
    actor: Actor,
    id: string,
    kind: string,
    reason: string,
    expected: Partial<Pick<Invoice, "status" | "revision" | "extractingSince">> = {},
  ): Promise<void> {
    const current = await get(actor, id)
    const matches =
      (expected.status === undefined || current.status === expected.status) &&
      (expected.revision === undefined || current.revision === expected.revision) &&
      (expected.extractingSince === undefined ||
        current.extractingSince === expected.extractingSince)
    const recorded =
      matches &&
      (await commit(
        actor,
        current,
        { kind, reason, revision: current.revision },
        expected.extractingSince === undefined ? {} : { extractingSince: expected.extractingSince },
      ))
    if (!recorded)
      throw new PayProofError("CONFLICT", "Invoice state changed while recording audit event")
  }
  async function propose(
    actor: Actor,
    id: string,
    rawProposal: Proposal,
    lease: string,
  ): Promise<Invoice> {
    assertRole(actor, ["agent"])
    const proposal = proposalSchema.parse(rawProposal)
    const p = await principal(actor)
    const foundVendor = await vendors.findOne({ _id: proposal.vendorId, tenant: actor.tenant })
    if (!foundVendor)
      throw new PayProofError(
        "AGENT_OUTPUT_INVALID",
        "Supplier must match a saved vendor. Email cannot create a trusted supplier",
      )
    const vendor: Vendor = { ...foundVendor, account: accountSchema.parse(foundVendor.account) }
    const before = await get(actor, id)
    const revision = before.revision + 1
    const changed = proposal.beneficiaryAccount !== vendor.account
    const next = nextStatus(before.status, "propose", actor.role, {
      ...noFacts,
      accountChanged: changed,
      ownsLease: before.extractingSince === lease,
    })
    let updated: Invoice | null
    try {
      updated =
        next &&
        (await commit(
          actor,
          before,
          {
            kind: changed ? "BANK_CHANGE_BLOCKED" : "APPROVAL_REQUIRED",
            reason: changed
              ? "Destination differs from the saved supplier account. Independent verification is required; email contact details are not trusted"
              : "Saved supplier account matches. Human approval is still required",
            revision,
            set: {
              proposal,
              vendor,
              revision,
              policyRevision: p.policyRevision,
              status: next,
              extractingSince: null,
              verification: null,
              approval: null,
            },
          },
          { extractingSince: lease },
        ))
    } catch (error) {
      // This update changes only one indexed key: the supplier's canonical invoice number.
      if (error instanceof MongoServerError && error.code === 11000)
        throw new PayProofError(
          "DUPLICATE_INVOICE",
          "An open or paid invoice with this number already exists for this supplier",
          undefined,
          { cause: error },
        )
      throw error
    }
    if (!updated)
      throw new PayProofError("CONFLICT", "Invoice state changed while the agent was working")
    return updated
  }
  /** Record a failed run. A run that no longer owns the lease leaves the invoice unchanged. */
  async function extractionFailed(
    actor: Actor,
    id: string,
    lease: string,
    message: string,
  ): Promise<void> {
    const current = await invoices.findOne({ _id: id, tenant: actor.tenant })
    if (!current) return
    const next = nextStatus(current.status, "fail_extraction", actor.role, {
      ...noFacts,
      ownsLease: current.extractingSince === lease,
    })
    if (!next) return
    await commit(
      actor,
      current,
      {
        kind: "AGENT_FAILED",
        reason: message,
        revision: current.revision,
        set: { status: next, extractingSince: null, error: message },
      },
      { extractingSince: lease },
    )
  }
  async function isAuthorityCurrent(actor: Actor, invoice: Invoice): Promise<boolean> {
    if (!invoice.vendor) return false
    const p = await principal(actor)
    const vendor = await vendors.findOne({ _id: invoice.vendor._id, tenant: actor.tenant })
    return authorityCurrent(invoice, vendor, p.policyRevision)
  }
  async function requireAuthority(actor: Actor, invoice: Invoice): Promise<true> {
    if (await isAuthorityCurrent(actor, invoice)) return true
    throw new PayProofError("CONFLICT", AUTHORITY_CHANGED)
  }
  /** Whether the operator must save an amendment before this invoice can move forward. */
  async function resyncRequired(actor: Actor, invoice: Invoice): Promise<boolean> {
    return (
      ["awaiting_verification", "awaiting_approval", "approved"].includes(invoice.status) &&
      !(await isAuthorityCurrent(actor, invoice))
    )
  }
  async function verify(
    actor: Actor,
    id: string,
    revision: number,
    contactRef: string,
    evidence: string,
  ): Promise<Invoice> {
    assertRole(actor, ["approver"])
    const invoice = await get(actor, id)
    if (!invoice.vendor || contactRef !== invoice.vendor.contactRef)
      throw new PayProofError(
        "CONFLICT",
        "Use the saved supplier contact, not contact details from the email",
      )
    if (invoice.revision !== revision || invoice.status !== "awaiting_verification")
      throw new PayProofError("CONFLICT", "Invoice is not awaiting verification at this revision")
    const status = requireTransition(invoice.status, "verify", actor.role, {
      ...paymentFacts(invoice, undefined),
      authorityCurrent: await requireAuthority(actor, invoice),
    })
    const updated = await commit(actor, invoice, {
      kind: "INDEPENDENTLY_VERIFIED",
      reason: evidence,
      revision,
      set: {
        verification: {
          actorId: actor.id,
          at: new Date().toISOString(),
          contactRef,
          evidence,
          payloadHash: paymentHash(invoice),
        },
        status,
      },
    })
    if (!updated) throw new PayProofError("CONFLICT", "Invoice changed. Verify the current details")
    return updated
  }
  async function approve(
    actor: Actor,
    id: string,
    revision: number,
    payloadHash: string,
  ): Promise<Invoice> {
    const invoice = await get(actor, id)
    assertRole(actor, ["approver"])
    if (invoice.revision !== revision)
      throw new PayProofError("CONFLICT", "Invoice revision changed. Review the current details")
    const hash = assertCanApprove(invoice, actor, payloadHash)
    const status = requireTransition(invoice.status, "approve", actor.role, {
      ...paymentFacts(invoice, actor.id),
      authorityCurrent: await requireAuthority(actor, invoice),
    })
    const updated = await commit(actor, invoice, {
      kind: "PAYMENT_APPROVED",
      reason: `Approval bound to CAD ${(invoice.proposal!.amountCents / 100).toFixed(2)}, destination ${invoice.proposal!.beneficiaryAccount} and invoice revision ${revision}`,
      revision,
      set: {
        approval: { actorId: actor.id, at: new Date().toISOString(), payloadHash: hash },
        status,
      },
    })
    if (!updated) throw new PayProofError("CONFLICT", "Invoice changed or was already approved")
    return updated
  }
  async function revise(
    actor: Actor,
    id: string,
    revision: number,
    amountCents: number,
    beneficiaryAccount: string,
  ): Promise<Invoice> {
    assertRole(actor, ["operator"])
    const p = await principal(actor)
    const invoice = await get(actor, id)
    if (
      !invoice.proposal ||
      !invoice.vendor ||
      !nextStatus(invoice.status, "revise", actor.role, noFacts)
    )
      throw new PayProofError("CONFLICT", "This invoice cannot be revised")
    if (invoice.revision !== revision)
      throw new PayProofError("CONFLICT", "Invoice changed. Reload before editing")
    const foundVendor = await vendors.findOne({
      _id: invoice.proposal.vendorId,
      tenant: actor.tenant,
    })
    if (!foundVendor)
      throw new PayProofError("CONFLICT", "Saved supplier record is no longer available")
    const vendor: Vendor = { ...foundVendor, account: accountSchema.parse(foundVendor.account) }
    const proposal = {
      ...invoice.proposal,
      amountCents: amountCentsSchema.parse(amountCents),
      beneficiaryAccount: accountSchema.parse(beneficiaryAccount),
    }
    if (
      authorityCurrent(invoice, vendor, p.policyRevision) &&
      proposal.amountCents === invoice.proposal.amountCents &&
      proposal.beneficiaryAccount === accountSchema.parse(invoice.proposal.beneficiaryAccount)
    )
      throw new PayProofError(
        "BAD_USER_INPUT",
        "Change the amount or destination account before saving an amendment",
      )
    const updated = await commit(actor, invoice, {
      kind: "APPROVAL_INVALIDATED",
      reason:
        "Payment details revised. Any earlier verification and approval no longer authorize payment",
      revision: revision + 1,
      set: {
        proposal,
        vendor,
        policyRevision: p.policyRevision,
        revision: revision + 1,
        verification: null,
        approval: null,
        status: requireTransition(invoice.status, "revise", actor.role, {
          ...noFacts,
          accountChanged: proposal.beneficiaryAccount !== vendor.account,
        }),
      },
    })
    if (!updated) throw new PayProofError("CONFLICT", "Invoice changed. Reload before editing")
    return updated
  }
  async function cancel(actor: Actor, id: string, revision: number): Promise<Invoice> {
    assertRole(actor, ["operator", "approver"])
    const invoice = await get(actor, id)
    const next =
      invoice.revision === revision
        ? nextStatus(invoice.status, "cancel", actor.role, noFacts)
        : null
    const updated =
      next &&
      (await commit(actor, invoice, {
        kind: "CANCELLED",
        reason: "Stopped before payment dispatch",
        revision,
        set: {
          status: next,
          extractingSince: null,
          proposal: null,
          cancelledProposal: invoice.proposal,
        },
      }))
    if (!updated)
      throw new PayProofError(
        "CONFLICT",
        "Payment may already be dispatching. Check its result before taking further action",
      )
    return updated
  }
  async function claimDispatch(actor: Actor, id: string, revision: number): Promise<Invoice> {
    assertRole(actor, ["agent"])
    return client.withSession(async (session) =>
      session.withTransaction(
        async () => {
          const p = await principal(actor, session)
          const invoice = await get(actor, id, session)
          if (invoice.revision !== revision)
            throw new PayProofError("CONFLICT", "Payment revision changed")
          if (["dispatching", "paid"].includes(invoice.status)) return invoice
          const hash = assertDispatchable(invoice, actor)
          if (p.policyRevision !== invoice.policyRevision)
            throw new PayProofError(
              "CONFLICT",
              "Authorization policy changed. Re-approval is required",
            )
          const vendor = await vendors.updateOne(
            { _id: invoice.vendor!._id, tenant: actor.tenant, revision: invoice.vendor!.revision },
            { $inc: { fence: 1 } },
            { session },
          )
          const agent = await principals.updateOne(
            { _id: p._id, enabled: true, policyRevision: invoice.policyRevision },
            { $inc: { fence: 1 } },
            { session },
          )
          const authorizers = [invoice.approval!.actorId]
          if (accountChanged(invoice)) authorizers.push(invoice.verification!.actorId)
          const approvers = await principals.updateMany(
            {
              _id: { $in: authorizers },
              tenant: actor.tenant,
              role: "approver",
              enabled: true,
              policyRevision: invoice.policyRevision,
            },
            { $inc: { fence: 1 } },
            { session },
          )
          if (
            vendor.matchedCount !== 1 ||
            agent.matchedCount !== 1 ||
            approvers.matchedCount !== authorizers.length
          )
            throw new PayProofError("CONFLICT", "Supplier or authority changed. Payment is held")
          const updated = await commit(
            actor,
            invoice,
            {
              kind: "DISPATCH_AUTHORIZED",
              reason:
                "Live policy, supplier revision, independent verification and exact approval checked before dispatch",
              revision,
              set: {
                status: requireTransition(invoice.status, "claim_dispatch", actor.role, {
                  ...paymentFacts(invoice, invoice.approval!.actorId),
                  authorityCurrent: true,
                }),
                operationId: randomUUID(),
              },
            },
            { "approval.payloadHash": hash },
            session,
          )
          if (!updated) throw new PayProofError("CONFLICT", "Another operation changed the payment")
          return updated
        },
        { readConcern: { level: "snapshot" }, writeConcern: new WriteConcern("majority") },
      ),
    )
  }
  async function finishDispatch(
    actor: Actor,
    invoice: Invoice,
    payment: Payment,
  ): Promise<Invoice> {
    if (
      payment.operationId !== invoice.operationId ||
      payment.invoiceId !== invoice._id ||
      payment.tenant !== invoice.tenant ||
      payment.payloadHash !== paymentHash(invoice) ||
      payment.amountCents !== invoice.proposal!.amountCents ||
      payment.beneficiaryAccount !== invoice.proposal!.beneficiaryAccount ||
      payment.currency !== "CAD"
    )
      throw new PayProofError(
        "PAYMENT_UNCERTAIN",
        "Payment receipt does not match the approved instruction",
      )
    const updated = await commit(
      actor,
      invoice,
      {
        kind: "PAYMENT_CONFIRMED",
        reason: `Simulated ledger receipt ${payment.receipt} verified against the approved payload`,
        revision: invoice.revision,
        set: {
          status: requireTransition(invoice.status, "confirm_payment", actor.role, {
            ...noFacts,
            ledgerConfirms: true,
          }),
          payment,
        },
      },
      { operationId: invoice.operationId },
    )
    const confirmed = updated ?? (await get(actor, invoice._id))
    if (confirmed.status !== "paid" || confirmed.payment?.operationId !== invoice.operationId)
      throw new PayProofError(
        "PAYMENT_UNCERTAIN",
        "Payment confirmation was not recorded for the active operation",
      )
    return confirmed
  }
  /** Close a dispatch only after the ledger has voided its operation, so it can never pay later. */
  async function closeDispatch(actor: Actor, invoice: Invoice): Promise<Invoice> {
    assertRole(actor, ["approver"])
    const updated = await commit(
      actor,
      invoice,
      {
        kind: "DISPATCH_FAILED",
        reason:
          "The simulated ledger holds no payment and voided the operation ID, so it cannot pay later",
        revision: invoice.revision,
        set: {
          status: requireTransition(invoice.status, "close_dispatch", actor.role, {
            ...noFacts,
            ledgerVoided: true,
          }),
          proposal: null,
          cancelledProposal: invoice.proposal,
        },
      },
      { operationId: invoice.operationId },
    )
    if (!updated) throw new PayProofError("CONFLICT", "Invoice changed. Review its current state")
    return updated
  }
  async function list(actor: Actor, first: number, after: InvoiceCursor | null) {
    await principal(actor)
    const { tenant } = actor
    const [found, totalCount, awaitingReviewCount] = await Promise.all([
      invoices
        .find(
          {
            tenant,
            ...(after && {
              $or: [
                { createdAt: { $lt: after.createdAt } },
                { createdAt: after.createdAt, _id: { $lt: after.id } },
              ],
            }),
          },
          { projection: { sourceEmail: 0, events: 0 } },
        )
        .sort({ createdAt: -1, _id: -1 })
        .limit(first + 1)
        .toArray(),
      invoices.countDocuments({ tenant }),
      invoices.countDocuments({ tenant, status: { $in: REVIEW_STATUSES } }),
    ])
    const page = found.slice(0, first)
    const last = page.at(-1)
    return {
      items: page.map((invoice) => {
        const proposal = recordedProposal(invoice)
        return {
          id: invoice._id,
          createdAt: invoice.createdAt,
          updatedAt: invoice.updatedAt,
          revision: invoice.revision,
          status: invoice.status,
          vendorName: invoice.vendor?.name ?? null,
          invoiceNumber: proposal?.invoiceNumber ?? null,
          amountCents: proposal?.amountCents ?? null,
        }
      }),
      next: found.length > first && last ? { createdAt: last.createdAt, id: last._id } : null,
      totalCount,
      awaitingReviewCount,
    }
  }
  return {
    principal,
    revokeSessions,
    get,
    deny,
    submit,
    startExtraction,
    lookupVendor,
    audit,
    propose,
    extractionFailed,
    resyncRequired,
    verify,
    approve,
    revise,
    cancel,
    claimDispatch,
    finishDispatch,
    closeDispatch,
    list,
    vendorList: async (actor: Actor) => {
      await principal(actor)
      return vendors.find({ tenant: actor.tenant }).toArray()
    },
    agentFor: (actor: Actor): Actor => ({
      id: `${actor.tenant}-agent`,
      tenant: actor.tenant,
      role: "agent",
    }),
  }
}
export type Store = ReturnType<typeof createStore>
