// @vitest-environment happy-dom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"
import { VoicePanel, recordingFilename } from "../src/voice-panel.tsx"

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

const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms))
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

  it("gives a new recording its full 20 seconds after an earlier one ends by itself", async () => {
    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      Response.json({ transcription: true, speech: false, message: null }),
    )
    const recorders: FakeMediaRecorder[] = []
    class FakeMediaRecorder {
      static isTypeSupported() {
        return true
      }
      state: "inactive" | "recording" = "inactive"
      mimeType = "audio/webm"
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      constructor() {
        recorders.push(this)
      }
      start() {
        this.state = "recording"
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
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const record = async () => {
        const start = Array.from(container.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes("Record question"),
        )!
        await act(async () => start.click())
        await flush()
      }
      await act(async () => {
        root!.render(<VoicePanel invoiceId="00000000-0000-4000-8000-000000000001" />)
      })
      await flush()

      await record()
      await advance(3_000)
      await act(async () => recorders[0]!.stop())
      await advance(5_000)
      await record()
      expect(recorders).toHaveLength(2)
      await advance(15_000)
      expect(recorders[1]!.state).toBe("recording")
      await advance(6_000)
      expect(recorders[1]!.state).toBe("inactive")
    } finally {
      vi.useRealTimers()
    }
  })
})
