import { describe, expect, it } from "vite-plus/test"
import { MAX_PAYMENT_CENTS, parseCadCents } from "../src/money.ts"

describe("CAD entry in exact cents", () => {
  it.each([
    ["0.01", 1],
    [" 0001.09 ", 109],
    ["1.2", 120],
    ["2450", 245000],
    ["1000000.00", MAX_PAYMENT_CENTS],
  ])("parses %s without rounding", (input, cents) => {
    expect(parseCadCents(input)).toBe(cents)
  })
  it.each([
    "",
    "0.00",
    "-1.20",
    "1.005",
    "0.001",
    "1e2",
    "0x10",
    "1,000.00",
    "1000000.01",
    "900719925474099100000",
  ])("refuses an invalid amount: %s", (input) => {
    expect(parseCadCents(input)).toBeNull()
  })
})
