export const MAX_LOGIN_FAILURES = 10
export const LOGIN_WINDOW_MS = 5 * 60 * 1000

/** Limit failed sign-ins per client address within this API process. */
export function createLoginLimiter() {
  const failures = new Map<string, number[]>()
  function recent(client: string): number[] {
    const cutoff = Date.now() - LOGIN_WINDOW_MS
    return (failures.get(client) ?? []).filter((at) => at > cutoff)
  }
  return {
    blocked: (client: string): boolean => recent(client).length >= MAX_LOGIN_FAILURES,
    /** Record a failure and report whether it reached the limit. */
    fail(client: string): boolean {
      for (const known of failures.keys()) if (recent(known).length === 0) failures.delete(known)
      const attempts = [...recent(client), Date.now()]
      failures.set(client, attempts)
      return attempts.length >= MAX_LOGIN_FAILURES
    },
  }
}
