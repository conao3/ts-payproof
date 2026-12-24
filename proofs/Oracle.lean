import Payproof

/-!
`oracle vectors` prints the committed test vectors. `oracle money` answers one amount per input
line, given as decimal code points separated by spaces.
-/

open Payproof

def statuses : List (String × Status) :=
  [("received", .received), ("extracting", .extracting),
   ("awaiting_verification", .awaitingVerification), ("awaiting_approval", .awaitingApproval),
   ("approved", .approved), ("dispatching", .dispatching), ("paid", .paid),
   ("cancelled", .cancelled), ("extraction_failed", .extractionFailed),
   ("dispatch_failed", .dispatchFailed)]

def actions : List (String × Action) :=
  [("start_extraction", .startExtraction), ("propose", .propose),
   ("fail_extraction", .failExtraction), ("verify", .verify), ("approve", .approve),
   ("revise", .revise), ("cancel", .cancel), ("claim_dispatch", .claimDispatch),
   ("confirm_payment", .confirmPayment), ("close_dispatch", .closeDispatch)]

def roles : List (String × Role) :=
  [("operator", .operator), ("approver", .approver), ("agent", .agent)]

def factsOfBits (n : Nat) : Facts :=
  ⟨n.testBit 0, n.testBit 1, n.testBit 2, n.testBit 3, n.testBit 4, n.testBit 5, n.testBit 6,
   n.testBit 7, n.testBit 8⟩

/-- One letter per combination of facts: `.` for a refusal, or `a` onwards in status order. -/
def outcome (next : Option Status) : Char :=
  match next with
  | none => '.'
  | some s => Char.ofNat (97 + statuses.findIdx (fun entry => entry.2 == s))

def workflowVectors : List String := Id.run do
  let mut lines := []
  for (actionName, action) in actions do
    for (roleName, role) in roles do
      for (statusName, status) in statuses do
        let row := (List.range 512).map fun n => outcome (nextStatus status action role (factsOfBits n))
        if row.any (fun cell => cell != '.') then
          lines := s!"workflow {actionName} {roleName} {statusName} {String.ofList row}" :: lines
  return lines.reverse

def words (alphabet : List Char) : Nat → List (List Char)
  | 0 => [[]]
  | n + 1 => (words alphabet n).flatMap fun w => alphabet.map (fun c => c :: w)

def codePoints (cs : List Char) : String :=
  " ".intercalate (cs.map fun c => toString c.toNat)

def answer (cs : List Char) : String :=
  match parseCents cs with
  | some n => toString n
  | none => "null"

def boundaries : List String :=
  ["1000000", "1000000.0", "1000000.00", "1000000.01", "999999.99", "1000001",
   "900719925474099100000", "0001.09", "1,000.00", "1.005", "+1", "0x10", "１", "\u00a01.20\ufeff"]

def moneyVectors : List String :=
  let short := (List.range 6).flatMap (words ['0', '7', '.', ' ', 'e'])
  let accepted := short.filter fun cs => (parseCents cs).isSome
  (accepted ++ boundaries.map String.toList).map fun cs => s!"money {codePoints cs} = {answer cs}"

partial def answerMoney (input : IO.FS.Stream) : IO Unit := do
  let line ← input.getLine
  if line.isEmpty then return
  let points := (line.trimAscii.toString.splitOn " ").filterMap String.toNat?
  IO.println (answer (points.map Char.ofNat))
  answerMoney input

def main (args : List String) : IO UInt32 := do
  match args with
  | ["vectors"] =>
    for line in workflowVectors ++ moneyVectors do IO.println line
    return 0
  | ["money"] =>
    answerMoney (← IO.getStdin)
    return 0
  | _ =>
    IO.eprintln "Usage: oracle vectors | oracle money"
    return 2
