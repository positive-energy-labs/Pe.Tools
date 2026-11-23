---- MODULE KernelBasisRatchet ----
EXTENDS KernelBasis

CONSTANT Drift

\* In authority order. Revision resets across an epoch and both counters
\* reset across an incarnation. Slot zero is reserved for unread.
Born == <<MkBasis(0, 0, 0), MkBasis(0, 0, 1), MkBasis(0, 0, 2),
          MkBasis(0, 1, 0), MkBasis(0, 1, 1), MkBasis(1, 0, 0)>>
Slots == 1..Len(Born)
Kinds == {"success", "failure"}

\* kinds is the authority's fixed outcome per basis. reading is real state.
\* arrival records the last input for checking the transition.
VARIABLES kinds, reading, arrival
vars == <<kinds, reading, arrival>>

Init ==
    /\ kinds \in [Slots -> Kinds]
    /\ reading = [slot |-> 0, kind |-> "unread"]
    /\ arrival = reading

IsNewer(slot) ==
    \/ reading.slot = 0
    \/ IF Drift = "leq"
       THEN BasisLeq(Born[reading.slot], Born[slot])
       ELSE BasisLt(Born[reading.slot], Born[slot])

Deliver(slot, kind) ==
    \* A conflicting duplicate exercises strict ordering even at an equal stamp.
    /\ (kind = kinds[slot] \/ slot = reading.slot)
    /\ arrival' = [slot |-> slot, kind |-> kind]
    /\ reading' =
        IF IsNewer(slot) \/ (Drift = "accept_stale" /\ slot < reading.slot)
        THEN IF (Drift = "drop_failure" /\ reading.kind = "success" /\ kind = "failure")
                \/ (Drift = "ignore_success" /\ kind = "success")
             THEN reading ELSE arrival'
        ELSE reading
    /\ UNCHANGED kinds

Next == \E slot \in Slots, kind \in Kinds : Deliver(slot, kind)
Spec == Init /\ [][Next]_vars
View == <<kinds, reading>>

\* Slot indices give an independent ordering oracle. Together these properties
\* keep old or repeated arrivals inert and require each newer arrival to win
\* with its outcome intact, including a failure after the last success.
RejectsStale ==
    [][arrival'.slot < reading.slot => reading' = reading]_vars

RejectsDuplicate ==
    [][arrival'.slot = reading.slot => reading' = reading]_vars

AcceptsSuccess ==
    [][(arrival'.slot > reading.slot /\ arrival'.kind = "success") => reading' = arrival']_vars

RetainsFailure ==
    [][(arrival'.slot > reading.slot /\ arrival'.kind = "failure") => reading' = arrival']_vars
====
