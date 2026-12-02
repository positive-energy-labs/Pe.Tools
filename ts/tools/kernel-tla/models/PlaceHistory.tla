---------------------------- MODULE PlaceHistory ----------------------------
EXTENDS Integers, Sequences
CONSTANT Drift

Places == {"A", "B", "C"}
Desk == "Desk"
Histories == {
  <<"A", "B", "C", "B", "A", "B">>,
  <<"A", "B", "A">>,
  <<"B", "A", "C">>
}

VARIABLES history, live, current, reached
vars == <<history, live, current, reached>>

Init ==
  /\ history \in Histories
  /\ live = Places
  /\ current \in 1..Len(history)
  /\ reached = current

Available(uri, open) == uri \in open \cup {Desk}

\* A, B, C are in opening order.
Fallback(open) ==
  CASE "C" \in open -> "C"
    [] "B" \in open -> "B"
    [] "A" \in open -> "A"
    [] OTHER -> Desk

Repair(at, open) ==
  IF Available(history[at], open) \/ Drift = "closed"
  THEN history
  ELSE [history EXCEPT ![at] = Fallback(open)]

Close(place) ==
  /\ place \in live
  /\ live' = live \ {place}
  /\ history' = Repair(current, live')
  /\ UNCHANGED <<current, reached>>

\* The person chooses the entry. The app can replace that entry in place.
Go(direction) ==
  /\ current + direction \in 1..Len(history)
  /\ reached' = current + direction
  /\ current' = IF Drift = "skip" /\ ~Available(history[reached'], live)
                THEN current ELSE reached'
  /\ history' = Repair(current', live)
  /\ UNCHANGED live

Spec == Init /\ [][(\E place \in Places : Close(place)) \/ (\E d \in {-1, 1} : Go(d))]_vars
AddressNamesLivePlace == Available(history[current], live)
StaysOnReachedEntry == current = reached
=============================================================================
