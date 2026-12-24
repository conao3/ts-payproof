import { useSyncExternalStore } from "react"

const PARAMETER = "invoice"
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  window.addEventListener("popstate", listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener("popstate", listener)
  }
}
const read = () => new URLSearchParams(window.location.search).get(PARAMETER) || null

/** Select an invoice in the URL. Null returns to the default selection, which has no parameter. */
export function selectInvoice(id: string | null) {
  if (id === read()) return
  const url = new URL(window.location.href)
  if (id) url.searchParams.set(PARAMETER, id)
  else url.searchParams.delete(PARAMETER)
  window.history.pushState(null, "", url)
  for (const listener of listeners) listener()
}

export const useSelectedInvoice = () => useSyncExternalStore(subscribe, read)
