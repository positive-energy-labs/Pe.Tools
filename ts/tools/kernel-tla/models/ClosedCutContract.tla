---- MODULE ClosedCutContract ----
\* The closed-cut law ShellReadings.tla and HostWorld.tla share, refined by ClosedCutRefinesContract
\* and HostWorldRefinesCut. The host publishes one monotonically advancing sequence of closed cuts;
\* a reader (the browser display, or every view and Pod together) only ever holds one whole cut the
\* host already published: never a mix of two cuts across domains or consumers, never a cut ahead of
\* the host, and never an older cut than the one it already showed.
EXTENDS Naturals

VARIABLES hostCut, readerCut, readerClosed
contractVars == <<hostCut, readerCut, readerClosed>>

ContractInit ==
    /\ hostCut \in Nat
    /\ readerCut \in 0..hostCut
    /\ readerClosed = TRUE

\* One commit closes the next cut; readers are untouched.
Publish ==
    /\ hostCut' = hostCut + 1
    /\ UNCHANGED <<readerCut, readerClosed>>

\* A reader moves forward to a whole published cut.
Observe ==
    /\ readerCut' \in readerCut..hostCut
    /\ readerClosed' = TRUE
    /\ UNCHANGED hostCut

ContractNext == Publish \/ Observe
ContractStep == [][ContractNext]_contractVars
ContractSpec == ContractInit /\ ContractStep

ContractSafety == readerClosed /\ readerCut <= hostCut
====
