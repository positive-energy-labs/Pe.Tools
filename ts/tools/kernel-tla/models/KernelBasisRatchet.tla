---- MODULE KernelBasisRatchet ----
EXTENDS KernelBasis

CONSTANT Drift

\* In authority order. Revision resets across an epoch and both counters
\* reset across an incarnation. Slot 1 is the unread baseline.
Born == <<MkBasis(0, 0, 0), MkBasis(0, 0, 1), MkBasis(0, 0, 2),
          MkBasis(0, 1, 0), MkBasis(1, 0, 0)>>
Slots == 2..Len(Born)

\* kinds is the authority's fixed outcome per basis. reading is real state.
\* arrival records the last input for checking the transition.
VARIABLES kinds, reading, arrival
vars == <<kinds, reading, arrival>>

Init ==
    /\ kinds \in [Slots -> {"success", "failure"}]
    /\ reading = [slot |-> 1, kind |-> "unread"]
    /\ arrival = 1

Deliver(slot) ==
    /\ arrival' = slot
    /\ reading' =
        IF BasisLt(Born[reading.slot], Born[slot]) \/ Drift = "accept_stale"
        THEN IF Drift = "drop_failure" /\ reading.kind = "success" /\ kinds[slot] = "failure"
             THEN [slot |-> slot, kind |-> "unread"]
             ELSE IF Drift = "ignore_success" /\ kinds[slot] = "success"
                  THEN reading
                  ELSE [slot |-> slot, kind |-> kinds[slot]]
        ELSE reading
    /\ UNCHANGED kinds

Next == \E slot \in Slots : Deliver(slot)
Spec == Init /\ [][Next]_vars

\* Slot indices give an independent ordering oracle. Together these properties
\* keep old or repeated arrivals inert and require each newer arrival to win
\* with its outcome intact, including a failure after the last success.
RejectsStale ==
    [][arrival' <= reading.slot => reading' = reading]_vars

AcceptsSuccess ==
    [][(arrival' > reading.slot /\ kinds[arrival'] = "success")
        => reading' = [slot |-> arrival', kind |-> "success"]]_vars

RetainsFailure ==
    [][(arrival' > reading.slot /\ kinds[arrival'] = "failure")
        => reading' = [slot |-> arrival', kind |-> "failure"]]_vars
====
