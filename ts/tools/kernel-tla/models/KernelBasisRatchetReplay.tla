---- MODULE KernelBasisRatchetReplay ----
EXTENDS KernelBasis, KernelObligation

CONSTANT Events
VARIABLES cursor, scopes, valid

NoReading == [basis |-> [incarnation |-> 0, epoch |-> 0, rev |-> 0], kind |-> "none"]
Empty == [reading |-> NoReading, job |-> "unopened", terminal |-> "pending", record |-> 0]
Signals == {"resolve", "throw", "reject", "timeout", "retire"}
Sources == {Events[i].source : i \in 1..Len(Events)}

Init ==
    /\ cursor = 0
    /\ scopes = [source \in Sources |-> Empty]
    /\ valid = TRUE

Stamp(value) == MkBasis(value.incarnation, value.epoch, value.rev)

NextReading(previous, incoming) ==
    IF previous.kind = "none" \/ BasisLt(Stamp(previous.basis), Stamp(incoming.basis))
    THEN incoming ELSE previous

NextObligation(scope, signal) ==
    [scope EXCEPT
        !.job = CASE signal = "open" -> "ready"
                  [] signal = "waiting" -> "waiting"
                  [] signal \in {"resolve", "throw", "reject"} -> "returned"
                  [] OTHER -> @,
        !.terminal = IF @ = "pending" /\ signal \in Signals THEN signal ELSE @]

LegalSignal(scope, signal) ==
    CASE signal = "open" -> scope.job = "unopened"
      [] signal \in {"waiting", "throw"} -> scope.job = "ready"
      [] signal \in {"resolve", "reject"} -> scope.job = "waiting"
      [] signal = "timeout" -> scope.job \in {"waiting", "returned"}
      [] signal = "retire" -> scope.job # "unopened"
      [] OTHER -> FALSE

NextRecord(scope, event) == IF scope.record = 0 THEN event.attempt ELSE scope.record

Advance(scope, event) ==
    CASE event.kind = "basis" -> [scope EXCEPT !.reading = NextReading(@, event.incoming)]
      [] event.kind = "obligation" -> NextObligation(scope, event.signal)
      [] event.kind = "set-aside" -> [scope EXCEPT !.record = NextRecord(scope, event)]
      [] OTHER -> scope

Matches(before, after, event) ==
    CASE event.kind = "basis" ->
           /\ event.incoming.kind \in {"success", "failure"}
           /\ event.current = after.reading
      [] event.kind = "obligation" ->
           /\ LegalSignal(before, event.signal)
           /\ event.terminal = after.terminal
           /\ event.emitted = (before.terminal = "pending" /\ after.terminal # "pending")
      [] event.kind = "set-aside" ->
           /\ event.attempt # 0
           /\ event.retained = after.record
           /\ event.wrote = (before.record = 0)
      [] event.kind = "notices" ->
           LET hasNotice == event.expose /\ event.retained # 0
           IN /\ (event.recorded => event.retained = before.record)
              /\ event.count = (IF hasNotice THEN 1 ELSE 0)
              /\ event.shown = (IF hasNotice THEN event.retained ELSE 0)
      [] OTHER -> FALSE

ReplayOne ==
    /\ cursor < Len(Events)
    /\ LET event == Events[cursor + 1]
           prior == scopes[event.source]
           next == Advance(prior, event)
       IN /\ scopes' = [scopes EXCEPT ![event.source] = next]
          /\ valid' = (valid /\ Matches(prior, next, event))
    /\ cursor' = cursor + 1

Done == cursor = Len(Events) /\ UNCHANGED <<cursor, scopes, valid>>
Next == ReplayOne \/ Done

TraceConforms ==
    /\ Len(Events) > 0
    /\ valid
    /\ (cursor = Len(Events) =>
           \A id \in Sources : scopes[id].job # "unopened" => scopes[id].terminal # "pending")
====
