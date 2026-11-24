---- MODULE WorkCommit ----
\* Two Work seams where host crashes interleave with other Work writers. One host, MaxCrashes crashes.
\*
\* Part S, Save As. Revit renames the document; the host then moves every route's Work from the
\* retired key to its successor (route-workspace.ts applyDocumentLineage, route-document-store.ts
\* moveState/recoverMove) and the shell publishes the successor only after the store commits
\* (shell-state.ts ingest -> install). The commit point is one durable record naming every
\* route's move; replay finishes it before any store operation reads Work.
\*
\* Part C, a Work command. It consumes a staged cell, dispatches one Revit write, and retires the
\* cell conditionally (action-journal.ts retireDeclared). The retirement is a pure function of
\* the native answer, so recovery applies it from the row and never runs the executor body.
\* Other writers keep editing Work while Revit runs; the Timeline barrier (work-journal.ts
\* receiptBarrier) only refuses undoing the step the command consumed.
EXTENDS Naturals, FiniteSets

CONSTANTS Mutant, MaxCrashes, MaxGen

Routes == {"r1", "r2"}
NONE == "none"

VARIABLES
    store,     \* durable: per route, the Work file at the retired key and at its successor
    pending,   \* durable: routes of the committed move record not yet replayed
    revitKey,  \* Revit's open key for the document ("from" until the Save As lands in Revit)
    shell,     \* durable: the key the shell has published for the document
    lineage,   \* volatile: idle | applying | committed | refused (#lineageBlocked while moving)
    cursor,    \* volatile: routes the per-route loop finished (mutant per_route only)
    crashes,
    doc,       \* durable: the Work cell [v: edit generation, retired]
    undo,      \* durable: the person's last step [open, back, after]
    gen,       \* newest edit generation minted
    row,       \* durable: the command's action row
    held,      \* volatile: a Work hold a command took (mutant lock_work only)
    body,      \* volatile: the executor fiber
    entries,   \* times the executor body was entered for this row, a cached-answer replay included
    revit,     \* Revit writes this command made
    drain,     \* this boot re-queued the row's retirement (action-journal.ts interrupted)
    hop,       \* the Save As batch: "move" (a->b) or "noop" (a->b->a folds to no move)
    landed,    \* durable: the move drained, its shell install not yet settled (landed-work-moves.json)
    failed,    \* the one shell install that throws
    retiring   \* volatile: Work committed the retirement; the row has not recorded it yet
vars == <<store, pending, revitKey, shell, lineage, cursor, crashes,
          doc, undo, gen, row, body, revit, held, entries, drain, hop, landed, failed, retiring>>
saveVars == <<store, pending, revitKey, shell, lineage, cursor, hop, landed, failed>>
commandVars == <<doc, undo, gen, row, body, revit, held, entries, drain, retiring>>

Init ==
    /\ \E occupied \in BOOLEAN :
           store = [r \in Routes |-> [from |-> "w",
                                      to |-> IF occupied /\ r = "r2" THEN "x" ELSE NONE]]
    /\ pending = {}
    /\ revitKey = "from"
    /\ shell = "from"
    /\ lineage = "idle"
    /\ cursor = {}
    /\ crashes = 0
    /\ doc = [v |-> 1, val |-> "a", retired |-> FALSE]
    /\ undo = [open |-> TRUE, back |-> 0, backVal |-> "a", after |-> 1]
    /\ gen = 1
    /\ row = [phase |-> "none", consumed |-> 0, val |-> "a", native |-> "none", retire |-> 0]
    /\ body = "idle"
    /\ revit = 0
    /\ held = FALSE
    /\ entries = 0
    /\ drain = FALSE
    /\ hop \in {"move", "noop"}
    /\ landed = FALSE
    /\ failed = FALSE
    /\ retiring = FALSE

------------------------------------------------------------------------
(* Part S: Save As *)

\* recoverMove runs first in every store operation, so Work waits for a committed record.
StoreQuiet == lineage \in {"idle", "refused"} /\ pending = {}

\* A round trip leaves Revit back on the original key ("back").
SaveAsInRevit ==
    /\ revitKey = "from"
    /\ revitKey' = IF hop = "noop" THEN "back" ELSE "to"
    /\ UNCHANGED <<store, pending, shell, lineage, cursor, hop, landed, failed>>

\* Every roster refresh re-runs the ingest, so a restart retries an unfinished Save As.
BeginLineage ==
    /\ Mutant = "no_retry" => crashes = 0
    /\ revitKey \in {"to", "back"} /\ shell = "from" /\ lineage = "idle" /\ pending = {}
    /\ lineage' = "applying"
    /\ cursor' = {}
    /\ UNCHANGED <<store, pending, revitKey, shell, hop, landed, failed>>

\* Ideal: compare every route first, then publish one record naming every move. A round trip
\* moves nothing (mutant self_move reads its own Work as the destination), and a retry of its
\* own landed move only installs (mutant forget_landed refuses it as occupied).
CommitAll ==
    /\ Mutant \notin {"per_route", "publish_first"}
    /\ lineage = "applying" /\ pending = {}
    /\ LET sources == {r \in Routes : store[r].from # NONE}
           occupied == {r \in sources : store[r].to # NONE}
       IN CASE hop = "noop" ->
                 /\ lineage' = IF Mutant = "self_move" THEN "refused" ELSE "committed"
                 /\ UNCHANGED <<pending, landed>>
            [] occupied # {} /\ landed /\ Mutant # "forget_landed" ->
                 /\ lineage' = "committed"
                 /\ UNCHANGED <<pending, landed>>
            [] occupied # {} /\ Mutant # "partial_occupied" ->
                 /\ lineage' = "refused"   \* refused whole: nothing moves
                 /\ UNCHANGED <<pending, landed>>
            [] OTHER ->
                 /\ pending' = sources \ occupied
                 /\ lineage' = "committed"
                 /\ landed' = TRUE
    /\ UNCHANGED <<store, revitKey, shell, cursor, hop, failed>>

\* Mutant per_route: the f40f66ae loop, one record and one replay per route.
CommitRoute(r) ==
    /\ Mutant = "per_route"
    /\ lineage = "applying" /\ pending = {} /\ r \notin cursor
    /\ CASE store[r].from = NONE ->
              /\ cursor' = cursor \cup {r}
              /\ UNCHANGED <<pending, lineage>>
         [] store[r].to # NONE ->
              /\ lineage' = "refused"    \* throws mid-loop; earlier routes stay moved
              /\ UNCHANGED <<pending, cursor>>
         [] OTHER ->
              /\ pending' = {r}
              /\ cursor' = cursor \cup {r}
              /\ UNCHANGED lineage
    /\ UNCHANGED <<store, revitKey, shell, hop, landed, failed>>

LoopDone ==
    /\ Mutant = "per_route"
    /\ lineage = "applying" /\ pending = {} /\ cursor = Routes
    /\ lineage' = "committed"
    /\ UNCHANGED <<store, pending, revitKey, shell, cursor, hop, landed, failed>>

ReplayRoute(r) ==
    /\ r \in pending
    /\ store' = [store EXCEPT ![r] = [from |-> NONE, to |-> @.from]]
    /\ pending' = pending \ {r}
    /\ UNCHANGED <<revitKey, shell, lineage, cursor, hop, landed, failed>>

Install ==
    /\ \/ lineage = "committed" /\ pending = {}
       \/ Mutant = "publish_first" /\ lineage = "applying"
    /\ shell' = IF revitKey = "back" THEN "back" ELSE "to"
    /\ lineage' = "idle"
    /\ landed' = FALSE
    /\ UNCHANGED <<store, pending, revitKey, cursor, hop, failed>>

\* The shell install throws once after the store drained (pe-routes.ts publish); Work stays moved.
InstallFails ==
    /\ ~failed /\ lineage = "committed" /\ pending = {}
    /\ failed' = TRUE
    /\ lineage' = "idle"
    /\ UNCHANGED <<store, pending, revitKey, shell, cursor, hop, landed>>

\* A writer reaches the retired key before the retry installs. The shell refuses it (A is no
\* longer open, ShellReadings ExactActAdmission); a direct workspace write does not, before or
\* after a crash.
LateWrite(r) ==
    /\ landed /\ shell = "from" /\ StoreQuiet
    /\ store[r].from = NONE
    /\ store' = [store EXCEPT ![r].from = "late"]
    /\ UNCHANGED <<pending, revitKey, shell, lineage, cursor, hop, landed, failed>>

\* A person starts Work on the document Revit now has open, before or after the host ingests.
StartWork(r) ==
    /\ revitKey = "to" /\ StoreQuiet /\ store[r].to = NONE
    /\ store' = [store EXCEPT ![r].to = "new"]
    /\ UNCHANGED <<pending, revitKey, shell, lineage, cursor, hop, landed, failed>>

SaveStep ==
    \/ SaveAsInRevit \/ BeginLineage \/ CommitAll \/ LoopDone \/ Install \/ InstallFails
    \/ \E r \in Routes : CommitRoute(r) \/ ReplayRoute(r) \/ StartWork(r) \/ LateWrite(r)

------------------------------------------------------------------------
(* Part C: the Work command commit boundary *)

\* A running, landed or unknown write holds the step it consumed; only a refusal lets go.
Barrier == row.phase \in {"armed", "dispatched", "answered", "stopped", "retired", "unknown", "incomplete"}

\* Another writer edits the cell, an equal value included; Work is never held for Revit.
Edit ==
    /\ gen < MaxGen /\ StoreQuiet /\ ~held
    /\ gen' = gen + 1
    /\ \E val \in {"a", "b"} : doc' = [v |-> gen + 1, val |-> val, retired |-> FALSE]
    /\ undo' = [open |-> TRUE, back |-> doc.v, backVal |-> doc.val, after |-> gen + 1]
    /\ UNCHANGED <<row, body, revit, held, entries, drain, retiring>>

\* The person undoes their last step, unless it is the one a running command consumed.
Undo ==
    /\ undo.open /\ StoreQuiet /\ ~held
    /\ doc.v = undo.after
    /\ Mutant = "skip_barrier" \/ ~(Barrier /\ undo.after = row.consumed)
    /\ doc' = [v |-> undo.back, val |-> undo.backVal, retired |-> FALSE]
    /\ undo' = [undo EXCEPT !.open = FALSE]
    /\ UNCHANGED <<gen, row, body, revit, held, entries, drain, retiring>>

Admit ==
    /\ row.phase = "none" /\ ~doc.retired /\ doc.v > 0
    /\ row' = [row EXCEPT !.phase = "armed", !.consumed = doc.v, !.val = doc.val]
    /\ body' = "running"
    /\ entries' = 1
    /\ UNCHANGED <<doc, undo, gen, revit, held, drain, retiring>>

\* The dispatch gate re-reads the consumed Work: a newer edit refuses the write as stale.
Dispatch ==
    /\ body = "running" /\ row.phase = "armed"
    /\ IF Mutant = "skip_gate" \/ (doc.v = row.consumed /\ ~doc.retired)
       THEN /\ row' = [row EXCEPT !.phase = "dispatched", !.native = "running"]
            /\ revit' = revit + 1
            /\ held' = (Mutant = "lock_work")
            /\ UNCHANGED body
       ELSE /\ row' = [row EXCEPT !.phase = "refused"]
            /\ body' = "idle"
            /\ UNCHANGED <<revit, held>>
    /\ UNCHANGED <<doc, undo, gen, entries, drain, retiring>>

\* The live answer and its retirement data land in one row save.
Answered == [row EXCEPT !.phase = "answered", !.native = "succeeded", !.retire = row.consumed]

NativeAnswer ==
    /\ body = "running" /\ row.native = "running"
    /\ row' = Answered
    /\ held' = FALSE
    /\ UNCHANGED <<doc, undo, gen, body, revit, entries, drain, retiring>>

\* After a crash the SDK answers the dispatched step: proven success, or no proven outcome.
SdkAnswer ==
    /\ Mutant # "lose_answer"
    /\ body = "idle" /\ row.native = "running"
    /\ row' = IF Mutant = "undecided_on_sdk"
               THEN [row EXCEPT !.phase = "incomplete", !.native = "succeeded"]
               ELSE Answered
    /\ drain' = TRUE
    /\ UNCHANGED <<doc, undo, gen, body, revit, held, entries, retiring>>

SdkUnresolved ==
    /\ Mutant # "lose_answer"
    /\ body = "idle" /\ row.native = "running"
    /\ row' = [row EXCEPT !.phase = "unknown", !.native = "unknown"]
    /\ UNCHANGED <<doc, undo, gen, body, revit, held, entries, drain, retiring>>

\* A row interrupted before it dispatched settles with nothing dispatched.
Abandon ==
    /\ body = "idle" /\ row.phase = "armed"
    /\ row' = [row EXCEPT !.phase = "refused"]
    /\ UNCHANGED <<doc, undo, gen, body, revit, held, entries, drain, retiring>>

\* The Work commit of a retirement: only the consumed edit retires, by its identity (draft.ts
\* retire); mutant value_compare matches its value, so an equal re-stage retires too (5df0e819).
Retire(stored) ==
    /\ StoreQuiet /\ ~retiring
    /\ LET match == IF Mutant = "value_compare" THEN doc.val = row.val ELSE doc.v = stored
       IN doc' = IF match \/ Mutant = "blind_retire" THEN [doc EXCEPT !.retired = TRUE] ELSE doc
    /\ retiring' = TRUE
    /\ UNCHANGED <<row, body, undo, gen, revit, held, entries, drain>>

\* The row records the retirement after Work committed it; a crash between loses only this step.
RecordRetire ==
    /\ retiring
    /\ row' = [row EXCEPT !.phase = "retired"]
    /\ body' = "idle"
    /\ retiring' = FALSE
    /\ UNCHANGED <<doc, undo, gen, revit, held, entries, drain>>

LiveRetire ==
    /\ body = "running" /\ row.phase = "answered"
    /\ Retire(row.retire)

\* The attempt's own retirement throws before Work commits: the row settles incomplete with that
\* error and no completion fact (the review5 attempt cut).
RetireThrows ==
    /\ body = "running" /\ row.phase = "answered" /\ ~retiring
    /\ row' = [row EXCEPT !.phase = "stopped"]
    /\ body' = "idle"
    /\ UNCHANGED <<doc, undo, gen, revit, held, entries, drain, retiring>>

\* Recovery reads the row. It never re-enters the executor body: mutant reenter replays the
\* cached answer into a restarted body (f40f66ae), mutant redispatch restarts it from the top.
Recover ==
    /\ body = "idle" /\ ~retiring
    /\ Mutant # "no_recover"
    \* Owed is proven success without a completion fact, whoever settled the row; mutant
    \* verdict_source drains only a row the load or a recovery settled, never the attempt's own.
    /\ \/ /\ \/ row.phase = "answered" /\ drain
             \/ row.phase = "stopped" /\ Mutant # "verdict_source"
          /\ CASE Mutant = "reenter" ->
                    /\ body' = "running"
                    /\ entries' = entries + 1
                    /\ UNCHANGED <<row, doc, undo, gen, revit, held, drain, retiring>>
               [] Mutant = "redispatch" ->
                    /\ row' = [row EXCEPT !.phase = "armed"]
                    /\ body' = "running"
                    /\ entries' = entries + 1
                    /\ UNCHANGED <<doc, undo, gen, revit, held, drain, retiring>>
               [] OTHER -> Retire(IF Mutant \in {"recompute_on_recover", "reeval_after_record"} THEN doc.v ELSE row.retire)
       \/ /\ Mutant = "retire_unanswered"
          /\ row.native = "running"
          /\ Retire(row.consumed)

CommandStep ==
    \/ Edit \/ Undo \/ Admit \/ Dispatch \/ NativeAnswer \/ SdkAnswer \/ SdkUnresolved \/ Abandon
    \/ LiveRetire \/ RetireThrows \/ Recover \/ RecordRetire

------------------------------------------------------------------------

Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ lineage' = "idle"
    /\ cursor' = {}
    /\ body' = "idle"
    /\ held' = FALSE
    \* Mutant drop_record loses the committed move record with the process.
    /\ pending' = IF Mutant = "drop_record" THEN {} ELSE pending
    \* Mutant volatile_landed keeps the landed marker in memory (8ea2112d).
    /\ landed' = IF Mutant = "volatile_landed" THEN FALSE ELSE landed
    \* The answer row carries the pending marker, so the next boot re-queues its retirement;
    \* mutant drop_pending re-queues only a row still running (29b2bf82).
    /\ drain' = (row.phase = "answered" /\ (Mutant # "drop_pending" \/ body = "running"))
    /\ retiring' = FALSE
    /\ UNCHANGED <<store, revitKey, shell, doc, undo, gen, row, revit, entries, hop, failed>>

SaveFrame == UNCHANGED <<crashes, commandVars>>
CommandFrame == UNCHANGED <<crashes, saveVars>>

Next ==
    \/ SaveStep /\ SaveFrame
    \/ CommandStep /\ CommandFrame
    \/ Crash
    \/ UNCHANGED vars

Progress ==
    \/ /\ \/ \E r \in Routes : ReplayRoute(r)
          \/ BeginLineage \/ CommitAll \/ LoopDone \/ Install
       /\ SaveFrame
    \/ /\ \/ Dispatch \/ NativeAnswer \/ SdkAnswer \/ SdkUnresolved \/ Abandon \/ LiveRetire \/ Recover
          \/ RecordRetire
       /\ CommandFrame
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

------------------------------------------------------------------------
(* Laws *)

\* No reader ever sees one route moved and another still at the retired key.
NoSplit ==
    pending = {} =>
        ~\E r, q \in Routes : store[r].to = "w" /\ store[q].from = "w"

\* The shell publishes the successor only over a store that already moved every route; a later
\* write at the retired key is not the moved Work.
ShellFollowsStore == shell = "to" => \A r \in Routes : store[r].from # "w"

\* Revit writes once; a recovered command never dispatches again.
NoRedispatch == revit <= 1

\* Retirement needs proof the write landed.
RetireOnProof == doc.retired => row.native = "succeeded"

\* While Revit holds the consumed edit, Work never reverts below it.
NoRevertUnderRevit ==
    row.native # "none" => doc.v >= row.consumed

\* Only the consumed edit retires; a newer edit stays staged.
RetireConditional ==
    [][~doc.retired /\ doc'.retired => doc'.v = doc.v /\ doc.v = row.retire]_vars

\* The write applies the Work the dispatch gate read.
DispatchFresh ==
    [][row.phase = "armed" /\ row'.phase = "dispatched" => doc.v = row.consumed]_vars

\* Work stays editable while Revit runs.
WorkNotLocked == row.native = "running" /\ gen < MaxGen /\ StoreQuiet =>
    ENABLED (Edit /\ CommandFrame)

\* A landed write's retirement completes after any crash.
RetiresAfterCrash == row.native = "succeeded" ~> row.phase = "retired"

\* A committed Save As record always drains.
MoveDrains == pending # {} ~> pending = {}

\* Once every route's Work moved, the shell publishes the successor key.
ShellInstalls ==
    (\A r \in Routes : store[r].from = NONE /\ store[r].to = "w") ~> shell = "to"

\* A round trip moves no Work and still publishes the key Revit holds.
RoundTripInstalls == revitKey = "back" ~> shell = "back"

\* The executor body runs once per row; recovery never enters it, not even to replay an answer.
NoReentry == entries <= 1

\* Every admitted row ends: retired, refused before dispatch, or unknown without retiring.
Settles == row.phase \in {"armed", "dispatched", "answered"} ~>
               row.phase \in {"retired", "refused", "unknown", "incomplete"}

ViewAll == vars
====
