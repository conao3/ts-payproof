import { expect, it, vi } from "vite-plus/test"
import { MongoServerError, type Db, type MongoClient } from "mongodb"
import { createStore } from "../src/store.ts"
import {
  digest,
  type Actor,
  type Invoice,
  type Proposal,
  type Vendor,
} from "../../../packages/core/src/model.ts"

const operator: Actor = { id: "synthetic-operator", tenant: "synthetic", role: "operator" }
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
    updateOne: vi.fn(),
  }
  const collections = {
    invoices,
    vendors: { findOne: vi.fn(async () => vendor) },
    principals: {
      findOne: vi.fn(async ({ _id }: { _id: string }) => ({
        ...(_id === operator.id ? operator : agent),
        _id,
        enabled: true,
        policyRevision: 1,
        fence: 0,
      })),
    },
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
  return { store: createStore(client, db), invoices }
}

it("turns uniqueness conflicts into a stable duplicate error without driver details", async () => {
  const { store, invoices } = fixture()
  invoices.findOne.mockResolvedValueOnce(invoice(0, "extracting"))
  invoices.findOneAndUpdate.mockRejectedValueOnce(
    new MongoServerError({ code: 11000, message: "synthetic duplicate-key diagnostics" }),
  )
  await expect(store.propose(agent, "synthetic-invoice", proposal)).rejects.toMatchObject({
    code: "DUPLICATE_INVOICE",
    message: "An invoice with this number already exists for this supplier",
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

it("records failures against the matching extraction revision and updates its timestamp", async () => {
  const { store, invoices } = fixture()
  await store.extractionFailed(agent, "synthetic-invoice", 2, "Synthetic failure")
  expect(invoices.updateOne).toHaveBeenCalledWith(
    { _id: "synthetic-invoice", tenant: agent.tenant, revision: 2, status: "extracting" },
    {
      $set: {
        status: "extraction_failed",
        error: "Synthetic failure",
        updatedAt: expect.any(String),
      },
      $push: { events: expect.objectContaining({ kind: "AGENT_FAILED", revision: 2 }) },
    },
  )
})
