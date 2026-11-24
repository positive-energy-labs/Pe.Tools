---- MODULE TraceWorkCommit ----
\* Replays the work-move and work-retire events that route-document-store.ts and action-journal.ts
\* emit through trace-port.ts (WorkCommit.tla on real bytes). A capture spans host restarts: the
\* committed record outlives the process, so its replays may repeat after a crash.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Trace
VARIABLES cursor, record, moved, window, shelled, valid
vars == <<cursor, record, moved, window, shelled, valid>>

RouteSet(routes) == {routes[i] : i \in 1..Len(routes)}

Init == cursor = 0 /\ record = {} /\ moved = {} /\ window = FALSE /\ shelled = FALSE /\ valid = TRUE

Step(event) ==
    CASE event.kind = "work-move" /\ event.phase = "commit" ->
           \* NoSplit: one record names every route, and none is committed over a pending one.
           \* A capture with a shell moves Work only inside a Save As window: publication needs it.
           /\ valid' = (record = {} /\ Len(event.routes) > 0 /\ (shelled => window))
           /\ record' = RouteSet(event.routes)
           /\ moved' = {}
           /\ UNCHANGED <<window, shelled>>
      [] event.kind = "work-move" /\ event.phase = "replay" ->
           /\ valid' = (event.route \in record)
           /\ moved' = moved \cup {event.route}
           /\ UNCHANGED <<record, window, shelled>>
      [] event.kind = "work-move" /\ event.phase = "drained" ->
           \* The record is removed only after every route it names has moved.
           /\ valid' = (record # {} /\ moved = record)
           /\ record' = {}
           /\ moved' = {}
           /\ UNCHANGED <<window, shelled>>
      [] event.kind = "shell-lineage" /\ event.applying ->
           /\ valid' = ~window
           /\ window' = TRUE
           /\ shelled' = TRUE
           /\ UNCHANGED <<record, moved>>
      [] event.kind = "shell-lineage" ->
           \* ShellFollowsStore: a window commits only over a drained store.
           /\ valid' = (window /\ (event.outcome.kind = "commit" => record = {}))
           /\ window' = FALSE
           /\ UNCHANGED <<record, moved, shelled>>
      [] event.kind = "shell-commit" ->
           \* The shell publishes nothing while a Save As window is open.
           /\ valid' = ~window
           /\ UNCHANGED <<record, moved, window, shelled>>
      [] event.kind = "work-retire" ->
           \* A retirement runs from recorded data and never retires more than it asked.
           /\ valid' = (event.via \in {"attempt", "recovery"} /\ event.paths > 0 /\
                        event.retired <= event.paths)
           /\ UNCHANGED <<record, moved, window, shelled>>
      [] event.kind = "capture" ->
           \* A capture ends with its window closed; the next one starts unshelled.
           /\ valid' = ~window
           /\ shelled' = FALSE
           /\ UNCHANGED <<record, moved, window>>
      [] OTHER -> /\ valid' = FALSE /\ UNCHANGED <<record, moved, window, shelled>>

Next ==
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ Step(Trace[cursor + 1])
    \/ cursor = Len(Trace) /\ UNCHANGED vars

\* MoveDrains on the capture: every committed record drained by its end.
TraceConforms == valid /\ (cursor = Len(Trace) => record = {} /\ ~window)
====
