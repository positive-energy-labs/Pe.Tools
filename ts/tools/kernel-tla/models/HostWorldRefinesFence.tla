---- MODULE HostWorldRefinesFence ----
\* @audience dev-internal
\* HostWorld.tla refines the SDK's DocFenceContract across every Revit and op slot. The roster is every
\* open doc, d_link included: a read on a link is fenced and admitted, and write scope (InScope) is a
\* refusal at intake that the contract allows. The fence is <<fInc, fOpenId, fEpoch>>.
\*   prepared: queued or held for the person; both still face the fence gate at DispatchHead.
\*   admitted: dispatched (in_revit and after); a cancel or abandon after dispatch stays admitted, told
\*     apart from a pre-dispatch one by appliedDoc, which only DispatchHead sets.
\*   A crash or reset that abandons queued ops while docs close is the contract's ChangeLive.
EXTENDS HostWorld

ActState(op) ==
    CASE op.stage \in {"queued", "held_for_human"}             -> "prepared"
      [] op.stage \in {"in_revit", "committed", "previewed"}   -> "admitted"
      [] op.stage \in {"cancelled", "abandoned"}               -> IF op.appliedDoc # NONE THEN "admitted" ELSE "refused"
      [] OTHER                                                 -> "refused"  \* refused_*, rejected_by_human

C == INSTANCE DocFenceContract WITH
    Keys <- Docs,
    Fences <- (1..MaxInc) \X (1..8) \X (0..2),  \* nextOpenId <= 6 under CheckConstraint, one step past it is 7
    ActIds <- 1..MaxOps,
    open <- {[key |-> d, fence |-> <<docs[d].inc, docs[d].openId, docs[d].epoch>>] : d \in {x \in Docs : docs[x].open}},
    acts <- [i \in 1..MaxOps |->
               IF ops[i].stage = "empty" THEN [state |-> "idle", key |-> "", fence |-> <<>>]
               ELSE [state |-> ActState(ops[i]), key |-> ops[i].doc,
                     fence |-> <<ops[i].fInc, ops[i].fOpenId, ops[i].fEpoch>>]]

\* C!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
\* Step tests the stutter first: most HostWorld steps move no fence or act, and TLC evaluates a
\* disjunction left to right.
Step == UNCHANGED C!contractVars \/ C!ContractNext
RefinesInit == C!ContractInit
RefinesContract == [][Step]_C!contractVars
====
