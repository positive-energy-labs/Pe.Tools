---- MODULE HostWorldRefinesCut ----
\* @audience dev-internal
\* HostWorld.tla refines ClosedCutContract: the host cut is cutRev; the reader is every view and
\* Pod together, closed when none is torn and all hold the same cut.
EXTENDS HostWorld

Abs == INSTANCE ClosedCutContract WITH
    hostCut <- cutRev,
    readerCut <- consumers[CHOOSE c \in Consumers : TRUE].cut,
    readerClosed <- \A c, o \in Consumers : ~consumers[c].torn /\ consumers[c].cut = consumers[o].cut

\* Abs!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
RefinesInit == Abs!ContractInit
RefinesContract == [][Abs!ContractNext]_Abs!contractVars
====
