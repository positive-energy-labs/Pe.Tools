---- MODULE FenceAuthorityRefinesFence ----
\* @audience dev-internal
\* SDK fcf7b14. Project only the receiving process's native roster and the
\* original captured act. Delivery, replay, await, unknown answers, and
\* later callback turns leave this projection unchanged.
EXTENDS FenceAuthority

C == INSTANCE DocFenceContract WITH
    Keys <- Keys,
    Fences <- Fences,
    ActIds <- RequestIds,
    open <- LocalOpen,
    acts <- [id \in RequestIds |->
               IF act.state = "idle" THEN [state |-> "idle", key |-> "", fence |-> <<>>]
               ELSE act]

Step == UNCHANGED C!contractVars \/ C!ContractNext
RefinesInit == C!ContractInit
RefinesContract == [][Step]_C!contractVars
====
