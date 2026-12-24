import { expect, it, vi } from "vite-plus/test"
import { MongoServerError, type Db, type MongoClient } from "mongodb"
import { SECURITY_EVENT_TTL_SECONDS, initializeDatabase } from "../src/database.ts"
import { MAX_INVOICE_DENIALS, createStore } from "../src/store.ts"
import { sealEvent, verifyAuditChain } from "../../../packages/core/src/audit.ts"
import {
  digest,
  paymentHash,
  type Actor,
  type Invoice,
  type Payment,
  type Proposal,
  type Vendor,
} from "../../../packages/core/src/model.ts"

const operator: Actor = { id: "synthetic-operator", tenant: "synthetic", role: "operator" }
const approver: Actor = { id: "synthetic-approver", tenant: "synthetic", role: "approver" }
const verifier: Actor = { id: "synthetic-verifier", tenant: "synthetic", role: "approver" }
const lease = "2026-11-14T15:00:00.000Z"
const agent: Actor = { id: "synthetic-agent", tenant: "synthetic", role: "agent" }
const email = "A synthetic supplier invoice for 1.01 CAD"
const key = "synthetic-submission-key"
const proposal: Proposal = {
  vendorId: "sample-supplier",
  invoiceNumber: "SAMPLE-1",
  amountCents: 101,
  currency: "CAD",
  beneficiaryAccount: "CA-DEMO-001-0001",
  reason: "Synthetic invoice",
}
const vendor: Vendor = {
  _id: proposal.vendorId,
  tenant: operator.tenant,
  name: "Sample Supplier",
  account: proposal.beneficiaryAccount,
  contactRef: "sample-contact",
  contactName: "Sample Accounts",
  contactPhone: "555-0101",
  revision: 1,
  fence: 0,
}
function invoice(revision: number, status: Invoice["status"]): Invoice {
  return {
    _id: "synthetic-invoice",
    tenant: operator.tenant,
    sourceEmail: email,
    sourceHash: digest(email),
    submissionKey: key,
    createdAt: "2026-11-14T15:00:00Z",
    updatedAt: "2026-11-14T15:00:00Z",
    revision,
    status,
    proposal: null,
    vendor: null,
    policyRevision: 1,
    verification: null,
    approval: null,
    operationId: null,
    payment: null,
    events: [],
    error: null,
  }
}
function fixture() {
  const invoices = {
    findOne: vi.fn<() => Promise<Invoice | null>>(),
    insertOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
  }
  const securityEvents = {
    insertOne: vi.fn(async () => ({ acknowledged: true })),
  }
  const collections = {
    invoices,
    vendors: {
      findOne: vi.fn<(_filter?: unknown) => Promise<Vendor | null>>(async () => vendor),
      find: vi.fn<
        (_filter?: unknown) => { sort: () => { limit: () => { toArray: () => Promise<Vendor[]> } } }
      >(() => ({
        sort: () => ({ limit: () => ({ toArray: async () => [vendor] }) }),
      })),
      updateOne: vi.fn(async () => ({ matchedCount: 1 })),
    },
    principals: {
      findOne: vi.fn(async ({ _id }: { _id: string }) => ({
        ...(_id === operator.id
          ? operator
          : _id === approver.id
            ? approver
            : _id === verifier.id
              ? verifier
              : agent),
        _id,
        enabled: true,
        policyRevision: 1,
        fence: 0,
      })),
      updateOne: vi.fn(async () => ({ matchedCount: 1 })),
      updateMany: vi.fn(async ({ _id }: { _id: { $in: string[] } }) => ({
        matchedCount: _id.$in.length,
      })),
    },
    security_events: securityEvents,
  }
  // Substitute only the driver boundary; execute the production store functions.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock only the MongoDB methods exercised below.
  const db = {
    collection: (name: keyof typeof collections) => collections[name],
  } as unknown as Db
  const session = { withTransaction: (fn: () => Promise<unknown>) => fn() }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Stand-in for the transaction wrapper.
  const client = {
    withSession: (fn: (value: typeof session) => unknown) => fn(session),
  } as unknown as MongoClient
  return { store: createStore(client, db), invoices, securityEvents, collections }
}

it("turns uniqueness conflicts into a stable duplicate error without driver details", async () => {
  const { store, invoices } = fixture()
  invoices.findOne.mockResolvedValueOnce({
    ...invoice(0, "extracting"),
    extractingSince: lease,
  })
  invoices.findOneAndUpdate.mockRejectedValueOnce(
    new MongoServerError({ code: 11000, message: "synthetic duplicate-key diagnostics" }),
  )
  await expect(store.propose(agent, "synthetic-invoice", proposal, lease)).rejects.toMatchObject({
    code: "DUPLICATE_INVOICE",
    message: "An open or paid invoice with this number already exists for this supplier",
  })
})

it.each([true, false])("handles a concurrent submission (same email: %s)", async (sameEmail) => {
  const { store, invoices } = fixture()
  const concurrent = invoice(0, "received")
  invoices.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(concurrent)
  invoices.insertOne.mockRejectedValueOnce(new MongoServerError({ code: 11000 }))
  const result = store.submit(
    operator,
    sameEmail ? email : "A separate synthetic invoice email",
    key,
  )
  if (sameEmail) await expect(result).resolves.toBe(concurrent)
  else await expect(result).rejects.toMatchObject({ code: "SUBMISSION_CONFLICT" })
})

it.each(["dispatching", "paid"] as const)(
  "requires the current revision before replaying %s",
  async (status) => {
    const { store, invoices } = fixture()
    const claimed = { ...invoice(2, status), operationId: "synthetic-operation" }
    invoices.findOne.mockResolvedValue(claimed)
    await expect(store.claimDispatch(agent, claimed._id, 1)).rejects.toMatchObject({
      code: "CONFLICT",
    })
    await expect(store.claimDispatch(agent, claimed._id, 2)).resolves.toBe(claimed)
    expect(invoices.findOneAndUpdate).not.toHaveBeenCalled()
  },
)

it("records a failure only for the run that owns the extraction lease", async () => {
  const { store, invoices } = fixture()
  invoices.findOne.mockResolvedValue({ ...invoice(2, "extracting"), extractingSince: lease })
  await store.extractionFailed(agent, "synthetic-invoice", "2026-11-14T14:00:00.000Z", "Stale run")
  expect(invoices.findOneAndUpdate).not.toHaveBeenCalled()
  invoices.findOneAndUpdate.mockResolvedValueOnce(invoice(2, "extraction_failed"))
  await store.extractionFailed(agent, "synthetic-invoice", lease, "Synthetic failure")
  expect(invoices.findOneAndUpdate).toHaveBeenCalledWith(
    expect.objectContaining({ revision: 2, status: "extracting", extractingSince: lease }),
    {
      $set: {
        status: "extraction_failed",
        extractingSince: null,
        error: "Synthetic failure",
        updatedAt: expect.any(String),
      },
      $push: { events: expect.objectContaining({ kind: "AGENT_FAILED", revision: 2 }) },
    },
    expect.anything(),
  )
})

it("seals an audit event again when another entry was appended first", async () => {
  const { store, invoices } = fixture()
  const current = invoice(1, "approved")
  const append = (event: Invoice["events"][number]) => ({
    ...current,
    events: [...current.events, sealEvent(current, event)],
  })
  const other = append({
    id: "other",
    at: lease,
    actor: agent.id,
    actorRole: "agent",
    kind: "OTHER",
    reason: "Concurrent entry",
    revision: 1,
  })
  invoices.findOne.mockResolvedValueOnce(current).mockResolvedValueOnce(other)
  invoices.findOneAndUpdate
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(
      async (_filter, update: { $push: { events: Invoice["events"][0] } }) => ({
        ...other,
        events: [...other.events, update.$push.events],
      }),
    )
  await store.audit(agent, current._id, "NOTE", "Second entry")
  const result = await invoices.findOneAndUpdate.mock.results[1]!.value
  expect(result.events).toHaveLength(2)
  expect(verifyAuditChain(result)).toMatchObject({ status: "valid", sealedEvents: 2 })
})

it("caps per-invoice ACTION_DENIED events and spills excess denials to TTL-backed security_events", async () => {
  const { store, invoices, securityEvents } = fixture()
  const current = invoice(1, "approved")
  invoices.findOne.mockImplementation(async () => structuredClone(current))
  invoices.findOneAndUpdate.mockImplementation(
    async (_filter: unknown, update: { $push: { events: Invoice["events"][number] } }) => {
      current.events.push(update.$push.events)
      return structuredClone(current)
    },
  )
  for (let i = 0; i < MAX_INVOICE_DENIALS + 5; i++) {
    await store.deny(operator, current._id, "Payment revision changed")
  }
  expect(current.events.filter((entry) => entry.kind === "ACTION_DENIED")).toHaveLength(
    MAX_INVOICE_DENIALS,
  )
  expect(securityEvents.insertOne).toHaveBeenCalledTimes(5)
  expect(securityEvents.insertOne).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "ACTION_DENIED",
      at: expect.any(Date),
      tenant: operator.tenant,
      targetId: current._id,
    }),
  )
})

it("creates and upgrades the security_events TTL index during database initialization", async () => {
  const securityCreateIndex = vi
    .fn()
    .mockRejectedValueOnce(new MongoServerError({ code: 85, message: "IndexOptionsConflict" }))
    .mockResolvedValueOnce("at_1")
  const dropIndex = vi.fn(async () => {})
  const otherCreateIndex = vi.fn(async () => "ok")
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Mock database DDL calls for TTL index setup.
  const db = {
    listCollections: () => ({ hasNext: async () => true }),
    createCollection: vi.fn(),
    command: vi.fn(async () => ({ ok: 1 })),
    collection: (name: string) =>
      name === "security_events"
        ? { createIndex: securityCreateIndex, dropIndex }
        : { createIndex: otherCreateIndex },
  } as unknown as Db
  await initializeDatabase(db)
  expect(dropIndex).toHaveBeenCalledWith("at_1")
  expect(securityCreateIndex).toHaveBeenLastCalledWith(
    { at: 1 },
    { expireAfterSeconds: SECURITY_EVENT_TTL_SECONDS },
  )
})

it("refuses finishDispatch when a concurrent reload is not confirmed paid for the active operationId", async () => {
  const { store, invoices } = fixture()
  const dispatching: Invoice = {
    ...invoice(1, "dispatching"),
    proposal,
    vendor,
    operationId: "op-active",
  }
  dispatching.approval = {
    actorId: approver.id,
    at: dispatching.createdAt,
    payloadHash: paymentHash(dispatching),
  }
  const payment: Payment = {
    _id: `${dispatching.tenant}:${dispatching.operationId}`,
    tenant: dispatching.tenant,
    operationId: "op-active",
    invoiceId: dispatching._id,
    payloadHash: paymentHash(dispatching),
    amountCents: proposal.amountCents,
    currency: "CAD",
    beneficiaryAccount: proposal.beneficiaryAccount,
    receipt: "SIM-1",
    recordedAt: dispatching.createdAt,
  }
  invoices.findOneAndUpdate.mockResolvedValueOnce(null)
  invoices.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(dispatching)
  await expect(store.finishDispatch(agent, dispatching, payment)).rejects.toMatchObject({
    code: "PAYMENT_UNCERTAIN",
  })

  const concurrentlyPaid: Invoice = { ...dispatching, status: "paid", payment }
  invoices.findOneAndUpdate.mockResolvedValueOnce(null)
  invoices.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(concurrentlyPaid)
  await expect(store.finishDispatch(agent, dispatching, payment)).resolves.toEqual(concurrentlyPaid)
})

it("resyncs latest vendor and policy revisions during revise so verify, approve, and claimDispatch recover", async () => {
  const { store, invoices, collections } = fixture()
  const changedProposal: Proposal = { ...proposal, beneficiaryAccount: "CA-DEMO-999-7719" }
  let state: Invoice = {
    ...invoice(1, "approved"),
    proposal: changedProposal,
    vendor,
    policyRevision: 1,
  }
  state.verification = {
    actorId: verifier.id,
    at: state.createdAt,
    contactRef: vendor.contactRef,
    evidence: "Confirmed earlier vendor revision with saved supplier phone",
    payloadHash: paymentHash(state),
  }
  state.approval = {
    actorId: approver.id,
    at: state.createdAt,
    payloadHash: paymentHash(state),
  }

  const updatedVendor: Vendor = { ...vendor, revision: 2 }
  collections.vendors.findOne.mockImplementation(async () => updatedVendor)
  collections.principals.findOne.mockImplementation(async ({ _id }: { _id: string }) => ({
    ...(_id === operator.id
      ? operator
      : _id === approver.id
        ? approver
        : _id === verifier.id
          ? verifier
          : agent),
    _id,
    enabled: true,
    policyRevision: 2,
    fence: 0,
  }))
  invoices.findOne.mockImplementation(async () => structuredClone(state))
  invoices.findOneAndUpdate.mockImplementation(
    async (
      _filter: unknown,
      update: {
        $set?: Partial<Invoice>
        $push?: { events?: Invoice["events"][number] }
      },
    ) => {
      state = {
        ...state,
        ...update.$set,
        events: update.$push?.events ? [...state.events, update.$push.events] : state.events,
      }
      return structuredClone(state)
    },
  )

  await expect(store.claimDispatch(agent, state._id, state.revision)).rejects.toMatchObject({
    code: "CONFLICT",
  })

  const revised = await store.revise(
    operator,
    state._id,
    state.revision,
    490000,
    changedProposal.beneficiaryAccount,
  )
  expect(revised.vendor?.revision).toBe(2)
  expect(revised.policyRevision).toBe(2)
  expect(revised.status).toBe("awaiting_verification")
  expect(revised.events.at(-1)?.actorRole).toBe("operator")

  collections.vendors.findOne.mockResolvedValueOnce({ ...updatedVendor, revision: 3 })
  await expect(
    store.verify(
      verifier,
      revised._id,
      revised.revision,
      updatedVendor.contactRef,
      "Checked a supplier record that has since changed",
    ),
  ).rejects.toThrow("Supplier or policy changed")

  const verified = await store.verify(
    verifier,
    revised._id,
    revised.revision,
    updatedVendor.contactRef,
    "Re-verified updated supplier record with saved phone contact",
  )
  expect(verified.status).toBe("awaiting_approval")

  await expect(
    store.approve(approver, verified._id, verified.revision - 1, paymentHash(verified)),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: expect.stringContaining("revision changed"),
  })

  const approved = await store.approve(
    approver,
    verified._id,
    verified.revision,
    paymentHash(verified),
  )
  expect(approved.status).toBe("approved")

  const dispatched = await store.claimDispatch(agent, approved._id, approved.revision)
  expect(dispatched.status).toBe("dispatching")
  expect(dispatched.operationId).toBeTruthy()
})

it("rejects unchanged revise calls without invalidating existing approval", async () => {
  const { store, invoices } = fixture()
  const existing: Invoice = {
    ...invoice(1, "approved"),
    proposal,
    vendor,
    policyRevision: 1,
  }
  existing.approval = {
    actorId: approver.id,
    at: existing.createdAt,
    payloadHash: paymentHash(existing),
  }
  invoices.findOne.mockResolvedValueOnce(existing)
  await expect(
    store.revise(operator, existing._id, 1, proposal.amountCents, " ca-demo-001-0001 "),
  ).rejects.toMatchObject({
    code: "BAD_USER_INPUT",
  })
  expect(invoices.findOneAndUpdate).not.toHaveBeenCalled()
})

it("disambiguates supplier lookups and rejects blank, 1-char, or multi-vendor partial matches", async () => {
  const { store, collections } = fixture()
  expect(await store.lookupVendor(agent, "   ")).toBeNull()
  expect(await store.lookupVendor(agent, "e")).toBeNull()
  expect(collections.vendors.findOne).not.toHaveBeenCalled()

  collections.vendors.findOne.mockResolvedValueOnce(vendor)
  expect(await store.lookupVendor(agent, "sample supplier")).toEqual(vendor)

  collections.vendors.findOne.mockResolvedValueOnce(null)
  collections.vendors.find.mockReturnValueOnce({
    sort: () => ({
      limit: () => ({
        toArray: async () => [
          vendor,
          { ...vendor, _id: "sample-plumbing", name: "Sample Plumbing" },
        ],
      }),
    }),
  })
  expect(await store.lookupVendor(agent, "Sample")).toBeNull()

  collections.vendors.findOne.mockResolvedValueOnce(null)
  collections.vendors.find.mockReturnValueOnce({
    sort: () => ({
      limit: () => ({
        toArray: async () => [vendor],
      }),
    }),
  })
  expect(await store.lookupVendor(agent, "Sample")).toEqual(vendor)
})

it("prevents store.audit from appending extraction events to an already cancelled invoice", async () => {
  const { store, invoices } = fixture()
  invoices.findOne.mockResolvedValueOnce(invoice(1, "cancelled"))
  await expect(
    store.audit(agent, "synthetic-invoice", "SUPPLIER_LOOKUP", "Late lookup", {
      status: "extracting",
      revision: 1,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(invoices.findOneAndUpdate).not.toHaveBeenCalled()
})
