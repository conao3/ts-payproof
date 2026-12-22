import { afterEach, describe, expect, it } from "vite-plus/test"
import { readConfig } from "../src/config.ts"

const originalEnv = { ...process.env }

function validEnv(): Record<string, string> {
  return {
    MONGODB_URI: "mongodb+srv://app-user:secret@cluster0.example.mongodb.net/",
    MONGODB_DB: "payproof_prod",
    LLM_BASE_URL: "https://llm.example.test/v1",
    LLM_API_KEY: "sk-test-distinct-provider-key",
    LLM_MODEL: "gpt-4.1-mini",
    MOCK_PAYMENT_API_URL: "http://127.0.0.1:4101/api/graphql",
    PAYMENT_API_KEY: "payment-secret-key-at-least-32-random-chars-01",
    SESSION_SIGNING_KEY: "session-signing-key-at-least-32-random-chars-02",
    OPERATOR_ACCESS_KEY: "operator-private-key-03",
    APPROVER_ACCESS_KEY: "approver-private-key-04",
    APP_ORIGIN: "http://127.0.0.1:5173",
  }
}

function applyEnv(overrides: Record<string, string | undefined> = {}) {
  process.env = { ...validEnv(), ...overrides }
}

afterEach(() => {
  process.env = { ...originalEnv }
})

describe("API configuration validation", () => {
  it("parses a complete valid environment with distinct keys", () => {
    applyEnv()
    const config = readConfig()
    expect(config.MONGODB_DB).toBe("payproof_prod")
    expect(config.OPERATOR_ACCESS_KEY).not.toBe(config.APPROVER_ACCESS_KEY)
  })

  it("rejects short secrets and malformed URLs or database names", () => {
    applyEnv({ PAYMENT_API_KEY: "short-payment-key" })
    expect(() => readConfig()).toThrow()

    applyEnv({ SESSION_SIGNING_KEY: "short-signing-key" })
    expect(() => readConfig()).toThrow()

    applyEnv({ OPERATOR_ACCESS_KEY: "too-short" })
    expect(() => readConfig()).toThrow()

    applyEnv({ APPROVER_ACCESS_KEY: "too-short" })
    expect(() => readConfig()).toThrow()

    applyEnv({ MONGODB_DB: "invalid/db name" })
    expect(() => readConfig()).toThrow()

    applyEnv({ APP_ORIGIN: "not-a-valid-url" })
    expect(() => readConfig()).toThrow()
  })

  it("rejects identical operator and approver access keys", () => {
    applyEnv({
      OPERATOR_ACCESS_KEY: "shared-human-access-key-01",
      APPROVER_ACCESS_KEY: "shared-human-access-key-01",
    })
    expect(() => readConfig()).toThrow("must differ")
  })
})
