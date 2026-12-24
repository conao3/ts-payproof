/** Split an account into the span that differs from another one and the ends they share. */
export function compareAccount(account: string, other: string) {
  const own = Array.from(account)
  const against = Array.from(other)
  const shorter = Math.min(own.length, against.length)
  let start = 0
  while (start < shorter && own[start] === against[start]) start++
  let end = 0
  while (end < shorter - start && own.at(-1 - end) === against.at(-1 - end)) end++
  const tail = own.length - end
  return {
    prefix: own.slice(0, start).join(""),
    changed: own.slice(start, tail).join(""),
    suffix: own.slice(tail).join(""),
  }
}

/** Show a complete account identifier. Never shorten it: a prefix can change on its own. */
export function Account({ account, comparedTo }: { account: string; comparedTo?: string }) {
  const { prefix, changed, suffix } = compareAccount(account, comparedTo ?? account)
  return (
    <span className="account-id">
      {prefix}
      {changed && <mark>{changed}</mark>}
      {suffix}
    </span>
  )
}
