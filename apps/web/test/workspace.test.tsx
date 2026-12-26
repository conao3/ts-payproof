// @vitest-environment happy-dom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { ApolloClient, ApolloLink, Observable } from "@apollo/client"
import { ApolloProvider } from "@apollo/client/react"
import * as fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"
import { compareAccount } from "../src/account.tsx"
import { createCache } from "../src/cache.ts"
import { Workspace } from "../src/workspace.tsx"

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
const originalFetch = globalThis.fetch

beforeEach(() => {
  window.history.replaceState(null, "", "/")
  globalThis.fetch = vi.fn<typeof fetch>(async () =>
    Response.json({ transcription: false, speech: false, message: null }),
  )
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms))
function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

const sampleInvoice = {
  __typename: "Invoice",
  id: "00000000-0000-4000-8000-000000000001",
  createdAt: "2026-11-14T15:00:00.000Z",
  updatedAt: "2026-11-14T15:00:00.000Z",
  revision: 1,
  status: "awaiting_verification",
  sourceEmail: "Synthetic supplier email requesting CAD 4,800.00",
  error: null,
  paymentHash: "a".repeat(64),
  accountChanged: true,
  resyncRequired: false,
  extractionRetryAt: null,
  auditChain: {
    __typename: "AuditChain",
    status: "valid",
    sealedEvents: 3,
    brokenEventId: null,
  },
  operationId: null,
  proposal: {
    __typename: "Proposal",
    vendorId: "cedar-supply",
    invoiceNumber: "CS-1108",
    amountCents: 480000,
    currency: "CAD",
    beneficiaryAccount: "CA-DEMO-999-7719",
    reason: "Requested destination change",
  },
  vendor: {
    __typename: "Vendor",
    id: "cedar-supply",
    name: "Cedar Supply Co.",
    account: "CA-DEMO-001-0042",
    contactRef: "cedar-finance",
    contactName: "Alex Chen",
    contactPhone: "+1-416-555-0142",
    revision: 1,
  },
  verification: null,
  approval: null,
  payment: null,
  events: [
    {
      __typename: "AuditEvent",
      id: "ev-1",
      at: "2026-11-14T15:00:00.000Z",
      actor: "usr_alpha",
      actorRole: "operator",
      kind: "EMAIL_RECEIVED",
      reason: "Invoice received",
      revision: 0,
    },
    {
      __typename: "AuditEvent",
      id: "ev-2",
      at: "2026-11-14T15:00:05.000Z",
      actor: "worker_01",
      actorRole: "agent",
      kind: "BANK_CHANGE_BLOCKED",
      reason: "Destination differs",
      revision: 1,
    },
    {
      __typename: "AuditEvent",
      id: "ev-3",
      at: "2026-11-14T15:00:10.000Z",
      actor: "reviewer_9",
      actorRole: "approver",
      kind: "INDEPENDENTLY_VERIFIED",
      reason: "Verified via saved contact",
      revision: 1,
    },
  ],
}
const verification = {
  __typename: "Verification",
  actorId: "reviewer_9",
  at: "2026-11-14T15:00:10.000Z",
  contactRef: "cedar-finance",
  evidence: "Verified via saved contact",
  payloadHash: "a".repeat(64),
}
const secondId = "00000000-0000-4000-8000-000000000002"
type Sample = Omit<typeof sampleInvoice, "verification" | "extractionRetryAt" | "auditChain"> & {
  verification: typeof verification | null
  extractionRetryAt: string | null
  auditChain: Omit<typeof sampleInvoice.auditChain, "brokenEventId"> & {
    brokenEventId: string | null
  }
}

const summarize = (invoice: Sample) => ({
  __typename: "InvoiceSummary",
  id: invoice.id,
  revision: invoice.revision,
  status: invoice.status,
  vendorName: invoice.vendor.name,
  invoiceNumber: invoice.proposal.invoiceNumber,
  amountCents: invoice.proposal.amountCents,
})

/** Serve the first invoice on page one and any others on page two. */
async function render(
  invoices: Sample[],
  person = { id: "usr_alpha", role: "operator" },
  signOut = async () => {},
) {
  const link = new ApolloLink(
    (operation) =>
      new Observable((observer) => {
        const { id, after } = operation.variables
        const page = after ? invoices.slice(1) : invoices.slice(0, 1)
        observer.next({
          data:
            operation.operationName === "Workspace"
              ? {
                  invoices: {
                    __typename: "InvoicePage",
                    items: page.map(summarize),
                    nextCursor: !after && invoices.length > 1 ? "cursor" : null,
                    totalCount: invoices.length,
                    awaitingReviewCount: 1,
                  },
                }
              : operation.operationName === "RunAgent"
                ? { runInvoiceAgent: invoices[0] }
                : { invoice: invoices.find((invoice) => invoice.id === id) },
        })
        observer.complete()
      }),
  )
  await act(async () => {
    root.render(
      <ApolloProvider client={new ApolloClient({ link, cache: createCache() })}>
        <Workspace
          person={{ ...person, organization: "Maple Ridge Construction" }}
          signOut={signOut}
        />
      </ApolloProvider>,
    )
  })
  await flush()
  await flush()
}
const button = (text: string) =>
  Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes(text))
async function click(element: HTMLElement | null | undefined) {
  await act(async () => element!.click())
  await flush()
  await flush()
}

describe("Workspace", () => {
  it("shows complete accounts and marks a changed prefix that shares its last four characters", async () => {
    await render([
      {
        ...sampleInvoice,
        proposal: { ...sampleInvoice.proposal, beneficiaryAccount: "CA-EVIL-999-0042" },
      },
    ])
    const accounts = Array.from(container.querySelectorAll(".payment-details .account-id"))
    expect(accounts.map((item) => item.textContent)).toEqual([
      "CA-DEMO-001-0042",
      "CA-EVIL-999-0042",
    ])
    expect(accounts.map((item) => item.querySelector("mark")?.textContent)).toEqual([
      "DEMO-001",
      "EVIL-999",
    ])
  })

  it("splits any two accounts into a complete identifier with its differing span (PBT)", async () => {
    const text = fc.string({ unit: "binary", maxLength: 30 })
    await fc.assert(
      fc.property(text, text, (account, other) => {
        const { prefix, changed, suffix } = compareAccount(account, other)
        expect(prefix + changed + suffix).toBe(account)
        expect(other.startsWith(prefix)).toBe(true)
        expect(other.endsWith(suffix)).toBe(true)
        if (!changed && !compareAccount(other, account).changed) expect(account).toBe(other)
      }),
      { seed: Number(process.env.PBT_SEED ?? "20261222"), numRuns: 300 },
    )
  })

  it("keeps the default selection out of the URL and follows selection and Back", async () => {
    const second = {
      ...sampleInvoice,
      id: secondId,
      proposal: { ...sampleInvoice.proposal, invoiceNumber: "CS-2000" },
    }
    await render([sampleInvoice, second])
    const heading = () => container.querySelector(".invoice-heading .section-kicker")?.textContent
    expect(heading()).toBe("CS-1108")
    expect(window.location.search).toBe("")

    await click(button("Load more invoices"))
    expect(container.querySelectorAll(".invoice-row")).toHaveLength(2)
    expect(button("Load more invoices")).toBeUndefined()
    await click(container.querySelector<HTMLElement>(`[data-invoice-id="${secondId}"]`))
    expect(window.location.search).toBe(`?invoice=${secondId}`)
    expect(heading()).toBe("CS-2000")

    await act(async () => {
      window.history.replaceState(null, "", "/")
      window.dispatchEvent(new PopStateEvent("popstate"))
    })
    await flush()
    expect(heading()).toBe("CS-1108")
  })

  it("opens an invoice from the URL even when it is not on the first page", async () => {
    window.history.replaceState(null, "", `/?invoice=${secondId}`)
    await render([sampleInvoice, { ...sampleInvoice, id: secondId, revision: 7 }])
    expect(container.querySelector(".payment-details")?.textContent).toContain("Revision 7")
  })

  it.each([
    ["reviewer_9", false],
    ["reviewer_2", true],
  ])("offers approval of a verified account change to %s: %s", async (id, offered) => {
    await render([{ ...sampleInvoice, status: "awaiting_approval", verification }], {
      id,
      role: "approver",
    })
    expect(Boolean(button("Approve this payment"))).toBe(offered)
    expect(container.textContent?.includes("A different approver must approve it")).toBe(!offered)
    expect(container.querySelector(".approval-target")?.textContent).toContain("CA-DEMO-999-7719")
  })

  it("lets the operator save an unchanged amendment only when a resync is required", async () => {
    await render([{ ...sampleInvoice, resyncRequired: true }])
    await click(button("Amend payment details"))
    expect(button("Save amendment")!.hasAttribute("disabled")).toBe(false)
  })

  it("offers an abandoned extraction again only after its lease expires", async () => {
    const extracting = { ...sampleInvoice, status: "extracting" }
    await render([
      { ...extracting, extractionRetryAt: new Date(Date.now() + 60_000).toISOString() },
    ])
    expect(button("Run invoice agent")).toBeUndefined()
    await act(async () => root.unmount())
    root = createRoot(container)
    await render([{ ...extracting, extractionRetryAt: new Date(Date.now() - 1).toISOString() }])
    expect(button("Run invoice agent")).toBeDefined()
  })

  it("offers a rerun extraction again as soon as its new lease expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const extracting = (leaseMs: number) => ({
        ...sampleInvoice,
        status: "extracting",
        extractionRetryAt: new Date(Date.now() + leaseMs).toISOString(),
      })
      const invoices = [extracting(30_000)]
      await render(invoices)
      expect(button("Run invoice agent")).toBeUndefined()
      await advance(70_000)
      expect(button("Run invoice agent")).toBeDefined()

      invoices[0] = extracting(20_000)
      await click(button("Run invoice agent"))
      expect(button("Run invoice agent")).toBeUndefined()
      await advance(10_000)
      expect(button("Run invoice agent")).toBeUndefined()
      await advance(12_000)
      expect(button("Run invoice agent")).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports a failed sign-out and keeps the workspace open", async () => {
    await render([sampleInvoice], undefined, async () => {
      throw new TypeError("Failed to fetch")
    })
    await click(container.querySelector<HTMLElement>('[aria-label="Sign out"]'))
    expect(container.querySelector(".work-area > [role=alert]")?.textContent).toContain(
      "Sign-out could not be completed. Try again",
    )
    expect(container.querySelector(".invoice-heading")).not.toBeNull()
  })

  it("warns when the audit chain is broken", async () => {
    const auditChain = {
      ...sampleInvoice.auditChain,
      status: "broken",
      sealedEvents: 1,
      brokenEventId: "ev-2",
    }
    await render([{ ...sampleInvoice, auditChain }])
    expect(container.querySelector(".audit-section [role=alert]")?.textContent).toContain(
      "breaks at action 2",
    )
  })

  it("formats initial cents with .toFixed(2), validates account edits, and renders actorRole labels", async () => {
    await render([sampleInvoice])

    // Check actorRole rendering without suffix guessing:
    const actors = Array.from(container.querySelectorAll(".event-actor")).map(
      (el) => el.textContent ?? "",
    )
    expect(actors[0]).toContain("Finance operator")
    expect(actors[1]).toContain("agent")
    expect(actors[2]).toContain("Payment approver (reviewer_9)")

    // Expand "Amend payment details"
    const amendTrigger = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Amend payment details"),
    )!
    await act(async () => {
      amendTrigger.click()
    })
    await flush()

    const amendInputs = Array.from(container.querySelectorAll(".amend-fields input")).filter(
      (el): el is HTMLInputElement => el instanceof HTMLInputElement,
    )
    const amountInput = amendInputs[0]!
    const accountInput = amendInputs[1]!
    const saveBtn = Array.from(container.querySelectorAll(".amend-fields button")).find((btn) =>
      btn.textContent?.includes("Save amendment"),
    )!

    // Formatted to two decimal places and disabled when unchanged:
    expect(amountInput.value).toBe("4800.00")
    expect(accountInput.value).toBe("CA-DEMO-999-7719")
    expect(saveBtn.hasAttribute("disabled")).toBe(true)

    // Invalid short destination account shows FieldError and keeps Save disabled:
    await act(async () => {
      setInputValue(accountInput, "SHORT")
    })
    await flush()
    expect(container.textContent).toContain(
      "Enter a valid destination account of 6 to 100 characters.",
    )
    expect(saveBtn.hasAttribute("disabled")).toBe(true)

    // Valid amended amount and valid account enables Save amendment:
    await act(async () => {
      setInputValue(accountInput, "CA-DEMO-999-7719")
      setInputValue(amountInput, "4900.00")
    })
    await flush()
    expect(saveBtn.hasAttribute("disabled")).toBe(false)
  })
})
