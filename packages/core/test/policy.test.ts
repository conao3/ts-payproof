import * as fc from "fast-check"

const toFullWidth = (s: string) =>
  s.replace(/[a-z0-9]/gi, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
import { describe, expect, it } from "vite-plus/test"
import {
  accountChanged,
  assertCanApprove,
  assertDispatchable,
  digest,
  paymentHash,
  proposalSchema,
  tenantOrganizationName,
  type Actor,
  type Invoice,
} from "../src/model.ts"
const approver: Actor = { id: "approver-1", tenant: "maple-ridge", role: "approver" }
const verifier: Actor = { id: "approver-2", tenant: "maple-ridge", role: "approver" }
const agent: Actor = { id: "agent-1", tenant: "maple-ridge", role: "agent" }
function invoice(): Invoice {
  return {
    _id: "invoice-1",
    tenant: "maple-ridge",
    submissionKey: "submit-1",
    sourceEmail: "Invoice email",
    sourceHash: "source-1",
    createdAt: "2026-11-14T15:00:00Z",
    updatedAt: "2026-11-14T15:00:00Z",
    revision: 1,
    status: "awaiting_verification",
    proposal: {
      vendorId: "cedar",
      invoiceNumber: "CS-1108",
      amountCents: 480000,
      currency: "CAD",
      beneficiaryAccount: "CA-DEMO-999-7719",
      reason: "Requested account change",
    },
    vendor: {
      _id: "cedar",
      tenant: "maple-ridge",
      name: "Cedar Supply",
      account: "CA-DEMO-001-0042",
      contactRef: "saved-contact",
      contactName: "Alex",
      contactPhone: "+1-416-555-0142",
      revision: 1,
      fence: 0,
    },
    policyRevision: 1,
    verification: null,
    approval: null,
    operationId: null,
    payment: null,
    events: [],
    error: null,
  }
}
function verified(): Invoice {
  const i = invoice()
  i.status = "awaiting_approval"
  i.verification = {
    actorId: verifier.id,
    at: i.createdAt,
    contactRef: "saved-contact",
    evidence: "Confirmed with the saved supplier phone number",
    payloadHash: paymentHash(i),
  }
  return i
}
function approved(): Invoice {
  const i = verified()
  i.approval = { actorId: approver.id, at: i.createdAt, payloadHash: paymentHash(i) }
  i.status = "approved"
  return i
}
describe("payment authority is bound to the actual instruction", () => {
  it("blocks a changed account until a human records independent verification", () => {
    const i = invoice()
    expect(accountChanged(i)).toBe(true)
    expect(() => assertCanApprove(i, approver, paymentHash(i))).toThrow("Independent verification")
    expect(assertCanApprove(verified(), approver, paymentHash(verified()))).toHaveLength(64)
  })
  it("requires a human approver even when the saved account matches", () => {
    const i = invoice()
    i.proposal!.beneficiaryAccount = i.vendor!.account
    i.status = "awaiting_approval"
    expect(accountChanged(i)).toBe(false)
    expect(assertCanApprove(i, approver, paymentHash(i))).toHaveLength(64)
    expect(() => assertCanApprove(i, agent, paymentHash(i))).toThrow("permission")
  })
  it("rejects a human or another tenant claiming agent execution authority", () => {
    const i = approved()
    expect(() => assertDispatchable(i, approver)).toThrow("permission")
    expect(() => assertDispatchable(i, { ...agent, tenant: "another-business" })).toThrow(
      "not found",
    )
  })
  it.each(["amount", "account", "invoice", "source", "policy", "supplier"])(
    "invalidates an earlier approval after %s changes",
    (field) => {
      const i = approved()
      if (field === "amount") i.proposal!.amountCents += 10000
      if (field === "account") i.proposal!.beneficiaryAccount = "CA-DEMO-999-8820"
      if (field === "invoice") i.revision += 1
      if (field === "source") i.sourceHash = "new-source"
      if (field === "policy") i.policyRevision += 1
      if (field === "supplier") i.vendor!.revision += 1
      expect(() => assertDispatchable(i, agent)).toThrow("Approval does not cover")
    },
  )
  it("does not authorize an unapproved or cancelled invoice", () => {
    const i = verified()
    expect(() => assertDispatchable(i, agent)).toThrow("not approved")
    i.status = "cancelled"
    expect(() => assertDispatchable(i, agent)).toThrow("not approved")
  })
  it("requires a different person to approve an account change than the one who verified it", () => {
    const i = verified()
    expect(() => assertCanApprove(i, verifier, paymentHash(i))).toThrow("two people")
    const selfApproved = approved()
    selfApproved.approval!.actorId = verifier.id
    expect(() => assertDispatchable(selfApproved, agent)).toThrow("two people")
  })
  it("allows the verified and approved exact instruction", () => {
    const i = approved()
    expect(assertDispatchable(i, agent)).toBe(i.approval!.payloadHash)
  })
  it("rejects invalid financial output and normalizes identifiers before uniqueness checks", () => {
    const proposal = invoice().proposal!
    expect(
      proposalSchema.parse({
        ...proposal,
        invoiceNumber: " cs-1108 ",
        beneficiaryAccount: " ca-demo-999-7719 ",
      }),
    ).toEqual(proposal)
    expect(() => proposalSchema.parse({ ...proposal, amountCents: 1.5 })).toThrow()
    expect(() => proposalSchema.parse({ ...proposal, amountCents: -100 })).toThrow()
    expect(() => proposalSchema.parse({ ...proposal, currency: "USD" })).toThrow()
  })
  it("rejects invalid identifier text and extra or missing proposal fields", () => {
    const valid = invoice().proposal!
    expect(proposalSchema.safeParse({ ...valid, invoiceNumber: "SAMPLE\u200B-1" }).success).toBe(
      false,
    )
    expect(proposalSchema.safeParse({ ...valid, invoiceNumber: "ß".repeat(51) }).success).toBe(
      false,
    )
    expect(proposalSchema.safeParse({ ...valid, beneficiaryAccount: "" }).success).toBe(false)
    expect(proposalSchema.safeParse({ ...valid, reason: "  " }).success).toBe(false)
    expect(proposalSchema.safeParse({ ...valid, currency: undefined }).success).toBe(false)
    expect(proposalSchema.safeParse({ ...valid, additionalField: "unexpected" }).success).toBe(
      false,
    )
  })
  it("distinguishes awaiting_verification from non-approvable statuses and normalizes NFKC accounts", () => {
    const unverified = invoice()
    expect(() => assertCanApprove(unverified, approver, paymentHash(unverified))).toThrow(
      "Independent verification with the saved contact is required",
    )
    const received = { ...unverified, status: "received" as const }
    expect(() => assertCanApprove(received, approver, paymentHash(received))).toThrow(
      "Invoice is not awaiting approval",
    )

    const fullWidth = proposalSchema.parse({
      ...unverified.proposal!,
      beneficiaryAccount: " ｃａ-ｄｅｍｏ-００１-００４２ ",
    })
    expect(fullWidth.beneficiaryAccount).toBe("CA-DEMO-001-0042")
    expect(
      accountChanged({
        ...unverified,
        proposal: fullWidth,
        vendor: { ...unverified.vendor!, account: " ca-demo-001-0042 " },
      }),
    ).toBe(false)
    expect(tenantOrganizationName("maple-ridge")).toBe("Maple Ridge Construction")
    expect(tenantOrganizationName("cedar-builders")).toBe("Cedar Builders")
  })
  it("detects any single-field mutation across all 11 bound paymentHash inputs and keeps proposalSchema idempotent (PBT)", async () => {
    const seed = Number(process.env.PBT_SEED ?? "20261222")
    const idChars = "abcdefghijklmnopqrstuvwxyz0123456789-"
    const safeToken = (minLength: number, maxLength: number) =>
      fc
        .array(fc.constantFrom(...idChars.split("")), { minLength, maxLength })
        .map((chars) => chars.join(""))

    await fc.assert(
      fc.property(
        safeToken(3, 20),
        safeToken(4, 24),
        fc.integer({ min: 0, max: 10_000 }),
        safeToken(8, 32),
        safeToken(3, 20),
        fc.integer({ min: 1, max: 10_000 }),
        safeToken(2, 20),
        fc.integer({ min: 1, max: 100_000_000 }),
        safeToken(6, 24),
        fc.integer({ min: 1, max: 10_000 }),
        (
          tenant,
          invId,
          revision,
          sourceHash,
          vendorId,
          vendorRevision,
          invoiceNumber,
          amountCents,
          account,
          policyRevision,
        ) => {
          const base = invoice()
          base.tenant = tenant
          base._id = invId
          base.revision = revision
          base.sourceHash = sourceHash
          base.policyRevision = policyRevision
          base.vendor = { ...base.vendor!, _id: vendorId, tenant, revision: vendorRevision }
          base.proposal = proposalSchema.parse({
            vendorId,
            invoiceNumber,
            amountCents,
            currency: "CAD",
            beneficiaryAccount: account,
            reason: "Property check",
          })
          const original = paymentHash(base)

          const mutations: Invoice[] = [
            { ...base, tenant: `${tenant}x` },
            { ...base, _id: `${invId}x` },
            { ...base, revision: revision + 1 },
            { ...base, sourceHash: `${sourceHash}x` },
            { ...base, proposal: { ...base.proposal, vendorId: `${vendorId}x` } },
            { ...base, vendor: { ...base.vendor, revision: vendorRevision + 1 } },
            {
              ...base,
              proposal: { ...base.proposal, invoiceNumber: `${base.proposal.invoiceNumber}X` },
            },
            {
              ...base,
              proposal: {
                ...base.proposal,
                amountCents: amountCents < 100_000_000 ? amountCents + 1 : amountCents - 1,
              },
            },
            {
              ...base,
              proposal: {
                ...base.proposal,
                beneficiaryAccount: `${base.proposal.beneficiaryAccount}X`,
              },
            },
            { ...base, policyRevision: policyRevision + 1 },
          ]
          for (const candidate of mutations) {
            expect(paymentHash(candidate)).not.toBe(original)
          }
          // Currency is always CAD, so pin the exact 11-tuple instead of mutating slot 9:
          const expected = digest([
            base.tenant,
            base._id,
            base.revision,
            base.sourceHash,
            base.proposal.vendorId,
            base.vendor.revision,
            base.proposal.invoiceNumber,
            base.proposal.amountCents,
            "CAD",
            base.proposal.beneficiaryAccount,
            base.policyRevision,
          ])
          expect(original).toBe(expected)

          // Idempotence of proposalSchema normalization (including full-width ASCII variants):
          const messy = {
            vendorId,
            invoiceNumber: `  ${toFullWidth(invoiceNumber)}  `,
            amountCents,
            currency: "CAD" as const,
            beneficiaryAccount: ` ${toFullWidth(account)} `,
            reason: "  Property check  ",
          }
          const once = proposalSchema.parse(messy)
          const twice = proposalSchema.parse(once)
          expect(twice).toEqual(once)
        },
      ),
      { seed, numRuns: 150 },
    )
  })
})
