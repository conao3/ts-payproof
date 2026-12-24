import Payproof.Workflow

/-!
Runs of the workflow for one invoice. `Invoice.revision` stands for the payment details that a
payment hash binds: every proposal or amendment gives them a new number.
-/

namespace Payproof

structure Decision where
  person : Nat
  revision : Nat
  deriving DecidableEq

structure Invoice where
  status : Status
  changed : Bool
  revision : Nat
  verification : Option Decision
  approval : Option Decision

/-- One attempted action, with the facts that only its environment can supply. -/
structure Attempt where
  action : Action
  role : Role
  person : Nat
  destinationDiffers : Bool
  leaseExpired : Bool
  ownsLease : Bool
  authorityCurrent : Bool
  ledgerConfirms : Bool
  ledgerVoided : Bool

def covers (i : Invoice) (d : Option Decision) : Bool :=
  d.any (fun decision => decision.revision == i.revision)

def approverFor (i : Invoice) (t : Attempt) : Option Nat :=
  match t.action with
  | .approve => some t.person
  | _ => i.approval.map (fun decision => decision.person)

def independent (i : Invoice) (t : Attempt) : Bool :=
  match i.verification, approverFor i t with
  | some v, some a => v.person != a
  | _, _ => false

def setsDetails : Action → Bool
  | .propose | .revise => true
  | _ => false

def facts (i : Invoice) (t : Attempt) : Facts where
  accountChanged := if setsDetails t.action then t.destinationDiffers else i.changed
  leaseExpired := t.leaseExpired
  ownsLease := t.ownsLease
  verificationCovers := covers i i.verification
  approvalCovers := covers i i.approval
  independentApprover := independent i t
  authorityCurrent := t.authorityCurrent
  ledgerConfirms := t.ledgerConfirms
  ledgerVoided := t.ledgerVoided

def record (i : Invoice) (t : Attempt) (next : Status) : Invoice :=
  match t.action with
  | .propose | .revise => ⟨next, t.destinationDiffers, i.revision + 1, none, none⟩
  | .verify => { i with status := next, verification := some ⟨t.person, i.revision⟩ }
  | .approve => { i with status := next, approval := some ⟨t.person, i.revision⟩ }
  | _ => { i with status := next }

def step (i : Invoice) (t : Attempt) : Option Invoice :=
  (nextStatus i.status t.action t.role (facts i t)).map (record i t)

def initial : Invoice := ⟨.received, false, 0, none, none⟩

inductive Reachable : Invoice → Prop
  | initial : Reachable initial
  | step {i j : Invoice} (t : Attempt) : Reachable i → step i t = some j → Reachable j

/-- The current details were approved, and a second person verified them if the account changed. -/
def Authorized (i : Invoice) : Prop :=
  ∃ a, i.approval = some a ∧ a.revision = i.revision ∧
    (i.changed = true →
      ∃ v, i.verification = some v ∧ v.revision = i.revision ∧ v.person ≠ a.person)

def needsAuthority : Status → Bool
  | .approved | .dispatching | .paid | .dispatchFailed => true
  | _ => false

theorem approve_authorizes (i : Invoice) (t : Attempt) (ha : t.action = .approve)
    (h : (facts i t).destinationCleared = true) : Authorized (record i t .approved) := by
  refine ⟨⟨t.person, i.revision⟩, by simp [record, ha], by simp [record, ha], ?_⟩
  intro hc
  have hc' : i.changed = true := by simpa [record, ha] using hc
  cases hv : i.verification with
  | none => simp [Facts.destinationCleared, facts, setsDetails, covers, ha, hc', hv] at h
  | some v =>
    simp [Facts.destinationCleared, facts, setsDetails, covers, independent, approverFor,
      ha, hc', hv] at h
    exact ⟨v, by simp [record, ha, hv], by simpa [record, ha] using h.1, h.2⟩

theorem step_preserves_authority (i j : Invoice) (t : Attempt)
    (inv : needsAuthority i.status = true → Authorized i) (h : step i t = some j) :
    needsAuthority j.status = true → Authorized j := by
  intro hj
  simp only [step, Option.map_eq_some_iff] at h
  obtain ⟨next, hn, rfl⟩ := h
  cases ha : t.action <;> cases hr : t.role <;> cases hs : i.status <;>
    simp only [ha, hr, hs, nextStatus] at hn <;>
    first
    | (exfalso; simp at hn; done)
    | (split at hn <;> simp at hn <;> subst hn <;>
        first
        | (rename_i hf
           simp only [Bool.and_eq_true] at hf
           exact approve_authorizes i t ha hf.2)
        | (exfalso; revert hj; simp [record, ha, needsAuthority, Facts.review]; done)
        | (exfalso; revert hj; simp only [record, ha, Facts.review]; split <;>
            simp [needsAuthority]; done)
        | (simpa [record, ha, Authorized] using inv (by simp [hs, needsAuthority])))
    | (simp at hn; subst hn; exfalso; revert hj
       simp only [record, ha, Facts.review]
       first
       | (simp [needsAuthority]; done)
       | (split <;> simp [needsAuthority]; done))

theorem reachable_authority (i : Invoice) (h : Reachable i) :
    needsAuthority i.status = true → Authorized i := by
  induction h with
  | initial => simp [initial, needsAuthority]
  | step t _ hs ih => exact step_preserves_authority _ _ t ih hs

/-- Every payment that is dispatched or paid carries approval of exactly its current details. -/
theorem no_payment_without_authority (i : Invoice) (h : Reachable i)
    (hs : i.status = .dispatching ∨ i.status = .paid) : Authorized i :=
  reachable_authority i h (by rcases hs with hs | hs <;> simp [hs, needsAuthority])

/-- Paying a changed account always takes two different people. -/
theorem changed_account_needs_two_people (i : Invoice) (h : Reachable i) (hs : i.status = .paid)
    (hc : i.changed = true) :
    ∃ v a, i.verification = some v ∧ i.approval = some a ∧ v.person ≠ a.person := by
  obtain ⟨a, ha, _, hv⟩ := no_payment_without_authority i h (.inr hs)
  obtain ⟨v, hv, _, hne⟩ := hv hc
  exact ⟨v, a, hv, ha, hne⟩

/-- An amendment always discards the earlier verification and approval. -/
theorem revise_clears_decisions (i j : Invoice) (t : Attempt) (ha : t.action = .revise)
    (h : step i t = some j) : j.verification = none ∧ j.approval = none := by
  simp only [step, Option.map_eq_some_iff] at h
  obtain ⟨next, _, rfl⟩ := h
  simp [record, ha]

end Payproof
