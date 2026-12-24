import { readFileSync } from "node:fs"
import { describe, expect, it } from "vite-plus/test"
import type { Role } from "../src/model.ts"
import { parseCadCents } from "../src/money.ts"
import {
  invoiceStatuses,
  nextStatus,
  noFacts,
  workflowActions,
  workflowFactNames,
} from "../src/workflow.ts"

const lines = readFileSync(new URL("../../../proofs/vectors.txt", import.meta.url), "utf8")
  .trimEnd()
  .split("\n")
const roles: Role[] = ["operator", "approver", "agent"]
const combinations = 2 ** workflowFactNames.length

describe("vectors from the verified Lean model", () => {
  it("agrees on every status, action, role, and combination of facts", () => {
    const allowed = new Map(
      lines
        .filter((line) => line.startsWith("workflow "))
        .map((line) => {
          const [, action, role, status, outcomes] = line.split(" ")
          return [`${action} ${role} ${status}`, outcomes]
        }),
    )
    let matched = 0
    for (const action of workflowActions)
      for (const role of roles)
        for (const status of invoiceStatuses) {
          let outcomes = ""
          for (let bits = 0; bits < combinations; bits++) {
            const facts = { ...noFacts }
            for (const [bit, name] of workflowFactNames.entries())
              facts[name] = (bits & (1 << bit)) !== 0
            const next = nextStatus(status, action, role, facts)
            outcomes += next ? String.fromCharCode(97 + invoiceStatuses.indexOf(next)) : "."
          }
          const key = `${action} ${role} ${status}`
          if (allowed.has(key)) matched++
          expect(outcomes, key).toBe(allowed.get(key) ?? ".".repeat(combinations))
        }
    expect(matched).toBe(allowed.size)
    expect(matched).toBeGreaterThan(0)
  })

  it("agrees on every short amount and on the limits", () => {
    const expected = new Map(
      lines
        .filter((line) => line.startsWith("money "))
        .map((line) => {
          const [points = "", cents] = line.slice("money ".length).split(" = ")
          const text = String.fromCodePoint(...points.split(" ").map(Number))
          return [text, cents === "null" ? null : Number(cents)]
        }),
    )
    let words = [""]
    for (let length = 0; length <= 5; length++) {
      for (const word of words)
        expect(parseCadCents(word), JSON.stringify(word)).toBe(expected.get(word) ?? null)
      words = words.flatMap((word) => ["0", "7", ".", " ", "e"].map((char) => char + word))
    }
    for (const [text, cents] of expected)
      expect(parseCadCents(text), JSON.stringify(text)).toBe(cents)
  })
})
