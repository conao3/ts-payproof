import * as fc from "fast-check"
import { describe, expect, it } from "vite-plus/test"
import { MAX_PAYMENT_CENTS, parseCadCents } from "../src/money.ts"

const PBT_SEED = Number(process.env.PBT_SEED ?? "20261222")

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

  it("satisfies exact decimal round-trip across arbitrary valid cent amounts (PBT)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: MAX_PAYMENT_CENTS }),
        fc.nat({ max: 4 }),
        fc.nat({ max: 3 }),
        (cents, leadingZeros, spaces) => {
          const pad = " ".repeat(spaces)
          const formatted = "0".repeat(leadingZeros) + (cents / 100).toFixed(2)
          expect(parseCadCents(`${pad}${formatted}${pad}`)).toBe(cents)
          if (cents % 100 === 0) {
            expect(parseCadCents(`${pad}${cents / 100}${pad}`)).toBe(cents)
          } else if (cents % 10 === 0) {
            expect(parseCadCents(`${pad}${(cents / 100).toFixed(1)}${pad}`)).toBe(cents)
          }
        },
      ),
      { seed: PBT_SEED, numRuns: 250 },
    )
  })

  it("rejects fractional cents with 3+ decimals, non-positive values, and overflow amounts (PBT)", async () => {
    const digitChar = fc.constantFrom("0", "1", "2", "3", "4", "5", "6", "7", "8", "9")
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(digitChar, { minLength: 3, maxLength: 6 }).map((chars) => chars.join("")),
        (dollars, decimals) => {
          expect(parseCadCents(`${dollars}.${decimals}`)).toBeNull()
        },
      ),
      { seed: PBT_SEED, numRuns: 200 },
    )

    await fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_PAYMENT_CENTS }), (cents) => {
        expect(parseCadCents(`-${(cents / 100).toFixed(2)}`)).toBeNull()
        expect(parseCadCents(`${cents}e0`)).toBeNull()
      }),
      { seed: PBT_SEED, numRuns: 200 },
    )

    await fc.assert(
      fc.property(
        fc.integer({ min: MAX_PAYMENT_CENTS + 1, max: MAX_PAYMENT_CENTS * 10 }),
        (overflowCents) => {
          expect(parseCadCents((overflowCents / 100).toFixed(2))).toBeNull()
        },
      ),
      { seed: PBT_SEED, numRuns: 150 },
    )
  })
})
