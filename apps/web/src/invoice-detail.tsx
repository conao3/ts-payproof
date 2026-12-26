import { useEffect, useState } from "react"
import { useMutation } from "@apollo/client/react"
import {
  Button,
  Checkbox,
  Disclosure,
  DisclosurePanel,
  FieldError,
  Input,
  Label,
  TextArea,
  TextField,
} from "react-aria-components"
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  FileText,
  Phone,
  ShieldCheck,
} from "lucide-react"
import { accountSchema } from "../../../packages/core/src/model.ts"
import { parseCadCents } from "../../../packages/core/src/money.ts"
import { Account } from "./account.tsx"
import { AuditTimeline } from "./audit-timeline.tsx"
import { money, time } from "./format.ts"
import {
  ApproveDocument,
  CancelDocument,
  CloseDispatchDocument,
  DispatchDocument,
  ReviseDocument,
  RunAgentDocument,
  VerifyDocument,
  type InvoiceViewFragment,
} from "./graphql/generated/graphql"
import { StatusBanner } from "./status-banner.tsx"
import { VoicePanel } from "./voice-panel.tsx"

const AMENDABLE = ["awaiting_verification", "awaiting_approval", "approved"]
const CANCELLABLE = ["received", "extraction_failed", ...AMENDABLE]

export type Act = (label: string, fn: () => Promise<unknown>) => Promise<void>

/** Whether an abandoned extraction can be retried now. Turns true when its lease expires. */
function useLeaseExpired(retryAt: string | null | undefined): boolean {
  const [now, setNow] = useState(Date.now)
  const expiry = retryAt ? Date.parse(retryAt) : null
  useEffect(() => {
    if (expiry === null) return undefined
    // A timer can fire slightly early, so never record a time before the expiry it waited for.
    const timer = setTimeout(
      () => setNow(Math.max(Date.now(), expiry)),
      Math.max(expiry - Date.now(), 0),
    )
    return () => clearTimeout(timer)
  }, [expiry])
  return expiry !== null && expiry <= now
}

/** Render with a key of ID, revision, and status so that drafts never outlive what they describe. */
export function InvoiceDetail({
  invoice,
  person,
  isBusy,
  act,
}: {
  invoice: InvoiceViewFragment
  person: { id: string; role: string }
  isBusy: boolean
  act: Act
}) {
  const [runAgent] = useMutation(RunAgentDocument)
  const [verify] = useMutation(VerifyDocument)
  const [approve] = useMutation(ApproveDocument)
  const [dispatch] = useMutation(DispatchDocument)
  const [closeDispatch] = useMutation(CloseDispatchDocument)
  const [cancel] = useMutation(CancelDocument)
  const [revise] = useMutation(ReviseDocument)
  const [evidence, setEvidence] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [edit, setEdit] = useState(false)
  const [editAmount, setEditAmount] = useState("")
  const [editAccount, setEditAccount] = useState("")
  const leaseExpired = useLeaseExpired(invoice.extractionRetryAt)
  const amendmentCents = parseCadCents(editAmount)
  const parsedAccount = accountSchema.safeParse(editAccount)
  const normalizedEditAccount = parsedAccount.success ? parsedAccount.data : null
  const canSaveAmendment = Boolean(
    invoice.proposal &&
    (invoice.resyncRequired ||
      amendmentCents !== invoice.proposal.amountCents ||
      normalizedEditAccount !== invoice.proposal.beneficiaryAccount),
  )
  const operator = person.role === "operator"
  const needsOtherApprover = invoice.accountChanged && invoice.verification?.actorId === person.id
  const canApprove = !operator && invoice.status === "awaiting_approval" && !needsOtherApprover
  const canExtract = ["received", "extraction_failed"].includes(invoice.status) || leaseExpired
  const vars = { invoiceId: invoice.id, expectedRevision: invoice.revision }
  return (
    <>
      <div className="invoice-heading">
        <div>
          <div className="section-kicker">
            <FileText size={16} />
            {invoice.proposal?.invoiceNumber ?? "INVOICE REVIEW"}
          </div>
          <h1>{invoice.vendor?.name ?? "New invoice"}</h1>
          <p className="invoice-date">
            Received{" "}
            {new Intl.DateTimeFormat("en-CA", {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(new Date(invoice.createdAt))}
          </p>
        </div>
        <div className="invoice-total">
          {invoice.proposal ? money(invoice.proposal.amountCents) : "-"}
          <span>Canadian dollars</span>
        </div>
      </div>
      <StatusBanner invoice={invoice} />
      {invoice.error && <p className="error">{invoice.error}</p>}
      {invoice.proposal && (
        <section className="payment-details">
          <div className="section-title">
            <h2>Payment details</h2>
            <span>Revision {invoice.revision}</span>
          </div>
          <div className="detail-grid">
            <div>
              <span className="field-label">SAVED SUPPLIER ACCOUNT</span>
              <p className="account">
                {invoice.vendor ? (
                  <Account
                    account={invoice.vendor.account}
                    comparedTo={invoice.proposal.beneficiaryAccount}
                  />
                ) : (
                  "-"
                )}
              </p>
              <span className="subtle">From your supplier record</span>
            </div>
            <div className={invoice.accountChanged ? "changed-account" : ""}>
              <span className="field-label">REQUESTED DESTINATION</span>
              <p className="account">
                <Account
                  account={invoice.proposal.beneficiaryAccount}
                  comparedTo={invoice.vendor?.account}
                />
                {invoice.accountChanged ? (
                  <span className="change-label">Changed</span>
                ) : (
                  <CheckCircle2 size={17} />
                )}
              </p>
              <span className="subtle">
                {invoice.accountChanged
                  ? "This invoice requests a different account"
                  : "Matches saved supplier account"}
              </span>
            </div>
          </div>
          <Disclosure className="disclosure">
            <Button slot="trigger" className="disclosure-trigger">
              View source email <ChevronDown size={15} />
            </Button>
            <DisclosurePanel>
              <pre className="source-email">{invoice.sourceEmail}</pre>
              <p className="agent-reason">
                Agent’s extracted explanation: {invoice.proposal.reason}
              </p>
            </DisclosurePanel>
          </Disclosure>
        </section>
      )}
      {invoice.vendor && (
        <section className="verification-section">
          <div className="section-title">
            <h2>Independent verification</h2>
            {invoice.verification && (
              <span className="verified">
                <Check size={14} />
                Recorded
              </span>
            )}
          </div>
          <div className="saved-contact">
            <span className="contact-icon">
              <Phone size={20} />
            </span>
            <div>
              <strong>{invoice.vendor.contactName}</strong>
              <p>{invoice.vendor.contactPhone}</p>
              <span>Saved supplier contact / not from the invoice</span>
            </div>
          </div>
          {invoice.verification ? (
            <div className="verification-record">
              <p>{invoice.verification.evidence}</p>
              <span>
                Recorded by {invoice.verification.actorId} at {time(invoice.verification.at)}
              </span>
            </div>
          ) : invoice.accountChanged && invoice.status === "awaiting_verification" ? (
            operator ? (
              <p className="instruction">
                Ask your payment approver to contact this saved supplier and record the result. The
                agent cannot verify its own request.
              </p>
            ) : (
              <div className="verify-form">
                <TextField value={evidence} onChange={setEvidence}>
                  <Label>What did you independently confirm?</Label>
                  <TextArea
                    rows={3}
                    placeholder="Record the call or independent check, including the invoice, amount and destination confirmed…"
                  />
                </TextField>
                <Checkbox className="checkbox" isSelected={confirmed} onChange={setConfirmed}>
                  <span className="checkbox-box">
                    <Check size={12} />
                  </span>
                  I used the saved contact above, not details supplied in the email.
                </Checkbox>
                <Button
                  className="secondary"
                  isDisabled={isBusy || !confirmed || evidence.trim().length < 15}
                  onPress={() =>
                    void act("Recording independent verification…", () =>
                      verify({
                        variables: {
                          ...vars,
                          contactRef: invoice.vendor!.contactRef,
                          evidence,
                        },
                      }),
                    )
                  }
                >
                  Record verification <Check size={15} />
                </Button>
              </div>
            )
          ) : (
            <p className="instruction">
              {invoice.accountChanged
                ? "Review the recorded evidence before approving."
                : "The requested account matches the saved record. Human approval is still required."}
            </p>
          )}
        </section>
      )}
      {invoice.payment && (
        <section className="receipt">
          <CheckCircle2 size={23} />
          <div>
            <h2>Simulated payment confirmed</h2>
            <p>
              {money(invoice.payment.amountCents)} to{" "}
              <Account account={invoice.payment.beneficiaryAccount} />
            </p>
            <code>{invoice.payment.receipt}</code>
            <p className="subtle">
              Ledger response checked against the approved payment. No real money moved.
            </p>
          </div>
        </section>
      )}
      {invoice.resyncRequired && (
        <p className="instruction" role="status">
          The saved supplier or policy changed after this proposal.{" "}
          {operator
            ? "Save an amendment to load the current record, then have it reviewed again."
            : "Ask your operator to save an amendment before you review it."}
        </p>
      )}
      {invoice.proposal && ["awaiting_approval", "approved"].includes(invoice.status) && (
        <dl className="approval-target" aria-label="Exact payment to approve">
          <div>
            <dt>Amount</dt>
            <dd>{money(invoice.proposal.amountCents)}</dd>
          </div>
          <div>
            <dt>Pay to</dt>
            <dd>
              <Account
                account={invoice.proposal.beneficiaryAccount}
                comparedTo={invoice.vendor?.account}
              />
            </dd>
          </div>
          {invoice.accountChanged && invoice.vendor && (
            <div>
              <dt>Saved account</dt>
              <dd>
                <Account
                  account={invoice.vendor.account}
                  comparedTo={invoice.proposal.beneficiaryAccount}
                />
              </dd>
            </div>
          )}
        </dl>
      )}
      <section className="actions">
        <div>
          {invoice.approval && (
            <span className="approval-summary">
              <ShieldCheck size={17} />
              Approval is bound to this amount and destination.
            </span>
          )}
          {!operator && invoice.status === "awaiting_approval" && (
            <p>
              {needsOtherApprover
                ? "You verified this account change. A different approver must approve it."
                : "Approve only the details shown above."}
            </p>
          )}
          {operator && invoice.status === "awaiting_approval" && (
            <p>Ready for your payment approver.</p>
          )}
        </div>
        <div className="action-buttons">
          {operator && canExtract && (
            <Button
              className="primary"
              isDisabled={isBusy}
              onPress={() =>
                void act("Reading email and checking supplier…", () =>
                  runAgent({ variables: vars }),
                )
              }
            >
              Run invoice agent <ArrowRight size={16} />
            </Button>
          )}
          {canApprove && invoice.paymentHash && (
            <Button
              className="primary"
              isDisabled={isBusy}
              onPress={() =>
                void act("Checking approval…", () =>
                  approve({ variables: { ...vars, payloadHash: invoice.paymentHash! } }),
                )
              }
            >
              Approve this payment <ShieldCheck size={16} />
            </Button>
          )}
          {operator && ["approved", "dispatching"].includes(invoice.status) && (
            <Button
              className="primary"
              isDisabled={isBusy}
              onPress={() =>
                void act("Executing authorized payment and verifying ledger…", () =>
                  dispatch({ variables: vars }),
                )
              }
            >
              {invoice.status === "dispatching" ? "Verify payment result" : "Run payment agent"}
              <ArrowRight size={16} />
            </Button>
          )}
          {!operator && invoice.status === "dispatching" && (
            <Button
              className="secondary"
              isDisabled={isBusy}
              onPress={() =>
                void act("Checking the ledger and voiding the operation…", () =>
                  closeDispatch({ variables: vars }),
                )
              }
            >
              Close if unpaid
            </Button>
          )}
          {CANCELLABLE.includes(invoice.status) && (
            <Button
              className="quiet-button"
              isDisabled={isBusy}
              onPress={() => void act("Stopping payment…", () => cancel({ variables: vars }))}
            >
              Cancel invoice
            </Button>
          )}
        </div>
      </section>
      {operator && invoice.proposal && AMENDABLE.includes(invoice.status) && (
        <Disclosure
          className="disclosure amend-disclosure"
          isExpanded={edit}
          onExpandedChange={(open) => {
            setEdit(open)
            if (open && invoice.proposal) {
              setEditAmount((invoice.proposal.amountCents / 100).toFixed(2))
              setEditAccount(invoice.proposal.beneficiaryAccount)
            }
          }}
        >
          <Button slot="trigger" className="disclosure-trigger">
            Amend payment details <ChevronDown size={15} />
          </Button>
          <DisclosurePanel>
            <p className="instruction">
              An amendment invalidates any previous verification and approval.
            </p>
            <div className="amend-fields">
              <TextField
                value={editAmount}
                onChange={setEditAmount}
                isInvalid={editAmount !== "" && amendmentCents === null}
              >
                <Label>Amount (CAD)</Label>
                <Input inputMode="decimal" />
                <FieldError>Enter 0.01 to 1000000.00 with up to two decimal places.</FieldError>
              </TextField>
              <TextField
                value={editAccount}
                onChange={setEditAccount}
                isInvalid={editAccount !== "" && normalizedEditAccount === null}
              >
                <Label>Destination account</Label>
                <Input />
                <FieldError>Enter a valid destination account of 6 to 100 characters.</FieldError>
              </TextField>
              <Button
                className="secondary"
                isDisabled={
                  isBusy ||
                  amendmentCents === null ||
                  normalizedEditAccount === null ||
                  !canSaveAmendment
                }
                onPress={() =>
                  amendmentCents !== null &&
                  normalizedEditAccount !== null &&
                  void act("Saving amendment and invalidating previous approval…", () =>
                    revise({
                      variables: {
                        ...vars,
                        amountCents: amendmentCents,
                        beneficiaryAccount: normalizedEditAccount,
                      },
                    }),
                  )
                }
              >
                Save amendment
              </Button>
            </div>
          </DisclosurePanel>
        </Disclosure>
      )}
      {invoice.status === "extracting" && !leaseExpired && invoice.extractionRetryAt && (
        <p className="instruction">
          If the agent stops responding, the operator can run it again at{" "}
          {time(invoice.extractionRetryAt)}.
        </p>
      )}
      <VoicePanel invoiceId={invoice.id} />
      <AuditTimeline events={invoice.events} auditChain={invoice.auditChain} />
    </>
  )
}
