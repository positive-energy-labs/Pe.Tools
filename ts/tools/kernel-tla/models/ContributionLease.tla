--------------------------- MODULE ContributionLease ---------------------------
\* S6 contribution lease (MAP.md S6 row; plan-check E).
\*
\* One contribution (one route/slot identity), two generations: generation 2
\* is the replacement for generation 1. Fiber states (Cordis) mapped onto the
\* owned lease:
\*   pending   -- handle minted by Acquire's caller, not yet acquired
\*   loading   -- Acquire done, declarations not yet visible
\*   active    -- Publish done: slot/band declarations, portal/option child
\*                publishers and pane-header refs are visible and executable
\*   failed    -- load failed; the lease obligation settles here (Law 2)
\*   unloading -- Retire done: withdrawn, children collapsed, settled once;
\*                async dispose / React unmount may still be outstanding
\*   disposed  -- unloading finished; terminal
\*
\* Every effect carries an explicit generation handle (no ambient kernel
\* access): Publish, Dispatch, Retire and LateCleanup all present `g`, and
\* Dispatch executes only when the presented handle is the registry's
\* active generation. `activeGen` is the single executable lookup (the
\* eager/unleased lookup of plan-check E Lifetime gap 1, made lease-owned):
\* withdrawal clears it, so a withdrawn contribution is not executable by
\* any path.
\*
\* Ruling on the MAP question -- can a new lease become active while the old
\* one is still unloading? YES, under a generation-fenced handoff, and NO
\* while the old one is still active. Publish requires no other generation
\* to be active, but an unloading predecessor is fine because Retire already
\* withdrew it (activeGen cleared, declarations unpublished, children
\* collapsed, obligation settled). What makes overlap safe is the fence:
\* LateCleanup(g) may touch only generation g's own entries, never the
\* registry entries now owned by a newer active generation. The mutants
\* prove both failure modes of the naive alternatives: DoubleActive
\* (activating before withdrawal -> two owners of one slot identity) and
\* LateCleanupClobber (overlap with unfenced cleanup -> the old lease's
\* late callback unpublishes the new lease). Strict serialization until
\* disposed is therefore not required; withdrawal-then-fenced-overlap is.
\*
\* `journal` is the action journal's last execution stamp: the presented
\* generation and the registry's active generation at execution time. It is
\* stamped at Dispatch and never restamped, so a stale execution stays
\* visible after later legitimate state changes.
\*
\* Drift selects one injected defect per mutant config; "none" is the design.

EXTENDS Naturals, KernelObligation

CONSTANT Drift

Gens == {1, 2}
FiberStates == {"pending", "loading", "active", "failed", "unloading", "disposed"}

VARIABLES st, pub, child, settles, activeGen, journal, nextGen
vars == <<st, pub, child, settles, activeGen, journal, nextGen>>

Init ==
    /\ st = [g \in Gens |-> "pending"]
    /\ pub = [g \in Gens |-> FALSE]
    /\ child = [g \in Gens |-> FALSE]
    /\ settles = [g \in Gens |-> 0]
    /\ activeGen = 0
    /\ journal = [gen |-> 0, activeAtExec |-> 0]
    /\ nextGen = 1

\* Acquire: pending -> loading. Generations are minted in order; acquiring
\* the replacement while its predecessor is active or unloading is allowed
\* (loading owns nothing executable).
Acquire(g) ==
    /\ g = nextGen
    /\ st[g] = "pending"
    /\ st' = [st EXCEPT ![g] = "loading"]
    /\ nextGen' = nextGen + 1
    /\ UNCHANGED <<pub, child, settles, activeGen, journal>>

\* Publish: loading -> active, declarations and child publishers become
\* visible and this generation becomes the executable lookup, atomically.
\* Blocked while another generation is active (withdrawal must precede
\* activation); an unloading predecessor does not block (fenced handoff).
Publish(g) ==
    /\ st[g] = "loading"
    /\ Drift = "double_active" \/ \A h \in Gens : st[h] # "active"
    /\ st' = [st EXCEPT ![g] = "active"]
    /\ pub' = [pub EXCEPT ![g] = TRUE]
    /\ child' = [child EXCEPT ![g] = TRUE]
    /\ activeGen' = g
    /\ UNCHANGED <<settles, journal, nextGen>>

\* Load failure settles the lease obligation exactly once (Law 2); a later
\* Retire of the failed lease must not settle it again.
LoadFail(g) ==
    /\ st[g] = "loading"
    /\ st' = [st EXCEPT ![g] = "failed"]
    /\ settles' = [settles EXCEPT ![g] = 1]
    /\ UNCHANGED <<pub, child, activeGen, journal, nextGen>>

\* Dispatch: the caller presents a retained action ref carrying generation
\* g. It executes (and is journal-stamped) only if g is the active
\* generation. The stale_dispatch defect executes retained refs of
\* unloading/disposed/failed generations anyway.
Dispatch(g) ==
    /\ \/ g = activeGen /\ st[g] = "active"
       \/ Drift = "stale_dispatch" /\ st[g] \in {"unloading", "disposed", "failed"}
    /\ journal' = [gen |-> g, activeAtExec |-> activeGen]
    /\ UNCHANGED <<st, pub, child, settles, activeGen, nextGen>>

\* Retire: active/loading/failed -> unloading. Withdrawal (executable lookup
\* cleared, declarations unpublished), recursive child collapse (C2: child
\* slot declarations, portal/option publishers, pane-header refs), and the
\* settle-once emission happen in this one step, before unloading begins.
Retire(g) ==
    /\ st[g] \in {"active", "loading", "failed"}
    /\ st' = [st EXCEPT ![g] = "unloading"]
    /\ pub' = [pub EXCEPT ![g] = IF Drift = "keep_published" THEN @ ELSE FALSE]
    /\ child' = [child EXCEPT ![g] = IF Drift = "no_collapse" THEN @ ELSE FALSE]
    /\ activeGen' = IF Drift = "skip_withdraw" THEN activeGen
                    ELSE IF activeGen = g THEN 0 ELSE activeGen
    /\ settles' = [settles EXCEPT ![g] = IF @ = 0 THEN 1 ELSE @]
    /\ UNCHANGED <<journal, nextGen>>

FinishUnload(g) ==
    /\ st[g] = "unloading"
    /\ st' = [st EXCEPT ![g] = "disposed"]
    /\ UNCHANGED <<pub, child, settles, activeGen, journal, nextGen>>

\* Late cleanup: an async dispose callback or React unmount for generation g
\* firing after retire, failure, replacement or disposal. Generation-fenced
\* and idempotent in the design: it may clear only g's own (already
\* withdrawn) entries and never re-settles. The clobber defect deletes the
\* slot registration by identity regardless of owner, unpublishing the
\* newer active generation; the double_settle defect emits settlement again.
LateCleanup(g) ==
    /\ st[g] \in {"unloading", "disposed", "failed"}
    /\ pub' = IF Drift = "clobber" /\ activeGen # 0 /\ activeGen # g
              THEN [pub EXCEPT ![activeGen] = FALSE]
              ELSE [pub EXCEPT ![g] = FALSE]
    /\ child' = [child EXCEPT ![g] = FALSE]
    /\ settles' = IF Drift = "double_settle" /\ settles[g] < 2
                  THEN [settles EXCEPT ![g] = @ + 1]
                  ELSE settles
    /\ activeGen' = IF activeGen = g THEN 0 ELSE activeGen
    /\ UNCHANGED <<st, journal, nextGen>>

Wait == UNCHANGED vars

Next ==
    \/ Wait
    \/ \E g \in Gens :
         \/ Acquire(g) \/ Publish(g) \/ LoadFail(g) \/ Dispatch(g)
         \/ Retire(g) \/ FinishUnload(g) \/ LateCleanup(g)

TypeOK ==
    /\ st \in [Gens -> FiberStates]
    /\ pub \in [Gens -> BOOLEAN]
    /\ child \in [Gens -> BOOLEAN]
    /\ settles \in [Gens -> 0..2]
    /\ activeGen \in 0..2
    /\ journal \in [gen : 0..2, activeAtExec : 0..2]
    /\ nextGen \in 1..3

\* One slot identity has at most one active owner at a time.
SingleActiveLease ==
    \A g, h \in Gens : (st[g] = "active" /\ st[h] = "active") => g = h

\* The executable lookup admits only an active generation; once a lease
\* leaves active, no lookup path can execute it.
ExecutableOnlyWhenActive ==
    activeGen = 0 \/ st[activeGen] = "active"

\* A journaled execution presented the then-active generation: stale refs
\* from unloading, failed, replaced or disposed leases never execute.
StaleRefNeverExecutes ==
    journal.gen = 0 \/ journal.activeAtExec = journal.gen

\* Retiring collapses every child resource on the same axis; no child
\* publisher survives into unloading or disposal.
RetireCollapsesChildren ==
    \A g \in Gens : st[g] \in {"unloading", "disposed"} => ~child[g]

\* Withdrawn generations have no visible declarations.
WithdrawnNotPublished ==
    \A g \in Gens : st[g] # "active" => ~pub[g]

\* Law 2 (KernelObligation settle-once): every lease that failed, is
\* unloading or is disposed has settled, and none settles more than once
\* across failure, retire, replacement and late cleanup.
SettleExactlyOnce ==
    \A g \in Gens :
        /\ settles[g] <= 1
        /\ st[g] \in {"failed", "unloading", "disposed"} => settles[g] = 1

\* An active generation's declarations stay published; a predecessor's late
\* cleanup cannot unpublish (clobber) the newer lease that replaced it.
ActiveRemainsPublished ==
    \A g \in Gens : st[g] = "active" => pub[g]

=============================================================================
