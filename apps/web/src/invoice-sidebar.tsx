import { Button } from "react-aria-components"
import { Plus, ShieldCheck } from "lucide-react"
import type { WorkspaceQuery } from "./graphql/generated/graphql"
import { money, stateName } from "./format.ts"

export function InvoiceSidebar({
  invoices,
  totalCount,
  awaitingReviewCount,
  selectedId,
  operator,
  isBusy,
  onCompose,
  onSelect,
  onLoadMore,
}: {
  invoices: WorkspaceQuery["invoices"]["items"]
  totalCount: number
  awaitingReviewCount: number
  selectedId: string | null
  operator: boolean
  isBusy: boolean
  onCompose: () => void
  onSelect: (id: string) => void
  onLoadMore: (() => void) | undefined
}) {
  return (
    <aside className="sidebar">
      <div className="sidebar-heading">
        <div>
          <span className="eyebrow">WORK QUEUE</span>
          <h2>
            Invoices <span>{totalCount}</span>
          </h2>
        </div>
        {operator && (
          <Button
            className="icon-button new-button"
            aria-label="New invoice"
            onPress={onCompose}
            isDisabled={isBusy}
          >
            <Plus size={19} />
          </Button>
        )}
      </div>
      <div className="queue-summary">
        <span className="small-dot" />
        {awaitingReviewCount} need human review
      </div>
      <div className="invoice-list">
        {invoices.map((i) => (
          <Button
            key={i.id}
            data-invoice-id={i.id}
            className={`invoice-row ${selectedId === i.id ? "selected" : ""}`}
            onPress={() => onSelect(i.id)}
          >
            <div className="row-title">
              <span>{i.vendorName ?? "New invoice"}</span>
              <span className={`row-status ${i.status}`} />
            </div>
            <div className="row-subtitle">
              <span>{i.invoiceNumber ?? "Email received"}</span>
              <span>{i.amountCents === null ? "-" : money(i.amountCents)}</span>
            </div>
            <span className={`status-text ${i.status}`}>{stateName(i.status)}</span>
          </Button>
        ))}
        {onLoadMore && (
          <Button className="secondary load-more" onPress={onLoadMore} isDisabled={isBusy}>
            Load more invoices
          </Button>
        )}
      </div>
      <div className="sidebar-footer">
        <ShieldCheck size={17} />
        <span>Every action has an owner.</span>
      </div>
    </aside>
  )
}
