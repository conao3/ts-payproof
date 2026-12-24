/-!
The invoice workflow. `nextStatus` specifies `packages/core/src/workflow.ts`, and the oracle
compares the two for every status, action, role, and combination of facts.
-/

namespace Payproof

inductive Status where
  | received | extracting | awaitingVerification | awaitingApproval | approved
  | dispatching | paid | cancelled | extractionFailed | dispatchFailed
  deriving DecidableEq, Repr

inductive Action where
  | startExtraction | propose | failExtraction | verify | approve
  | revise | cancel | claimDispatch | confirmPayment | closeDispatch
  deriving DecidableEq, Repr

inductive Role where
  | operator | approver | agent
  deriving DecidableEq, Repr

structure Facts where
  accountChanged : Bool
  leaseExpired : Bool
  ownsLease : Bool
  verificationCovers : Bool
  approvalCovers : Bool
  independentApprover : Bool
  authorityCurrent : Bool
  ledgerConfirms : Bool
  ledgerVoided : Bool

/-- A changed destination needs a verification by someone other than the approver. -/
def Facts.destinationCleared (f : Facts) : Bool :=
  !f.accountChanged || (f.verificationCovers && f.independentApprover)

def Facts.review (f : Facts) : Status :=
  if f.accountChanged then .awaitingVerification else .awaitingApproval

def nextStatus (s : Status) (a : Action) (r : Role) (f : Facts) : Option Status :=
  match a, r, s with
  | .startExtraction, .operator, .received => some .extracting
  | .startExtraction, .operator, .extractionFailed => some .extracting
  | .startExtraction, .operator, .extracting => if f.leaseExpired then some .extracting else none
  | .propose, .agent, .extracting => if f.ownsLease then some f.review else none
  | .failExtraction, .agent, .extracting => if f.ownsLease then some .extractionFailed else none
  | .verify, .approver, .awaitingVerification =>
    if f.authorityCurrent then some .awaitingApproval else none
  | .approve, .approver, .awaitingApproval =>
    if f.authorityCurrent && f.destinationCleared then some .approved else none
  | .revise, .operator, .awaitingVerification => some f.review
  | .revise, .operator, .awaitingApproval => some f.review
  | .revise, .operator, .approved => some f.review
  | .cancel, .agent, _ => none
  | .cancel, _, .received => some .cancelled
  | .cancel, _, .extracting => some .cancelled
  | .cancel, _, .awaitingVerification => some .cancelled
  | .cancel, _, .awaitingApproval => some .cancelled
  | .cancel, _, .approved => some .cancelled
  | .cancel, _, .extractionFailed => some .cancelled
  | .claimDispatch, .agent, .approved =>
    if f.approvalCovers && f.authorityCurrent && f.destinationCleared then some .dispatching
    else none
  | .confirmPayment, .agent, .dispatching => if f.ledgerConfirms then some .paid else none
  | .closeDispatch, .approver, .dispatching => if f.ledgerVoided then some .dispatchFailed else none
  | _, _, _ => none

def Status.terminal : Status → Bool
  | .paid | .cancelled | .dispatchFailed => true
  | _ => false

theorem terminal_is_final (s : Status) (a : Action) (r : Role) (f : Facts)
    (h : s.terminal = true) : nextStatus s a r f = none := by
  cases s <;> simp [Status.terminal] at h <;> cases a <;> cases r <;> rfl

/-- No invoice is stuck: one human action or ledger answer can always finish it. -/
theorem every_open_status_can_finish (s : Status) (h : s.terminal = false) :
    ∃ a r f t, nextStatus s a r f = some t ∧ t.terminal = true := by
  let f : Facts := ⟨false, false, false, false, false, false, false, false, true⟩
  cases s <;> simp [Status.terminal] at h
  case dispatching => exact ⟨.closeDispatch, .approver, f, .dispatchFailed, rfl, rfl⟩
  all_goals exact ⟨.cancel, .operator, f, .cancelled, rfl, rfl⟩

/-- The agent can neither verify, approve, revise, nor cancel. -/
theorem agent_has_no_human_authority (s : Status) (f : Facts) (a : Action)
    (h : a = .verify ∨ a = .approve ∨ a = .revise ∨ a = .cancel ∨ a = .closeDispatch) :
    nextStatus s a .agent f = none := by
  rcases h with h | h | h | h | h <;> subst h <;> cases s <;> rfl

theorem paid_requires_ledger_confirmation (s : Status) (a : Action) (r : Role) (f : Facts)
    (h : nextStatus s a r f = some .paid) : s = .dispatching ∧ f.ledgerConfirms = true := by
  cases a <;> cases r <;> cases s <;> simp [nextStatus, Facts.review] at h ⊢ <;>
    first
    | exact h
    | (split at h <;> simp at h)

theorem close_requires_ledger_void (s : Status) (a : Action) (r : Role) (f : Facts)
    (h : nextStatus s a r f = some .dispatchFailed) :
    s = .dispatching ∧ r = .approver ∧ f.ledgerVoided = true := by
  cases a <;> cases r <;> cases s <;> simp [nextStatus, Facts.review] at h ⊢ <;>
    first
    | exact h
    | (split at h <;> simp at h)

end Payproof
