import { createHash, timingSafeEqual } from "node:crypto"

/** Compare secrets in constant time without leaking their UTF-8 byte lengths. */
export function equalSecret(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest()
  const right = createHash("sha256").update(b, "utf8").digest()
  return timingSafeEqual(left, right)
}

export function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim()
  return /^(GENERATE_|YOUR_)/i.test(trimmed) || /YOUR_(HACKATHON_CLUSTER|PROVIDER)/i.test(trimmed)
}
