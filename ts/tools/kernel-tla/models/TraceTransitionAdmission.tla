---- MODULE TraceTransitionAdmission ----
EXTENDS TransitionMonitor

\* The checked-in rows come from admission.test.ts via @pe/runtime/trace-port.
\* Set PE_ADMISSION_TRACE to capture the rows again. The test checks them by default.
Captured == <<
  <<"claim", <<<<"A">>, 1, <<<<1, "NONE", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "A", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"roster-ready", <<<<"A">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "A", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "A", "ready", <<"A", "A">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"Open", <<<<"A">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "A", "ready", <<"A", "A">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"pick", <<<<"A", "B">>, 1, <<<<1, "NONE", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "B", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"claim", <<<<"A", "B">>, 1, <<<<1, "B", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "B", "B", <<"NONE", "NONE">>>>>>, <<>>, "B", "loading", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"roster-ready", <<<<"A", "B">>, 1, <<<<1, "B", "B", <<"NONE", "NONE">>>>>>, <<>>, "B", "loading", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "B", "B", <<"NONE", "NONE">>>>>>, <<>>, "B", "ready", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"pick", <<<<"A", "B">>, 1, <<<<1, "B", "B", <<"NONE", "NONE">>>>>>, <<>>, "B", "ready", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "A", "B", <<"NONE", "NONE">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"claim", <<<<"A", "B">>, 1, <<<<1, "A", "B", <<"NONE", "NONE">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "A", "loading", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"roster-ready", <<<<"A", "B">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "A", "loading", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A", "B">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "A", "ready", <<"A", "A">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"Close", <<<<"A", "B">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "A", "ready", <<"A", "A">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"request-push", <<<<"A">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<"A", <<"A", "A">>>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"settle-push", <<<<"A">>, 1, <<<<1, "A", "A", <<"A", "A">>>>>>, <<"A", <<"A", "A">>>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"A">>, 2, <<<<1, "A", "A", <<"A", "A">>>>, <<2, "A", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>>>,
  <<"SaveAs", <<<<"A">>, 2, <<<<1, "A", "A", <<"A", "A">>>>, <<2, "A", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"A", "A">>, <<"NONE", "NONE">>, <<"NONE", "NONE">>>>>>, <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"traverse", <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"claim", <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "C", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"roster-ready", <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "C", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "C", "ready", <<"A", "A">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"traverse", <<<<"C">>, 1, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "C", "ready", <<"A", "A">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"claim", <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "NONE", <<"A", "A">>>>>>, <<>>, "NONE", "idle", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "C", <<"A", "A">>>>>>, <<>>, "C", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>,
  <<"roster-ready", <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "C", <<"A", "A">>>>>>, <<>>, "C", "loading", <<"NONE", "NONE">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>, <<<<"C">>, 2, <<<<1, "C", "C", <<"A", "A">>>>, <<2, "C", "C", <<"A", "A">>>>>>, <<>>, "C", "ready", <<"A", "A">>, <<<<"NONE", "NONE">>, <<"NONE", "NONE">>, <<"A", "A">>>>>>>>
>>

VARIABLE index
replayVars == <<mvars, index>>
Fields(entry) == <<entry.plan, entry.focus>>
ToSetSequence(s) ==
  SelectSeq(<<"A", "B", "C">>, LAMBDA k : k \in s)

Observe ==
  <<ToSetSequence(docs), cursor,
    [i \in 1..Len(hist) |-> <<hist[i].id, hist[i].pin, hist[i].key, Fields(hist[i])>>],
    IF pushRequest = NoPush THEN NoPush ELSE <<pushRequest[1], <<pushRequest[2], pushRequest[3]>>>>,
    admKey, roster, <<AdmittedPlan, AdmittedFocus>>,
    <<Fields(place["A"]), Fields(place["B"]), Fields(place["C"])>>>>

Action(kind) ==
  CASE kind = "claim" -> Commit
    [] kind = "roster-ready" -> RosterReady
    [] kind = "pick" -> Picker
    [] kind = "request-push" -> RequestPush
    [] kind = "settle-push" -> SettlePush
    [] kind = "Open" -> OpenDoc
    [] kind = "Close" -> CloseDoc
    [] kind = "SaveAs" -> SaveAs
    [] kind = "traverse" -> Back \/ Forward
    [] OTHER -> FALSE

ReplayInit == InitOneEntry /\ MInit /\ index = 1 /\ Observe = Captured[1][2]
ReplayNext ==
  \/ index > Len(Captured) /\ UNCHANGED replayVars
  \/ /\ index <= Len(Captured)
     /\ LET event == Captured[index] IN
        /\ Observe = event[2]
        /\ Action(event[1]) /\ MNext
        /\ Observe' = event[3]
     /\ index' = index + 1

ReplaySpec == ReplayInit /\ [][ReplayNext]_replayVars
====
