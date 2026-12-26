import { useEffect, useState } from "react"
import { useApolloClient, useMutation, useQuery } from "@apollo/client/react"
import { Button } from "react-aria-components"
import { LogOut, TriangleAlert, X } from "lucide-react"
import { Brand } from "./brand.tsx"
import { ComposeView } from "./compose-view.tsx"
import { getFragmentData } from "./graphql/generated/fragment-masking"
import {
  InvoiceDocument,
  InvoiceViewFragmentDoc,
  RunAgentDocument,
  SubmitDocument,
  WorkspaceDocument,
} from "./graphql/generated/graphql"
import { InvoiceDetail } from "./invoice-detail.tsx"
import { InvoiceSidebar } from "./invoice-sidebar.tsx"
import { selectInvoice, useSelectedInvoice } from "./invoice-url.ts"

export function Workspace({
  person,
  signOut,
}: {
  person: { id: string; role: string; organization: string }
  signOut: () => Promise<void>
}) {
  const apollo = useApolloClient()
  const query = useQuery(WorkspaceDocument)
  const queue = query.data?.invoices
  const requestedId = useSelectedInvoice()
  const selectedId = requestedId ?? queue?.items[0]?.id ?? null
  const detail = useQuery(InvoiceDocument, {
    variables: { id: selectedId ?? "" },
    skip: !selectedId,
    fetchPolicy: "cache-and-network",
  })
  const invoice = detail.data
    ? getFragmentData(InvoiceViewFragmentDoc, detail.data.invoice)
    : undefined
  const [compose, setCompose] = useState(false)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const [submit] = useMutation(SubmitDocument)
  const [runAgent] = useMutation(RunAgentDocument)
  const operator = person.role === "operator"
  useEffect(() => setCompose(false), [requestedId])
  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label)
    setError("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : "The action could not be completed")
    } finally {
      try {
        await apollo.refetchQueries({ include: [WorkspaceDocument, InvoiceDocument] })
      } catch {
        // Apollo exposes the refresh failure through each query's error; the action's result stands.
      } finally {
        setBusy("")
      }
    }
  }
  async function leave() {
    setError("")
    try {
      await signOut()
    } catch {
      setError("Sign-out could not be completed. Try again")
    }
  }
  async function processEmail(email: string) {
    await act("Reading email and checking supplier…", async () => {
      const result = await submit({ variables: { email, idempotencyKey: crypto.randomUUID() } })
      const item = result.data?.submitInvoiceEmail
      if (!item) throw new Error("Invoice was not created")
      const added = getFragmentData(InvoiceViewFragmentDoc, item)
      selectInvoice(added.id)
      await runAgent({ variables: { invoiceId: added.id, expectedRevision: added.revision } })
    })
  }
  const composing = compose || (queue && !selectedId)
  const nextCursor = queue?.nextCursor
  return (
    <div className="app-shell">
      <header className="app-header">
        <Brand />
        <div className="organization">
          {person.organization}
          <span>Invoice desk</span>
        </div>
        <div className="identity">
          <span className="avatar">{operator ? "OP" : "AP"}</span>
          <span title={person.id}>{operator ? "Finance operator" : "Payment approver"}</span>
          <Button className="icon-button" aria-label="Sign out" onPress={() => void leave()}>
            <LogOut size={17} />
          </Button>
        </div>
      </header>
      <div className="workspace">
        <InvoiceSidebar
          invoices={queue?.items ?? []}
          totalCount={queue?.totalCount ?? 0}
          awaitingReviewCount={queue?.awaitingReviewCount ?? 0}
          selectedId={composing ? null : selectedId}
          operator={operator}
          isBusy={!!busy}
          onCompose={() => {
            setCompose(true)
            setError("")
          }}
          onSelect={(id) => {
            selectInvoice(id)
            setCompose(false)
            setError("")
          }}
          onLoadMore={
            nextCursor
              ? () =>
                  void query
                    .fetchMore({ variables: { after: nextCursor } })
                    .catch(() => setError("More invoices could not be loaded. Try again"))
              : undefined
          }
        />
        <main className="work-area">
          {query.error && (
            <div className="error" role="alert">
              {query.error.message}
            </div>
          )}
          {!compose && detail.error && (
            <div className="error" role="alert">
              {detail.error.message}
              {requestedId && (
                <Button className="text-button" onPress={() => selectInvoice(null)}>
                  Open the latest invoice
                </Button>
              )}
            </div>
          )}
          {error && (
            <div className="error" role="alert">
              <TriangleAlert size={16} />
              {error}
              <Button
                className="icon-button"
                aria-label="Dismiss error"
                onPress={() => setError("")}
              >
                <X size={15} />
              </Button>
            </div>
          )}
          {busy && (
            <div className="working" role="status">
              <span className="spinner" />
              {busy}
            </div>
          )}
          {composing ? (
            <ComposeView
              operator={operator}
              isBusy={!!busy}
              onProcess={(email) => void processEmail(email)}
              onRefresh={() => void act("Refreshing the queue…", async () => {})}
            />
          ) : invoice ? (
            <InvoiceDetail
              key={`${invoice.id}:${invoice.revision}:${invoice.status}`}
              invoice={invoice}
              person={person}
              isBusy={!!busy}
              act={act}
            />
          ) : (
            (query.loading || detail.loading) && <p role="status">Opening the invoice…</p>
          )}
        </main>
      </div>
      <footer className="app-footer">
        <span>
          <span className="small-dot" />
          Atlas-backed decision records
        </span>
        <span>Synthetic data / Simulated payments / No real funds moved</span>
      </footer>
    </div>
  )
}
