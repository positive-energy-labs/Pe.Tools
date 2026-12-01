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

VARIABLES history, live, current, repeated
vars == <<history, live, current, repeated>>

Init ==
  /\ history \in Histories
  /\ live = Places
  /\ current \in 1..Len(history)
  /\ repeated = FALSE

Available(uri, open) == uri \in open \cup {Desk}

\* router-entry-history.ts nextLive: native entries stay opaque outside the traversal.
Destination(direction, open) ==
  LET candidates == { i \in 1..Len(history) :
                        /\ (i - current) * direction > 0
                        /\ (Available(history[i], open) \/
                              ((i - current) = direction /\ Drift = "closed"))
                     }
      distinct == { i \in candidates : history[i] # history[current] \/ Drift = "duplicate" }
  IN IF distinct = {} THEN current
     ELSE CHOOSE i \in distinct : \A j \in distinct : (i - j) * direction <= 0

\* Shell navigation handles loss of the current Place for both local and remote closes.
Close(place) ==
  /\ place \in live
  /\ live' = live \ {place}
  /\ IF history[current] # place
     THEN UNCHANGED <<current, history>>
     ELSE LET prior == Destination(-1, live') IN
          IF prior # current
          THEN /\ current' = prior /\ UNCHANGED history
          ELSE /\ UNCHANGED current
               /\ \E fallback \in live' \cup {Desk} :
                    history' = [history EXCEPT ![current] = fallback]
  /\ repeated' = FALSE

Go(direction) ==
  /\ current' = Destination(direction, live)
  /\ repeated' = (current' # current /\ history[current'] = history[current])
  /\ UNCHANGED <<history, live>>

Spec == Init /\ [][(\E place \in Places : Close(place)) \/ (\E d \in {-1, 1} : Go(d))]_vars
AddressNamesLivePlace == Available(history[current], live)
TraversalChangesPlace == ~repeated
=============================================================================
