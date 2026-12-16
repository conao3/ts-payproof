export const MAX_PAYMENT_CENTS = 100_000_000

/** Parse an exact decimal CAD amount; never round or accept scientific notation. */
export function parseCadCents(input: string): number | null {
  const trimmed = input.trim()
  const parts = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(trimmed)
  if (!parts) return null
  const dollars = Number(parts[1])
  if (dollars > MAX_PAYMENT_CENTS / 100) return null
  const cents = dollars * 100 + Number((parts[2] ?? "").padEnd(2, "0"))
  return cents > 0 && cents <= MAX_PAYMENT_CENTS ? cents : null
}
