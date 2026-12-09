---- MODULE WorkLineage ----
\* Save As lineage identity (route-workspace.ts applyDocumentLineage, pe-db-work.ts landedMoves
\* over pe.db document_lineage). Two native events: e2 names e1's pair again (a later Save As of a reopened a) or
\* chains b->c, and may arrive while e1's install is unsettled. A landed event's retry only
\* installs; every event moves its own source Work exactly once. Separate from WorkCommit, whose
\* state space it would multiply without sharing a variable.
EXTENDS Naturals

CONSTANT Mutant
Events == {"e1", "e2"}
VARIABLES status, marks, moves, same, fails
vars == <<status, marks, moves, same, fails>>

Pair(e) == IF e = "e2" /\ ~same THEN "bc" ELSE "ab"

Init ==
    /\ status = [e \in Events |-> "queued"]
    /\ marks = {}               \* durable: landed records, one per event (landed-<id>.json)
    /\ moves = [e \in Events |-> 0]
    /\ same \in BOOLEAN
    /\ fails = 0

\* Mutant pair_keyed recognizes any landed record naming the same pair (5df0e819).
Recognized(e) == IF Mutant = "pair_keyed" THEN \E x \in marks : Pair(x) = Pair(e) ELSE e \in marks

Land(e) ==
    /\ status[e] \in {"queued", "failed"}
    /\ e = "e2" => status["e1"] # "queued"
    /\ status' = [status EXCEPT ![e] = "landed"]
    /\ IF Recognized(e)
       THEN UNCHANGED <<marks, moves>>
       \* Mutant slot_overwrite keeps one landed record, so a second landing erases the first.
       ELSE /\ moves' = [moves EXCEPT ![e] = @ + 1]
            /\ marks' = IF Mutant = "slot_overwrite" THEN {e} ELSE marks \cup {e}
    /\ UNCHANGED <<same, fails>>

\* The shell install throws (at most twice); the landed record stays for the retry.
InstallFails(e) ==
    /\ status[e] = "landed" /\ fails < 2
    /\ status' = [status EXCEPT ![e] = "failed"]
    /\ fails' = fails + 1
    /\ UNCHANGED <<marks, moves, same>>

InstallOk(e) ==
    /\ status[e] = "landed"
    /\ status' = [status EXCEPT ![e] = "installed"]
    /\ marks' = marks \ {e}
    /\ UNCHANGED <<moves, same, fails>>

Next ==
    \/ \E e \in Events : Land(e) \/ InstallFails(e) \/ InstallOk(e)
    \/ (\A e \in Events : status[e] = "installed") /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(\E e \in Events : Land(e) \/ InstallOk(e))

\* A landed event's retry never moves Work again.
LandedOnce == \A e \in Events : moves[e] <= 1
\* Every installed event moved its own source Work.
InstalledMoved == \A e \in Events : status[e] = "installed" => moves[e] = 1
\* Every event installs.
AllInstall == <>(\A e \in Events : status[e] = "installed")
====
