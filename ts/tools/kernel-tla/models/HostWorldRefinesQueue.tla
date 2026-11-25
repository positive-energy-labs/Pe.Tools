---- MODULE HostWorldRefinesQueue ----
\* @audience dev-internal
\* HostWorld.tla refines the SDK's RevitQueueContract on r1's first incarnation. Every op slot r1
\* queued directly (read, write, preview) during incarnation 1 is a contract op.
\*   health: HostWorld "hung" and "modal" are a call that has not returned, which the SDK still calls
\*     responsive; "blocked" is the SDK's abandon decision, which HostWorld does not model, so Refuse
\*     and BlockRunning are never taken here (SdkQueueLadderRefinesContract carries them).
\*   incarnation: SessionResetRevit from "hung" kills and restarts in one step, so the contract sees
\*     r1's first process end there and stays crashed; later incarnations are not projected.
\*   held acts (sync, apply_back) are left out: an approval can straddle a reset and enter the next
\*     incarnation's queue under an incarnation-1 fence, which this projection cannot place.
\*   receipt: HostWorld keeps only the SDK's landed fact, no wire verdict, so SealReceipt is not taken.
\* ponytail: one Revit, one incarnation; project r2/r3 or later incarnations when a law depends on it.
EXTENDS HostWorld

Direct == {"read", "write", "preview"}
InC(i) == ops[i].revit = "r1" /\ ops[i].kind \in Direct /\ ops[i].fInc = 1

OpStateOf(i) ==
    CASE ~InC(i)                                       -> "idle"
      [] revitRunning["r1"] = i                        -> "running"
      [] ops[i].stage = "queued"                       -> "queued"
      [] ops[i].stage \in {"in_revit", "committed", "previewed"} -> "done"  \* in_revit off-thread: landed while the host was down
      [] ops[i].stage = "cancelled"                    -> IF ops[i].appliedDoc # NONE THEN "done" ELSE "evicted"
      [] ops[i].stage \in {"refused_stale", "refused_closed"} -> "evicted"  \* the fence gate dequeues it
      [] ops[i].stage = "abandoned"                    -> "lost"
      [] OTHER                                         -> "idle"

C == INSTANCE RevitQueueContract WITH
    Ops <- 1..MaxOps,
    NONE <- NO_OP,
    health <- IF revitPhase["r1"] = "crashed" \/ revitInc["r1"] > 1 THEN "crashed" ELSE "responsive",
    running <- IF revitRunning["r1"] # NO_OP /\ InC(revitRunning["r1"]) THEN revitRunning["r1"] ELSE NO_OP,
    queued <- {i \in 1..MaxOps : InC(i) /\ ops[i].stage = "queued"},
    opState <- [i \in 1..MaxOps |-> OpStateOf(i)],
    receipt <- [i \in 1..MaxOps |-> IF InC(i) THEN "started" ELSE "none"]

\* C!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
\* Step tests the stutter first: most HostWorld steps leave r1's queue alone, and TLC evaluates a
\* disjunction left to right, so this is [][C!ContractNext]_C!contractVars in two thirds the time.
Step == UNCHANGED C!contractVars \/ C!ContractNext
RefinesInit == C!ContractInit
RefinesContract == [][Step]_C!contractVars
====
