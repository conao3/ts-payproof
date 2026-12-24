import { createHmac } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"
import { authenticate, equalSecret, readSession, signSession } from "../src/auth.ts"

const secret = "unit-test-only-secret-do-not-use-in-production"

afterEach(() => {
  vi.useRealTimers()
})

describe("signed session tokens and constant-time secret comparison", () => {
  it("compares secrets across differing lengths and multibyte UTF-8 strings", () => {
    expect(equalSecret("exact-secret-value-01", "exact-secret-value-01")).toBe(true)
    expect(equalSecret("exact-secret-value-01", "exact-secret-value-02")).toBe(false)
    expect(equalSecret("short", "a-much-longer-secret-string-for-comparison")).toBe(false)
    expect(equalSecret("秘密鍵-alpha-12345", "秘密鍵-alpha-12345")).toBe(true)
    expect(equalSecret("秘密鍵-alpha-12345", "秘密鍵-beta-12345")).toBe(false)
  })

  it("rejects a forged approver role and a token signed with another key", () => {
    const operator = {
      id: "maple-ridge-operator",
      tenant: "maple-ridge",
      role: "operator" as const,
      epoch: 0,
    }
    const token = signSession(operator, secret)
    expect(readSession(token, secret)).toEqual(operator)
    const [payload, signature] = token.split(".")
    const forged = JSON.parse(Buffer.from(payload!, "base64url").toString())
    forged.role = "approver"
    expect(
      readSession(
        Buffer.from(JSON.stringify(forged)).toString("base64url") + "." + signature,
        secret,
      ),
    ).toBeNull()
    expect(readSession(token, "another-secret")).toBeNull()
    expect(readSession(undefined, secret)).toBeNull()
  })

  it("rejects expired tokens after the 8-hour session window", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-11-14T12:00:00.000Z"))
    const approver = {
      id: "maple-ridge-approver",
      tenant: "maple-ridge",
      role: "approver" as const,
      epoch: 0,
    }
    const token = signSession(approver, secret)
    expect(readSession(token, secret)).toEqual(approver)
    vi.advanceTimersByTime(8 * 60 * 60 * 1000)
    expect(readSession(token, secret)).toBeNull()
  })

  it("rejects a signed token claiming the agent role", () => {
    const forgedAgent = signSession(
      { id: "maple-ridge-agent", tenant: "maple-ridge", role: "agent", epoch: 0 },
      secret,
    )
    expect(readSession(forgedAgent, secret)).toBeNull()
  })

  it("ends a signed session once the identity's session epoch advances", async () => {
    const session = { id: "o", tenant: "t", role: "operator" as const, epoch: 0 }
    const principal = {
      id: "o",
      _id: "o",
      tenant: "t",
      role: "operator" as const,
      enabled: true,
      policyRevision: 1,
      fence: 0,
    }
    const store = (sessionEpoch?: number) => ({
      principal: async () => ({ ...principal, sessionEpoch }),
    })
    await expect(authenticate(store(), session)).resolves.toEqual({
      id: "o",
      tenant: "t",
      role: "operator",
    })
    await expect(authenticate(store(1), session)).rejects.toMatchObject({ code: "UNAUTHENTICATED" })
    await expect(authenticate(store(1), { ...session, epoch: 1 })).resolves.toMatchObject({
      id: "o",
    })
  })

  it("rejects malformed delimiters and non-JSON payloads even with a matching signature", () => {
    const operator = {
      id: "maple-ridge-operator",
      tenant: "maple-ridge",
      role: "operator" as const,
      epoch: 0,
    }
    const token = signSession(operator, secret)
    expect(readSession("", secret)).toBeNull()
    expect(readSession("missing-delimiter", secret)).toBeNull()
    expect(readSession(`${token}.extra`, secret)).toBeNull()
    expect(readSession(".signature-only", secret)).toBeNull()
    expect(readSession("payload-only.", secret)).toBeNull()

    const badPayload = Buffer.from("{not-valid-json", "utf8").toString("base64url")
    const validSig = createHmac("sha256", secret).update(badPayload).digest("base64url")
    expect(readSession(`${badPayload}.${validSig}`, secret)).toBeNull()
  })
})
