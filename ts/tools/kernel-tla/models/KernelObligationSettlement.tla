---- MODULE KernelObligationSettlement ----
EXTENDS KernelObligation

CONSTANT Drift

\* job, deadlineFired and retired drive the environment. terminal is the
\* obligation's only result. firstSignal and emissions are check-only.
VARIABLES job, deadlineFired, retired, terminal, firstSignal, emissions
vars == <<job, deadlineFired, retired, terminal, firstSignal, emissions>>

Verdict(signal) ==
    CASE signal = "resolve" -> "succeeded"
      [] signal \in {"throw", "reject"} -> "failed"
      [] signal = "timeout" -> "expired"
      [] signal = "retire" -> "cancelled"

Init ==
    /\ job = "ready"
    /\ deadlineFired = FALSE
    /\ retired = FALSE
    /\ terminal = [phase |-> "pending", cause |-> "none"]
    /\ firstSignal = "none"
    /\ emissions = 0

Offer(signal) ==
    /\ firstSignal' = IF firstSignal = "none" THEN signal ELSE firstSignal
    /\ LET settled == IsObligationTerminal(terminal.phase)
           completion == signal \in {"resolve", "reject"}
           skipped == Drift = signal /\ (signal # "retire" \/ job = "waiting")
           proposed == [phase |-> Verdict(signal), cause |-> signal]
       IN /\ terminal' = IF skipped \/ (settled /\ ~(completion /\ Drift = "overwrite"))
                         THEN terminal ELSE proposed
          /\ emissions' = IF skipped \/ (settled /\ ~(completion /\ Drift = "emit_twice"))
                          THEN emissions
                          ELSE IF emissions < 2 THEN emissions + 1 ELSE emissions

InvokePromise ==
    /\ job = "ready"
    /\ terminal.phase = "pending"
    /\ job' = "waiting"
    /\ UNCHANGED <<deadlineFired, retired, terminal, firstSignal, emissions>>

Throw ==
    /\ job = "ready"
    /\ terminal.phase = "pending"
    /\ job' = "returned"
    /\ UNCHANGED <<deadlineFired, retired>>
    /\ Offer("throw")

Complete ==
    /\ job = "waiting"
    /\ job' = "returned"
    /\ UNCHANGED <<deadlineFired, retired>>
    /\ \E signal \in {"resolve", "reject"} : Offer(signal)

Timeout ==
    /\ job = "waiting"
    /\ ~deadlineFired
    /\ deadlineFired' = TRUE
    /\ UNCHANGED <<job, retired>>
    /\ Offer("timeout")

Retire ==
    /\ ~retired
    /\ retired' = TRUE
    /\ UNCHANGED <<job, deadlineFired>>
    /\ Offer("retire")

Done == IsObligationTerminal(terminal.phase) /\ UNCHANGED vars

Start == InvokePromise \/ Throw
Next == Start \/ Complete \/ Timeout \/ Retire \/ Done

\* The deadline eventually fires if nothing else settles. A waiting producer
\* need never complete. Completion may still arrive after timeout or retirement.
Spec == Init /\ [][Next]_vars /\ WF_vars(Start) /\ WF_vars(Timeout)

SettlesOnSignal ==
    firstSignal # "none" => IsObligationTerminal(terminal.phase) /\ emissions >= 1

OneEmission == emissions <= 1

RetainsFirstVerdict ==
    IsObligationTerminal(terminal.phase) =>
        SettleOnceLaw(Verdict(firstSignal), terminal.phase, firstSignal, terminal.cause)

EventuallySettled == <>IsObligationTerminal(terminal.phase)
====
