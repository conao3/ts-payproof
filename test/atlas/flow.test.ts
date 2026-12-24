import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test"
import { MongoClient, type Db } from "mongodb"
import {
  demoTenant,
  initializeDatabase,
  seedDatabase,
  verifyDatabase,
} from "../../apps/api/src/database.ts"
import { createStore, type InvoiceCursor, type Store } from "../../apps/api/src/store.ts"
import {
  createPaymentService,
  initializePaymentDatabase,
} from "../../apps/mock-payment/src/service.ts"
import { verifyAuditChain } from "../../packages/core/src/audit.ts"
import {
  EXTRACTION_LEASE_MS,
  paymentHash,
  proposalSchema,
  type Actor,
  type Invoice,
  type Principal,
  type Vendor,
} from "../../packages/core/src/model.ts"

const uri = process.env.MONGODB_URI
if (!uri) throw new Error("MONGODB_URI is required for real Atlas integration tests")
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000 })
const dbName = `payproof_test_${randomUUID().replaceAll("-", "")}`
let db: Db
let store: Store
const operator: Actor = { id: `${demoTenant}-operator`, tenant: demoTenant, role: "operator" }
const approver: Actor = { id: `${demoTenant}-approver`, tenant: demoTenant, role: "approver" }
const verifier: Actor = { id: `${demoTenant}-approver-2`, tenant: demoTenant, role: "approver" }
const agent: Actor = { id: `${demoTenant}-agent`, tenant: demoTenant, role: "agent" }
beforeAll(async () => {
  await client.connect()
  db = client.db(dbName)
  await expect(verifyDatabase(db)).rejects.toThrow("Run pnpm seed")
  await initializeDatabase(db)
  await seedDatabase(db)
  await verifyDatabase(db)
  await initializePaymentDatabase(db)
  store = createStore(client, db)
})
afterAll(async () => {
  if (db) await db.dropDatabase()
  await client.close()
})
async function proposed(changed = true): Promise<Invoice> {
  const source = await store.submit(operator, "Synthetic invoice " + randomUUID(), randomUUID())
  const { extractingSince } = await store.startExtraction(operator, source._id, 0)
  return store.propose(
    agent,
    source._id,
    proposalSchema.parse({
      vendorId: "cedar-supply",
      invoiceNumber: "TEST-" + randomUUID(),
      amountCents: 480000,
      currency: "CAD",
      beneficiaryAccount: changed ? "CA-DEMO-999-7719" : "CA-DEMO-001-0042",
      reason: "Test proposal",
    }),
    extractingSince!,
  )
}
async function approved(): Promise<Invoice> {
  const i = await proposed()
  await store.verify(
    verifier,
    i._id,
    i.revision,
    i.vendor!.contactRef,
    "Confirmed synthetic details using the saved supplier contact",
  )
  return store.approve(approver, i._id, i.revision, paymentHash(i))
}
describe("real Atlas authorization and concurrency", () => {
  it("holds bank changes, rejects email-supplied contacts, and requires human authority", async () => {
    const i = await proposed()
    expect(i.status).toBe("awaiting_verification")
    await expect(
      store.verify(
        approver,
        i._id,
        i.revision,
        "email-supplied-contact",
        "Called new phone number in email",
      ),
    ).rejects.toThrow("saved supplier contact")
    await expect(store.approve(approver, i._id, i.revision, paymentHash(i))).rejects.toThrow(
      "Independent verification",
    )
    await expect(
      store.verify(
        agent,
        i._id,
        i.revision,
        i.vendor!.contactRef,
        "Agent claimed self-verification",
      ),
    ).rejects.toThrow("permission")
    await expect(store.claimDispatch(agent, i._id, i.revision)).rejects.toThrow("not approved")
  })
  it("does not return a different tenant's invoice", async () => {
    const i = await proposed()
    await db.collection<Principal>("principals").insertOne({
      _id: "other-operator",
      id: "other-operator",
      tenant: "other",
      role: "operator",
      enabled: true,
      policyRevision: 1,
      fence: 0,
    })
    await expect(
      store.get({ id: "other-operator", tenant: "other", role: "operator" }, i._id),
    ).rejects.toThrow("not found")
  })
  it("invalidates exact approval and verification when an operator amends details", async () => {
    const i = await approved()
    const revised = await store.revise(
      operator,
      i._id,
      i.revision,
      490000,
      i.proposal!.beneficiaryAccount,
    )
    expect(revised.approval).toBeNull()
    expect(revised.verification).toBeNull()
    expect(revised.status).toBe("awaiting_verification")
    await expect(store.claimDispatch(agent, i._id, i.revision)).rejects.toThrow("revision changed")
    expect(await db.collection("mock_payments").countDocuments()).toBe(0)
  })
  it("grants one approval and uses a single operation ID for concurrent dispatches", async () => {
    const i = await proposed(false)
    const approvals = await Promise.allSettled([
      store.approve(approver, i._id, i.revision, paymentHash(i)),
      store.approve(approver, i._id, i.revision, paymentHash(i)),
    ])
    expect(approvals.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    const dispatched = await Promise.all([
      store.claimDispatch(agent, i._id, i.revision),
      store.claimDispatch(agent, i._id, i.revision),
    ])
    expect(dispatched[0].operationId).toBe(dispatched[1].operationId)
    const payment = createPaymentService(db)
    const d = dispatched[0]
    const input = {
      tenant: d.tenant,
      operationId: d.operationId!,
      invoiceId: d._id,
      payloadHash: paymentHash(d),
      amountCents: d.proposal!.amountCents,
      currency: "CAD" as const,
      beneficiaryAccount: d.proposal!.beneficiaryAccount,
    }
    const results = await Promise.all([payment.record(input), payment.record(input)])
    expect(results[0].receipt).toBe(results[1].receipt)
    expect(
      await db.collection("mock_payments").countDocuments({ operationId: d.operationId }),
    ).toBe(1)
    await expect(payment.record({ ...input, amountCents: 490000 })).rejects.toThrow(
      "different payment",
    )
    const confirmed = await store.finishDispatch(agent, d, results[0])
    expect(confirmed.status).toBe("paid")
    expect((await store.claimDispatch(agent, i._id, i.revision)).operationId).toBe(d.operationId)
    await expect(store.claimDispatch(agent, i._id, i.revision - 1)).rejects.toThrow(
      "revision changed",
    )
  })
  it("rejects a supplier revision change before an approved payment dispatches", async () => {
    const i = await approved()
    await db
      .collection<Vendor>("vendors")
      .updateOne({ _id: i.vendor!._id }, { $inc: { revision: 1 } })
    await expect(store.claimDispatch(agent, i._id, i.revision)).rejects.toThrow(
      "Supplier or authority changed",
    )
    expect((await store.get(operator, i._id)).status).toBe("approved")
  })
  it("rejects duplicate invoice numbers after whitespace and case normalization", async () => {
    const i = await proposed()
    const second = await store.submit(
      operator,
      "Duplicate invoice email " + randomUUID(),
      randomUUID(),
    )
    const { extractingSince } = await store.startExtraction(operator, second._id, 0)
    const proposal = proposalSchema.parse({
      ...i.proposal,
      invoiceNumber: " " + i.proposal!.invoiceNumber.toLowerCase() + " ",
    })
    await expect(
      store.propose(agent, second._id, proposal, extractingSince!),
    ).rejects.toMatchObject({
      code: "DUPLICATE_INVOICE",
    })
    const cancelled = await store.cancel(operator, i._id, i.revision)
    expect(cancelled).toMatchObject({ proposal: null, cancelledProposal: i.proposal })
    const reused = await store.propose(agent, second._id, proposal, extractingSince!)
    expect(reused.proposal?.invoiceNumber).toBe(i.proposal!.invoiceNumber)
  })
  it("resolves cancellation and dispatch races to one valid state", async () => {
    const i = await approved()
    const result = await Promise.allSettled([
      store.cancel(operator, i._id, i.revision),
      store.claimDispatch(agent, i._id, i.revision),
    ])
    const current = await store.get(operator, i._id)
    expect(["cancelled", "dispatching"]).toContain(current.status)
    expect(result.some((x) => x.status === "fulfilled")).toBe(true)
    if (current.status === "cancelled") expect(current.operationId).toBeNull()
  })
  it("keeps one valid hash chain under concurrent appends and detects a direct edit", async () => {
    const i = await proposed()
    await Promise.all([
      ...Array.from({ length: 5 }, (_, n) => store.deny(operator, i._id, `Refused ${n}`)),
      store.verify(verifier, i._id, i.revision, i.vendor!.contactRef, "Confirmed by saved phone"),
    ])
    const current = await store.get(operator, i._id)
    expect(current.status).toBe("awaiting_approval")
    expect(verifyAuditChain(current)).toEqual({
      status: "valid",
      sealedEvents: current.events.length,
      brokenEventId: null,
    })
    await db
      .collection<Invoice>("invoices")
      .updateOne({ _id: i._id }, { $set: { "events.1.reason": "Rewritten history" } })
    expect(verifyAuditChain(await store.get(operator, i._id))).toMatchObject({
      status: "broken",
      brokenEventId: current.events[1]!.id,
    })
  })
  it("requires different people to verify and approve, and holds payment if either is disabled", async () => {
    const i = await proposed()
    await store.verify(
      verifier,
      i._id,
      i.revision,
      i.vendor!.contactRef,
      "Confirmed by saved phone",
    )
    await expect(store.approve(verifier, i._id, i.revision, paymentHash(i))).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await store.approve(approver, i._id, i.revision, paymentHash(i))
    const principals = db.collection<Principal>("principals")
    await principals.updateOne({ _id: verifier.id }, { $set: { enabled: false } })
    try {
      await expect(store.claimDispatch(agent, i._id, i.revision)).rejects.toThrow("Payment is held")
    } finally {
      await principals.updateOne({ _id: verifier.id }, { $set: { enabled: true } })
    }
    expect((await store.claimDispatch(agent, i._id, i.revision)).status).toBe("dispatching")
  })
  it("hands an expired extraction to one new run and fences the abandoned run", async () => {
    const source = await store.submit(operator, "Abandoned invoice " + randomUUID(), randomUUID())
    await store.startExtraction(operator, source._id, 0)
    await expect(store.startExtraction(operator, source._id, 0)).rejects.toThrow("already")
    const stale = new Date(Date.now() - EXTRACTION_LEASE_MS).toISOString()
    await db
      .collection<Invoice>("invoices")
      .updateOne({ _id: source._id }, { $set: { extractingSince: stale } })
    const takeovers = await Promise.allSettled([
      store.startExtraction(operator, source._id, 0),
      store.startExtraction(operator, source._id, 0),
    ])
    expect(takeovers.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    await store.extractionFailed(agent, source._id, stale, "Late failure of the abandoned run")
    const current = await store.get(operator, source._id)
    expect(current.status).toBe("extracting")
    expect(current.extractingSince).not.toBe(stale)
  })
  it("lets either a payment or a void win a dispatch, never both", async () => {
    const ledger = createPaymentService(db)
    for (let round = 0; round < 10; round++) {
      const i = await approved()
      const d = await store.claimDispatch(agent, i._id, i.revision)
      const target = { tenant: d.tenant, operationId: d.operationId!, invoiceId: d._id }
      const [recorded, voided] = await Promise.allSettled([
        ledger.record({
          ...target,
          payloadHash: paymentHash(d),
          amountCents: d.proposal!.amountCents,
          currency: "CAD",
          beneficiaryAccount: d.proposal!.beneficiaryAccount,
        }),
        ledger.voidOperation(target),
      ])
      if (voided.status !== "fulfilled") throw voided.reason
      expect(recorded.status === "fulfilled").toBe(!voided.value.voided)
      const resolved = voided.value.payment
        ? await store.finishDispatch(agent, d, voided.value.payment)
        : await store.closeDispatch(approver, d)
      expect(resolved.status).toBe(voided.value.voided ? "dispatch_failed" : "paid")
    }
  })
  it("pages through every invoice once without returning email or event content", async () => {
    const seen: string[] = []
    let after: InvoiceCursor | null = null
    let total = 0
    do {
      const page: Awaited<ReturnType<Store["list"]>> = await store.list(operator, 4, after)
      seen.push(...page.items.map((item) => item.id))
      expect(page.items[0]).not.toHaveProperty("sourceEmail")
      after = page.next
      total = page.totalCount
    } while (after)
    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
  })
  it("ends sessions once per epoch, including identities stored without one", async () => {
    const principals = db.collection<Principal>("principals")
    await principals.updateOne({ _id: operator.id }, { $unset: { sessionEpoch: "" } })
    await store.revokeSessions(operator, 0)
    await store.revokeSessions(operator, 0)
    expect((await store.principal(operator)).sessionEpoch).toBe(1)
  })
  it("refuses to serve a database whose rules or indexes drifted", async () => {
    await db.collection("invoices").dropIndex("tenant_1_submissionKey_1")
    await db.command({ collMod: "invoices", validationLevel: "moderate" })
    await expect(verifyDatabase(db)).rejects.toThrow(/validation rules.*submissionKey/)
    await initializeDatabase(db)
    await verifyDatabase(db)
  })
})
