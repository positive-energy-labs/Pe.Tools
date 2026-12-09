---- MODULE TraceWorkCommit ----
\* Replays the work-move and work-retire events that pe-db-work.ts and action-journal.ts emit
\* through trace-port.ts (WorkCommit.tla on real bytes). A Save As moves every route's Work in one
\* pe.db transaction, so a commit is the whole move; a capture may span host restarts.
EXTENDS Naturals, Sequences

CONSTANT Trace
VARIABLES cursor, committed, window, shelled, valid
vars == <<cursor, committed, window, shelled, valid>>

Init == cursor = 0 /\ committed = FALSE /\ window = FALSE /\ shelled = FALSE /\ valid = TRUE

Step(event) ==
    CASE event.kind = "work-move" /\ event.phase = "commit" ->
           \* NoSplit: one transaction names every route. A capture with a shell moves Work only
           \* inside a Save As window, once per window: publication needs it.
           /\ valid' = (Len(event.routes) > 0 /\ (shelled => window /\ ~committed))
           /\ committed' = TRUE
           /\ UNCHANGED <<window, shelled>>
      [] event.kind = "shell-lineage" /\ event.applying ->
           /\ valid' = ~window
           /\ window' = TRUE
           /\ shelled' = TRUE
           /\ committed' = FALSE
      [] event.kind = "shell-lineage" ->
           /\ valid' = window
           /\ window' = FALSE
           /\ UNCHANGED <<committed, shelled>>
      [] event.kind = "shell-commit" ->
           \* ShellFollowsStore: the shell publishes nothing while a Save As window is open.
           /\ valid' = ~window
           /\ UNCHANGED <<committed, window, shelled>>
      [] event.kind = "work-retire" ->
           \* A retirement runs from recorded data and never retires more than it asked.
           /\ valid' = (event.via \in {"attempt", "recovery"} /\ event.paths > 0 /\
                        event.retired <= event.paths)
           /\ UNCHANGED <<committed, window, shelled>>
      [] event.kind = "capture" ->
           \* A capture ends with its window closed; the next one starts unshelled.
           /\ valid' = ~window
           /\ shelled' = FALSE
           /\ UNCHANGED <<committed, window>>
      [] OTHER -> /\ valid' = FALSE /\ UNCHANGED <<committed, window, shelled>>

Next ==
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ Step(Trace[cursor + 1])
    \/ cursor = Len(Trace) /\ UNCHANGED vars

TraceConforms == valid /\ (cursor = Len(Trace) => ~window)
====
