---- MODULE ClosedCutRefinesContract ----
\* @audience dev-internal
\* ShellReadings.tla refines ClosedCutContract: the host cut is the journal length; the reader is
\* the browser display, closed when it is a ready cut whose bases and values are one journal entry.
EXTENDS ShellReadings

ShownAt == {i \in 1..Len(journal) : /\ journal[i].bases = Bases(browser.shown)
                                    /\ journal[i].values = Values(browser.shown)}

Abs == INSTANCE ClosedCutContract WITH
    hostCut <- Len(journal),
    readerCut <- IF ShownAt = {} THEN 0 ELSE CHOOSE i \in ShownAt : TRUE,
    readerClosed <- CutReady(browser.shown) /\ ShownAt # {}

\* Abs!ContractSpec, split so TLC names each half: a violated step reports RefinesContract
\* (TLC names an action property only when the definition is exactly [][A]_v).
RefinesInit == Abs!ContractInit
RefinesContract == [][Abs!ContractNext]_Abs!contractVars
====
