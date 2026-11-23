---- MODULE TraceKernelComposition ----
EXTENDS Naturals, Sequences

CONSTANT Trace
VARIABLES cursor, version, activeView, views, valid
vars == <<cursor, version, activeView, views, valid>>
K7 == INSTANCE KernelComposition WITH Drift <- "none", s <- <<>>

TraceInit ==
    /\ Len(Trace) > 0
    /\ cursor = 0 /\ version = 0 /\ activeView = 0
    /\ views = {} /\ valid = TRUE

TraceNext ==
    \/ cursor = Len(Trace) /\ UNCHANGED vars
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ LET event == Trace[cursor + 1]
              id == event.id
          IN CASE event.action = "publish" ->
                  /\ version' = event.version /\ activeView' = id
                  /\ views' = views \cup {id}
                  /\ valid' = (id \notin views) /\ event.version = version + 1
               [] event.action = "dispatch" ->
                  /\ UNCHANGED <<version, activeView, views>>
                  /\ valid' = (event.accepted =
                      K7!FrameViewAllowed(id \in views, <<id, event.version>>, <<activeView, version>>))
               [] OTHER -> /\ UNCHANGED <<version, activeView, views>>
                           /\ valid' = FALSE

TraceConforms == valid
====
