---- MODULE KernelObligation ----
\* Shared Platonic Law 2 (Round 4 — Extracted from Suite-Wide Cold Audit A2/D-A1).
\*
\* Unifies the six partial obligation lifecycles across Pe.Tools (Demand cells and flights,
\* Publications, RouteViewStore.pending, ActionJournal, BridgeDispatcher):
\*   1. Join/release refcount lease: abort occurs iff last consumer releases.
\*   2. Settle-once terminal lattice: terminal record (with honest label) is retained
\*      until drained and never reverts or mutates to a conflicting terminal verdict.
\*   3. Algebraic frame accounting: recv = owed + buffered + answered + lost.
\*   4. Derived notices: UI/operator notices are pure projections of current state,
\*      never independently writable flags that can drift or be forgotten.
\*
\* Standard modules only (plain TLC v2.19 compatible, zero CommunityModules).

EXTENDS Naturals

ObligationTerminalPhases ==
    {"settled", "rendered", "succeeded", "failed", "refused",
     "cancelled", "stale", "expired", "aborted", "incomplete", "unknown"}

IsObligationTerminal(phase) ==
    phase \in ObligationTerminalPhases

\* Refcount lease law: an obligation enters "aborted" only when zero live consumers remain.
RefcountAbortLaw(consumers, phase) ==
    (phase = "aborted") => (consumers = 0)

\* Settle-once law: once an obligation reaches a terminal phase with a recorded verdict,
\* subsequent steps must preserve both (unless explicitly refined under a documented rule).
SettleOnceLaw(prevPhase, nextPhase, prevResult, nextResult) ==
    IsObligationTerminal(prevPhase) =>
        /\ nextPhase = prevPhase
        /\ nextResult = prevResult

\* Algebraic frame-accounting conservation law (from KernelCustody):
\* every received request/frame is accounted for across owed, buffered, answered, or lost.
FrameAccountingConserved(recv, owed, buffered, answered, lost) ==
    recv = owed + buffered + answered + lost

\* Single-owner / mutual-exclusion helper over a map from slots/instances to owner tokens.
UniqueNonNoneOwner(ownerMap, noneToken) ==
    \A x, y \in DOMAIN ownerMap :
        (ownerMap[x] # noneToken /\ ownerMap[x] = ownerMap[y]) => x = y

====
