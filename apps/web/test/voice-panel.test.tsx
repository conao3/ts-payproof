// @vitest-environment happy-dom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { ApolloClient, ApolloLink, InMemoryCache, Observable } from "@apollo/client"
import { ApolloProvider } from "@apollo/client/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"
import { VoicePanel, recordingFilename } from "../src/voice-panel.tsx"
import { Workspace } from "../src/main.tsx"

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root | null = null
const originalFetch = globalThis.fetch
const originalMediaRecorder = globalThis.MediaRecorder

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount()
    })
    root = null
  }
  container.remove()
  globalThis.fetch = originalFetch
  globalThis.MediaRecorder = originalMediaRecorder
  vi.restoreAllMocks()
})

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function requestHref(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
  descriptor?.set?.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
}

describe("VoicePanel error boundaries and recording guards", () => {
  it("maps MIME types to matching recording filenames including Ogg", () => {
    expect(recordingFilename("audio/ogg;codecs=opus")).toBe("question.ogg")
    expect(recordingFilename("audio/mp4")).toBe("question.mp4")
    expect(recordingFilename("audio/webm;codecs=opus")).toBe("question.webm")
  })

  it("handles non-JSON 413/502 responses and TimeoutError without leaking JSON parse crashes", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      const href = requestHref(url)
      if (href.endsWith("/api/voice/status")) {
        return Response.json({ transcription: false, speech: false, message: null })
      }
      return new Response("Payload Too Large", {
        status: 413,
        headers: { "content-type": "text/plain" },
      })
    })
    globalThis.fetch = fetchMock

    await act(async () => {
      root!.render(<VoicePanel invoiceId="00000000-0000-4000-8000-000000000001" />)
    })
    await flush()

    const input = container.querySelector("input")!
    await act(async () => {
      setInputValue(input, "Why is this payment held?")
    })
    const askButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Ask",
    )!

    await act(async () => {
      askButton.click()
    })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Audio recording exceeds the 2 MB upload limit",
    )

    fetchMock.mockImplementationOnce(
      async () =>
        new Response("<html>502 Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
    )
    await act(async () => {
      askButton.click()
    })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Voice service could not answer this question (HTTP 502)",
    )

    fetchMock.mockImplementationOnce(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    })
    await act(async () => {
      askButton.click()
    })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The voice question timed out. Ask a shorter question or try again",
    )
  })

  it("blocks empty recordings before upload and names Ogg recordings question.ogg", async () => {
    let uploadedFile: File | null = null
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const href = requestHref(url)
      if (href.endsWith("/api/voice/status")) {
        return Response.json({ transcription: true, speech: false, message: null })
      }
      if (init?.body instanceof FormData) {
        const audio = init.body.get("audio")
        if (audio instanceof File) uploadedFile = audio
      }
      return Response.json({
        question: "Why held?",
        answer: "Held for supplier bank verification.",
        invoiceId: "00000000-0000-4000-8000-000000000001",
        revision: 2,
        observedAt: "2026-11-14T15:00:00.000Z",
        evidence: [],
        audioBase64: null,
        speechError: null,
      })
    })
    globalThis.fetch = fetchMock

    let emitChunk = false
    class FakeMediaRecorder {
      static isTypeSupported(type: string) {
        return type === "audio/ogg;codecs=opus"
      }
      state: "inactive" | "recording" = "inactive"
      mimeType: string
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      constructor(_stream: MediaStream, options?: { mimeType?: string }) {
        this.mimeType = options?.mimeType ?? "audio/webm"
      }
      start() {
        this.state = "recording"
        if (emitChunk) {
          this.ondataavailable?.({
            data: new Blob([new Uint8Array([1, 2, 3])], { type: this.mimeType }),
          })
        }
      }
      stop() {
        this.state = "inactive"
        this.onstop?.()
      }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test stand-in for browser MediaRecorder API.
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    })

    await act(async () => {
      root!.render(<VoicePanel invoiceId="00000000-0000-4000-8000-000000000001" />)
    })
    await flush()

    const recordBtn = () =>
      Array.from(container.querySelectorAll("button")).find((btn) =>
        /Record question|Stop and ask/.test(btn.textContent ?? ""),
      )!

    // 1. Empty chunks -> error shown, no /api/voice/query POST
    emitChunk = false
    await act(async () => {
      recordBtn().click()
    })
    await flush()
    await act(async () => {
      recordBtn().click()
    })
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No audio was captured",
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 2. Non-empty Ogg recording -> uploads question.ogg
    emitChunk = true
    await act(async () => {
      recordBtn().click()
    })
    await flush()
    await act(async () => {
      recordBtn().click()
    })
    await flush()
    expect(uploadedFile).not.toBeNull()
    expect(uploadedFile!.name).toBe("question.ogg")
    expect(uploadedFile!.type).toBe("audio/ogg;codecs=opus")
  })
})

describe("Workspace amendment validation and actorRole audit labels", () => {
  it("formats initial cents with .toFixed(2), validates account edits, and renders actorRole labels", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      Response.json({ transcription: false, speech: false, message: null }),
    )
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

    const link = new ApolloLink(
      () =>
        new Observable((observer) => {
          observer.next({
            data: {
              invoices: [sampleInvoice],
              vendors: [sampleInvoice.vendor],
            },
          })
          observer.complete()
        }),
    )
    const testClient = new ApolloClient({ link, cache: new InMemoryCache() })

    await act(async () => {
      root!.render(
        <ApolloProvider client={testClient}>
          <Workspace
            person={{ role: "operator", organization: "Maple Ridge Construction" }}
            signOut={async () => {}}
          />
        </ApolloProvider>,
      )
    })
    await flush()

    // Check actorRole rendering without suffix guessing:
    const actors = Array.from(container.querySelectorAll(".event-actor")).map(
      (el) => el.textContent ?? "",
    )
    expect(actors[0]).toContain("Finance operator")
    expect(actors[1]).toContain("agent")
    expect(actors[2]).toContain("Payment approver")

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
