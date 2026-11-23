---- MODULE TraceContributionLease ----
EXTENDS ContributionLease, Sequences

\* Captured from production code, not hand-written: the
\* "trace capture" test in ts/apps/web/src/shell/contributions.test.tsx
\* installs a RuntimeTraceSink, drives createContributionRegistry through
\* a replacement-overlap lifetime for one contribution object, and asserts
\* exactly this (action, generation) sequence from the emitted
\* contribution-lease trace events. This module replays that capture
\* through ContributionLease's own actions: every recorded step must be
\* enabled, every invariant must hold along the way, and TraceComplete
\* must be reached -- so a production transition the model forbids (or a
\* model guard the code no longer satisfies) fails here.
Trace == <<
  <<"acquire", 1>>, <<"complete-load", 1>>, <<"attach", 1>>, <<"publish", 1>>,
  <<"dispatch", 1>>, <<"retire", 1>>,
  <<"acquire", 2>>, <<"complete-load", 2>>, <<"publish", 2>>, <<"dispatch", 2>>,
  <<"teardown", 1>>, <<"finish-unload", 1>>, <<"late-cleanup", 1>>, <<"retire-again", 1>>,
  <<"retire", 2>>, <<"teardown", 2>>, <<"finish-unload", 2>>
>>

Step(name, g) ==
  CASE name = "acquire" -> Acquire(g)
    [] name = "complete-load" -> CompleteLoad(g)
    [] name = "fail-load" -> FailLoad(g)
    [] name = "attach" -> AttachChild(g)
    [] name = "detach" -> DetachChild(g)
    [] name = "publish" -> Publish(g)
    [] name = "dispatch" -> Dispatch(g)
    [] name = "retire" -> Retire(g)
    [] name = "retire-again" -> RetireAgain(g)
    [] name = "teardown" -> AsyncTeardown(g)
    [] name = "finish-unload" -> FinishUnload(g)
    [] name = "late-cleanup" -> LateCleanup(g)

VARIABLE traceIndex

ReplayInit == Init /\ traceIndex = 1

ReplayStep ==
  /\ traceIndex <= Len(Trace)
  /\ LET e == Trace[traceIndex] IN Step(e[1], e[2])
  /\ traceIndex' = traceIndex + 1

ReplayNext ==
  \/ ReplayStep
  \/ /\ traceIndex > Len(Trace)
     /\ UNCHANGED <<vars, traceIndex>>

ReplaySpec ==
  /\ ReplayInit
  /\ [][ReplayNext]_<<vars, traceIndex>>
  /\ WF_<<vars, traceIndex>>(ReplayStep)

TraceComplete == <>(traceIndex > Len(Trace))

====
