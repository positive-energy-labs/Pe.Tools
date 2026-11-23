---- MODULE TraceKernelComposition ----
EXTENDS Naturals, Sequences

CONSTANT Trace
VARIABLES cursor, version, activeView, views, receipts, pendingReceipt, valid
vars == <<cursor, version, activeView, views, receipts, pendingReceipt, valid>>
K7 == INSTANCE KernelComposition WITH Drift <- "none", s <- <<>>

TraceInit ==
    /\ Len(Trace) > 0
    /\ cursor = 0 /\ version = 0 /\ activeView = 0
    /\ views = {} /\ receipts = {} /\ pendingReceipt = 0 /\ valid = TRUE

TraceNext ==
    \/ cursor = Len(Trace) /\ UNCHANGED vars
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ LET event == Trace[cursor + 1]
              id == event.id
          IN CASE event.action = "publish" ->
                  /\ version' = event.version /\ activeView' = id
                  /\ views' = views \cup {id}
                  /\ UNCHANGED <<receipts, pendingReceipt>>
                  /\ valid' = (id \notin views) /\ event.version = version + 1
               [] event.action = "dispatch" ->
                  /\ UNCHANGED <<version, activeView, views, receipts>>
                  /\ pendingReceipt' = IF event.accepted THEN version + 1 ELSE 0
                  /\ valid' = (event.accepted =
                      K7!FrameViewAllowed(id \in views, <<id, event.version>>, <<activeView, version>>))
               [] event.action = "receipt" ->
                  /\ UNCHANGED <<version, activeView, views>>
                  /\ pendingReceipt' = 0
                  /\ receipts' = receipts \cup {<<id, event.version>>}
                  /\ valid' = /\ event.version = pendingReceipt
                              /\ event.version <= version
                              /\ \A r \in receipts : r[1] # id
               [] event.action = "undo" ->
                  /\ UNCHANGED <<version, activeView, views>>
                  /\ pendingReceipt' = 0
                  /\ receipts' = {r \in receipts : r[1] # id}
                  /\ valid' = (event.accepted = (<<id, version>> \in receipts))
               [] OTHER -> /\ UNCHANGED <<version, activeView, views, receipts, pendingReceipt>>
                           /\ valid' = FALSE

TraceConforms == valid
====
