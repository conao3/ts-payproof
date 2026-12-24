/-!
The exact CAD amount parser. `parseCents` specifies `parseCadCents` in
`packages/core/src/money.ts`.
-/

namespace Payproof

def maxPaymentCents : Nat := 100000000

def isDigit (c : Char) : Bool := 48 ≤ c.toNat && c.toNat ≤ 57

def digitValue (c : Char) : Nat := c.toNat - 48

def digitsValue (cs : List Char) : Nat := cs.foldl (fun n c => n * 10 + digitValue c) 0

def fractionCents : List Char → Option Nat
  | [] => some 0
  | ['.', a] => if isDigit a then some (digitValue a * 10) else none
  | ['.', a, b] => if isDigit a && isDigit b then some (digitValue a * 10 + digitValue b) else none
  | _ => none

/-- Parse an amount whose surrounding whitespace has been removed. -/
def parseTrimmed (cs : List Char) : Option Nat :=
  if (cs.takeWhile isDigit).isEmpty then none
  else (fractionCents (cs.dropWhile isDigit)).bind fun fraction =>
    let cents := digitsValue (cs.takeWhile isDigit) * 100 + fraction
    if 0 < cents ∧ cents ≤ maxPaymentCents then some cents else none

/-- The characters that `String.prototype.trim` removes. -/
def isSpace (c : Char) : Bool :=
  let n := c.toNat
  (9 ≤ n && n ≤ 13) || n == 0x20 || n == 0xA0 || n == 0x1680 || (0x2000 ≤ n && n ≤ 0x200A) ||
    n == 0x2028 || n == 0x2029 || n == 0x202F || n == 0x205F || n == 0x3000 || n == 0xFEFF

def parseCents (cs : List Char) : Option Nat :=
  parseTrimmed ((cs.dropWhile isSpace).reverse.dropWhile isSpace).reverse

theorem parsed_amount_in_range (cs : List Char) (n : Nat) (h : parseCents cs = some n) :
    0 < n ∧ n ≤ maxPaymentCents := by
  unfold parseCents parseTrimmed at h
  split at h
  . simp at h
  . simp only [Option.bind_eq_some_iff] at h
    obtain ⟨_, _, h⟩ := h
    split at h
    . simp only [Option.some.injEq] at h
      omega
    . simp at h

def digitChar (d : Nat) : Char := Char.ofNat (48 + d)

theorem digitChar_spec (d : Nat) (h : d < 10) :
    isDigit (digitChar d) = true ∧ digitValue (digitChar d) = d := by
  have all : ∀ k : Fin 10, isDigit (digitChar k) = true ∧ digitValue (digitChar k) = k := by decide
  exact all ⟨d, h⟩

def renderNat (n : Nat) : List Char :=
  if n < 10 then [digitChar n] else renderNat (n / 10) ++ [digitChar (n % 10)]
termination_by n
decreasing_by omega

theorem renderNat_digits (n : Nat) : ∀ c ∈ renderNat n, isDigit c = true := by
  induction n using Nat.strongRecOn with
  | _ n ih =>
    unfold renderNat
    split
    . rename_i h
      simp [(digitChar_spec n h).1]
    . intro c hc
      rcases List.mem_append.mp hc with hc | hc
      . exact ih (n / 10) (by omega) c hc
      . simp only [List.mem_singleton] at hc
        rw [hc]
        exact (digitChar_spec _ (by omega)).1

theorem renderNat_value (n : Nat) : digitsValue (renderNat n) = n := by
  induction n using Nat.strongRecOn with
  | _ n ih =>
    unfold renderNat
    split
    . rename_i h
      simp [digitsValue, (digitChar_spec n h).2]
    . have := ih (n / 10) (by omega)
      unfold digitsValue at this ⊢
      rw [List.foldl_append, this]
      simp only [List.foldl_cons, List.foldl_nil, (digitChar_spec (n % 10) (by omega)).2]
      omega

theorem renderNat_ne_nil (n : Nat) : renderNat n ≠ [] := by
  unfold renderNat
  split <;> simp

/-- Write cents as dollars with two decimal places. -/
def renderCents (n : Nat) : List Char :=
  renderNat (n / 100) ++ ['.', digitChar (n % 100 / 10), digitChar (n % 10)]

/-- Parsing never rounds: every payable amount survives being written and read back. -/
theorem parse_render (n : Nat) (positive : 0 < n) (limit : n ≤ maxPaymentCents) :
    parseTrimmed (renderCents n) = some n := by
  have ha := digitChar_spec (n % 100 / 10) (by omega)
  have hb := digitChar_spec (n % 10) (by omega)
  have dot : isDigit '.' = false := by decide
  have whole : (renderCents n).takeWhile isDigit = renderNat (n / 100) := by
    unfold renderCents
    rw [List.takeWhile_append_of_pos (renderNat_digits _)]
    simp [dot]
  have rest : (renderCents n).dropWhile isDigit =
      ['.', digitChar (n % 100 / 10), digitChar (n % 10)] := by
    unfold renderCents
    rw [List.dropWhile_append_of_pos (renderNat_digits _)]
    simp [dot]
  have total : n / 100 * 100 + (n % 100 / 10 * 10 + n % 10) = n := by omega
  simp [parseTrimmed, whole, rest, fractionCents, renderNat_ne_nil, renderNat_value, ha, hb,
    total, positive, limit]

/-- A third decimal place is refused rather than rounded. -/
theorem refuses_fractional_cents (whole rest : List Char) (a b c : Char)
    (h : ∀ d ∈ whole, isDigit d = true) :
    parseTrimmed (whole ++ '.' :: a :: b :: c :: rest) = none := by
  have dot : isDigit '.' = false := by decide
  unfold parseTrimmed
  rw [List.dropWhile_append_of_pos h]
  simp [dot, fractionCents]

end Payproof
