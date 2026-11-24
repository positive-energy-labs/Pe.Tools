---- MODULE TraceWorkCommit ----
\* Replays the work-move and work-retire events that route-document-store.ts and action-journal.ts
\* emit through trace-port.ts (WorkCommit.tla on real bytes). A capture spans host restarts: the
\* committed record outlives the process, so its replays may repeat after a crash.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Trace
VARIABLES cursor, record, moved, valid
vars == <<cursor, record, moved, valid>>

RouteSet(routes) == {routes[i] : i \in 1..Len(routes)}

Init == cursor = 0 /\ record = {} /\ moved = {} /\ valid = TRUE

Step(event) ==
    CASE event.kind = "work-move" /\ event.phase = "commit" ->
           \* NoSplit: one record names every route, and none is committed over a pending one.
           /\ valid' = (record = {} /\ Len(event.routes) > 0)
           /\ record' = RouteSet(event.routes)
           /\ moved' = {}
      [] event.kind = "work-move" /\ event.phase = "replay" ->
           /\ valid' = (event.route \in record)
           /\ moved' = moved \cup {event.route}
           /\ UNCHANGED record
      [] event.kind = "work-move" /\ event.phase = "drained" ->
           \* The record is removed only after every route it names has moved.
           /\ valid' = (record # {} /\ moved = record)
           /\ record' = {}
           /\ moved' = {}
      [] event.kind = "work-retire" ->
           \* A retirement runs from recorded data and never retires more than it asked.
           /\ valid' = (event.via \in {"attempt", "recovery"} /\ event.paths > 0 /\
                        event.retired <= event.paths)
           /\ UNCHANGED <<record, moved>>
      [] OTHER -> /\ valid' = FALSE /\ UNCHANGED <<record, moved>>

Next ==
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ Step(Trace[cursor + 1])
    \/ cursor = Len(Trace) /\ UNCHANGED vars

\* MoveDrains on the capture: every committed record drained by its end.
TraceConforms == valid /\ (cursor = Len(Trace) => record = {})
====
