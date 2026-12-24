import { execFileSync } from "node:child_process"
import * as fc from "fast-check"
import { expect, it } from "vite-plus/test"
import { parseCadCents } from "../../packages/core/src/money.ts"

/** Runs the verified parser. `nix develop .#proofs` provides the executable. */
function oracle(inputs: string[]): (number | null)[] {
  const lines = inputs.map((input) =>
    Array.from(input)
      .map((char) => char.codePointAt(0))
      .join(" "),
  )
  const output = execFileSync("payproof-oracle", ["money"], {
    input: lines.join("\n") + "\n",
    encoding: "utf8",
  })
  return output
    .trimEnd()
    .split("\n")
    .map((line) => (line === "null" ? null : Number(line)))
}

const digits = fc.string({ unit: fc.nat({ max: 9 }).map(String), maxLength: 9 })
const space = fc.string({
  unit: fc.constantFrom(" ", "\t", "\u00a0", "\ufeff", "\u0085"),
  maxLength: 2,
})
const amount = fc
  .tuple(space, digits, fc.constantFrom("", ".", ","), digits, space)
  .map((parts) => parts.join(""))
const input = fc.oneof(
  { weight: 4, arbitrary: amount },
  fc.string({ unit: "binary", maxLength: 12 }),
)

it("parses amounts exactly like the verified Lean parser (differential PBT)", async () => {
  await fc.assert(
    fc.property(fc.array(input, { minLength: 200, maxLength: 400 }), (inputs) => {
      expect(inputs.map(parseCadCents)).toEqual(oracle(inputs))
    }),
    { seed: Number(process.env.PBT_SEED ?? "20261222"), numRuns: 50 },
  )
})
