---- MODULE WorkCommitRefinesContract ----
\* @audience dev-internal
\* WorkCommit.tla Part C refines WorkCommitContract: one command row, its Revit write count, and
\* the Work cell it consumed. Part S (Save As) moves no command state, so it stutters here.
EXTENDS WorkCommit

Command == "cmd"

Abs == INSTANCE WorkCommitContract WITH
    Commands <- {Command},
    minted <- gen,
    workVersion <- doc.v,
    staged <- ~doc.retired,
    consumed <- [c \in {Command} |-> row.consumed],
    landed <- [c \in {Command} |-> revit]

\* Abs!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
RefinesInit == Abs!ContractInit
RefinesContract == [][Abs!ContractNext]_Abs!contractVars
====
