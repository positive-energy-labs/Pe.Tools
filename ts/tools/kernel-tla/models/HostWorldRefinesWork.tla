---- MODULE HostWorldRefinesWork ----
\* @audience dev-internal
\* HostWorld.tla refines WorkCommitContract on d_main's Work: every op slot holding a d_main write
\* is a command. A Save As moves the Work to d_saveas and leaves d_main ownerless; that Work is
\* relocated, not retired, so the projection keeps it staged (HostWorld NoClobberNewerWork exempts
\* owner = NONE for the same reason).
EXTENDS HostWorld

MainWrite(i) == ops[i].kind = "write" /\ ops[i].doc = "d_main"

Abs == INSTANCE WorkCommitContract WITH
    Commands <- 1..MaxOps,
    minted <- work["d_main"].version,
    workVersion <- work["d_main"].version,
    staged <- work["d_main"].staged \/ work["d_main"].owner = NONE,
    consumed <- [i \in 1..MaxOps |-> IF MainWrite(i) THEN ops[i].consumedVersion ELSE 0],
    landed <- [i \in 1..MaxOps |-> IF MainWrite(i) THEN ops[i].landed ELSE 0]

\* Abs!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
RefinesInit == Abs!ContractInit
RefinesContract == [][Abs!ContractNext]_Abs!contractVars
====
