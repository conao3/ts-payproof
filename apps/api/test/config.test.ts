import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vite-plus/test"
import { readConfig } from "../src/config.ts"
import { readPaymentConfig } from "../../mock-payment/src/index.ts"

const originalEnv = { ...process.env }

function parseDotEnv(text: string): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq > 0) entries[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return entries
}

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
    SECOND_APPROVER_ACCESS_KEY: "approver-private-key-05",
    APP_ORIGIN: "http://127.0.0.1:5173",
  }
}

afterEach(() => {
  process.env = { ...originalEnv }
})

describe("API and ledger configuration validation", () => {
  it("parses a complete valid environment with default and custom ports", () => {
    const config = readConfig(validEnv())
    expect(config.MONGODB_DB).toBe("payproof_prod")
    expect(config.API_PORT).toBe(4100)

    const custom = readConfig({ ...validEnv(), API_PORT: "5311" })
    expect(custom.API_PORT).toBe(5311)

    const payment = readPaymentConfig({
      PAYMENT_MONGODB_URI: "mongodb+srv://pay-user:secret@cluster0.example.mongodb.net/",
      PAYMENT_MONGODB_DB: "payproof_ledger",
      PAYMENT_API_KEY: "payment-secret-key-at-least-32-random-chars-01",
    })
    expect(payment.PAYMENT_PORT).toBe(4101)

    const customPayment = readPaymentConfig({
      PAYMENT_MONGODB_URI: "mongodb+srv://pay-user:secret@cluster0.example.mongodb.net/",
      PAYMENT_MONGODB_DB: "payproof_ledger",
      PAYMENT_API_KEY: "payment-secret-key-at-least-32-random-chars-01",
      PAYMENT_PORT: "5312",
    })
    expect(customPayment.PAYMENT_PORT).toBe(5312)
  })

  it("fails closed on literal .env.example placeholder values", () => {
    const root = resolve(fileURLToPath(new URL("../../../", import.meta.url)))
    const exampleEnv = parseDotEnv(readFileSync(resolve(root, ".env.example"), "utf8"))
    expect(() => readConfig(exampleEnv)).toThrow()
    expect(() =>
      readConfig({
        ...validEnv(),
        PAYMENT_API_KEY: exampleEnv.PAYMENT_API_KEY,
      }),
    ).toThrow(/placeholder/i)
    expect(() =>
      readConfig({
        ...validEnv(),
        OPERATOR_ACCESS_KEY: exampleEnv.OPERATOR_ACCESS_KEY,
      }),
    ).toThrow(/placeholder/i)
    expect(() =>
      readConfig({
        ...validEnv(),
        LLM_API_KEY: exampleEnv.LLM_API_KEY,
      }),
    ).toThrow(/placeholder/i)
    expect(() => readPaymentConfig(exampleEnv)).toThrow()
  })

  it("rejects short secrets, invalid ports, and malformed URLs or database names", () => {
    expect(() => readConfig({ ...validEnv(), PAYMENT_API_KEY: "short-payment-key" })).toThrow()
    expect(() => readConfig({ ...validEnv(), SESSION_SIGNING_KEY: "short-signing-key" })).toThrow()
    expect(() => readConfig({ ...validEnv(), OPERATOR_ACCESS_KEY: "too-short" })).toThrow()
    expect(() => readConfig({ ...validEnv(), APPROVER_ACCESS_KEY: "too-short" })).toThrow()
    expect(() => readConfig({ ...validEnv(), MONGODB_DB: "invalid/db name" })).toThrow()
    expect(() => readConfig({ ...validEnv(), APP_ORIGIN: "not-a-valid-url" })).toThrow()
    expect(() => readConfig({ ...validEnv(), API_PORT: "0" })).toThrow()
    expect(() => readConfig({ ...validEnv(), API_PORT: "65536" })).toThrow()
    expect(() => readConfig({ ...validEnv(), API_PORT: "not-a-port" })).toThrow()
    expect(() =>
      readPaymentConfig({
        PAYMENT_MONGODB_URI: "mongodb://127.0.0.1:27017",
        PAYMENT_MONGODB_DB: "bad/db",
        PAYMENT_API_KEY: "payment-secret-key-at-least-32-random-chars-01",
      }),
    ).toThrow()
  })

  it("requires all secret keys to be pairwise distinct", () => {
    const shared = "shared-secret-key-with-at-least-32-characters-long"
    expect(() =>
      readConfig({
        ...validEnv(),
        OPERATOR_ACCESS_KEY: shared,
        APPROVER_ACCESS_KEY: shared,
      }),
    ).toThrow(/must all differ/i)
    expect(() =>
      readConfig({
        ...validEnv(),
        PAYMENT_API_KEY: shared,
        SESSION_SIGNING_KEY: shared,
      }),
    ).toThrow(/must all differ/i)
    expect(() =>
      readConfig({
        ...validEnv(),
        SESSION_SIGNING_KEY: shared,
        OPERATOR_ACCESS_KEY: shared,
      }),
    ).toThrow(/must all differ/i)
    expect(() =>
      readConfig({
        ...validEnv(),
        APPROVER_ACCESS_KEY: shared,
        SECOND_APPROVER_ACCESS_KEY: shared,
      }),
    ).toThrow(/must all differ/i)
  })
})
