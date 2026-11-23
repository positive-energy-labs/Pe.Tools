--------------------------- MODULE ContributionLease ---------------------------
\* S6 contribution lease (MAP.md S6 row; plan-check E), revised after the
\* sealed cold false-green read of f6258a02 (L26).
\*
\* One contribution (one route/slot identity), two generations; generation 2
\* replaces generation 1. Fiber states (Cordis) on the owned lease:
\*   pending -> loading -> active, loading -> failed, and
\*   active/loading/failed -> unloading -> disposed.
\*
\* Shared registry/outlet state (not per-generation booleans): one slot
\* identity has ONE physical home for each of
\*   activeGen  -- the leased executable lookup (who may dispatch)
\*   slotOwner  -- whose slot/band declarations occupy the shared outlet
\*   childOwner -- whose portal/option/pane-header child occupies the outlet
\*   eagerGen   -- the eager-glob discovery cache (registry.ts), which must
\*                 be lease-withdrawn too; Dispatch never consults it
\* Each holds a generation or 0. A generation's own state is its fiber
\* state, its terminal verdict (Law 2), whether a child lease is attached
\* (kid), whether an action ref was minted at Publish (refMinted), its
\* in-flight async load (loadPending/loaded), and its pending async
\* teardown work (pendingUnmount: async disposer / React unmount still
\* outstanding while "unloading").
\*
\* Races modelled, not assumed away:
\*   - retained refs are minted only at Publish, survive retire, and are
\*     presented to Dispatch later (capture is split from dispatch; the
\*     journal is stamped at execution and cleared when its gen retires)
\*   - async load completion/failure lands after Retire(loading): a late
\*     completion cannot publish, a late failure cannot overwrite the
\*     "retired" verdict (KernelObligation!SettleOnceLaw, checked as the
\*     action property VerdictSettleOnce)
\*   - re-entrant Retire on unloading/disposed is an idempotent no-op
\*   - children attach during loading or active; attach after retire is
\*     refused; retire and load-failure collapse attached children (C2)
\*   - retiring clears shared outlets synchronously (withdrawal), but the
\*     async teardown callback fires later; during that window the old
\*     lease is "unloading" while its replacement may already be active
\*
\* Ruling on the MAP question -- can a new lease become active while the
\* old one is still unloading? YES, under a generation-fenced handoff, and
\* NO while the old one is still active. Publish blocks only on another
\* ACTIVE generation, because Retire already withdrew the predecessor from
\* every shared outlet. The async teardown and any duplicate late cleanup
\* are generation-fenced: they clear a shared outlet only if it still names
\* their own generation. The mutants prove the two failure modes of the
\* naive alternatives on the shared state: DoubleActive (activate before
\* withdrawal -> two active owners) and LateCleanupClobber (unfenced sweep
\* during overlap -> the old lease clears the new lease's outlets).
\* ClobberActiveGen proves the symmetric fence on the executable lookup.
\* Strict serialization until disposed is not required.
\*
\* Drift selects one injected defect per mutant config; "none" is the design.

EXTENDS Naturals, KernelObligation

CONSTANT Drift

Gens == {1, 2}
FiberStates == {"pending", "loading", "active", "failed", "unloading", "disposed"}
Verdicts == {"none", "failed", "retired"}
PhaseOf(v) == IF v = "retired" THEN "cancelled" ELSE v

VARIABLES st, verdict, settles, kid, refMinted, loadPending, loaded,
          pendingUnmount, retireEcho, lateEcho,
          activeGen, slotOwner, childOwner, eagerGen, journal, nextGen
vars == <<st, verdict, settles, kid, refMinted, loadPending, loaded,
          pendingUnmount, retireEcho, lateEcho,
          activeGen, slotOwner, childOwner, eagerGen, journal, nextGen>>

Init ==
    /\ st = [g \in Gens |-> "pending"]
    /\ verdict = [g \in Gens |-> "none"]
    /\ settles = [g \in Gens |-> 0]
    /\ kid = [g \in Gens |-> FALSE]
    /\ refMinted = [g \in Gens |-> FALSE]
    /\ loadPending = [g \in Gens |-> FALSE]
    /\ loaded = [g \in Gens |-> FALSE]
    /\ pendingUnmount = [g \in Gens |-> FALSE]
    /\ retireEcho = [g \in Gens |-> FALSE]
    /\ lateEcho = [g \in Gens |-> FALSE]
    /\ activeGen = 0
    /\ slotOwner = 0
    /\ childOwner = 0
    /\ eagerGen = 0
    /\ journal = [gen |-> 0, activeAtExec |-> 0]
    /\ nextGen = 1

Acquire(g) ==
    /\ g = nextGen
    /\ st[g] = "pending"
    /\ st' = [st EXCEPT ![g] = "loading"]
    /\ loadPending' = [loadPending EXCEPT ![g] = TRUE]
    /\ nextGen' = nextGen + 1
    /\ UNCHANGED <<verdict, settles, kid, refMinted, loaded, pendingUnmount, retireEcho, lateEcho,
                   activeGen, slotOwner, childOwner, eagerGen, journal>>

\* Async load completion. If Retire(loading) won the race, the late
\* completion is fenced: it records nothing and can never publish.
CompleteLoad(g) ==
    /\ loadPending[g]
    /\ loadPending' = [loadPending EXCEPT ![g] = FALSE]
    \* The resurrect defect lets this late completion revive a disposed
    \* lease to active with its settled verdict intact.
    /\ IF Drift = "resurrect" /\ st[g] = "disposed"
       THEN /\ st' = [st EXCEPT ![g] = "active"]
            /\ loaded' = [loaded EXCEPT ![g] = TRUE]
            /\ activeGen' = g /\ slotOwner' = g /\ eagerGen' = g
       ELSE /\ loaded' = [loaded EXCEPT ![g] = IF st[g] = "loading" THEN TRUE ELSE @]
            /\ UNCHANGED <<st, activeGen, slotOwner, eagerGen>>
    /\ UNCHANGED <<verdict, settles, kid, refMinted, pendingUnmount,
                   retireEcho, lateEcho, childOwner, journal, nextGen>>

\* Async load failure. In "loading" it settles the lease as "failed" and
\* collapses children attached during loading. After Retire won the race
\* it is ignored -- unless the overwrite_verdict defect lets it (or Retire)
\* rewrite a verdict already settled, which VerdictSettleOnce kills.
FailLoad(g) ==
    /\ loadPending[g]
    /\ loadPending' = [loadPending EXCEPT ![g] = FALSE]
    /\ IF st[g] = "loading"
       THEN /\ st' = [st EXCEPT ![g] = "failed"]
            /\ verdict' = [verdict EXCEPT ![g] = "failed"]
            /\ settles' = [settles EXCEPT ![g] = 1]
            /\ kid' = [kid EXCEPT ![g] = IF Drift = "no_collapse" THEN @ ELSE FALSE]
       ELSE /\ st' = st
            /\ verdict' = IF Drift = "overwrite_verdict"
                          THEN [verdict EXCEPT ![g] = "failed"] ELSE verdict
            /\ UNCHANGED <<settles, kid>>
    /\ lateEcho' = IF st[g] = "loading"
                   THEN [lateEcho EXCEPT ![g] = TRUE] ELSE lateEcho
    /\ UNCHANGED <<refMinted, loaded, pendingUnmount, retireEcho, activeGen,
                   slotOwner, childOwner, eagerGen, journal, nextGen>>

\* Attach a child lease (portal/option publisher, pane-header ref). Allowed
\* during loading (visible only from Publish) and active (takes the shared
\* child outlet). Refused after retire/failure: no late attach.
AttachChild(g) ==
    /\ st[g] \in {"loading", "active"}
    /\ ~kid[g]
    /\ kid' = [kid EXCEPT ![g] = TRUE]
    /\ childOwner' = IF st[g] = "active" THEN g ELSE childOwner
    /\ UNCHANGED <<st, verdict, settles, refMinted, loadPending, loaded,
                   pendingUnmount, retireEcho, lateEcho, activeGen, slotOwner, eagerGen, journal, nextGen>>

DetachChild(g) ==
    /\ kid[g]
    /\ kid' = [kid EXCEPT ![g] = FALSE]
    \* The detach_leak defect drops the ref but keeps the outlet entry
    \* (plan-check E Lifetime Gap 2: the null ref on detach is ignored).
    /\ childOwner' = IF Drift = "detach_leak" THEN childOwner
                     ELSE IF childOwner = g THEN 0 ELSE childOwner
    /\ UNCHANGED <<st, verdict, settles, refMinted, loadPending, loaded,
                   pendingUnmount, retireEcho, lateEcho, activeGen, slotOwner, eagerGen, journal, nextGen>>

\* Publish: declarations take the shared slot outlet, an attached child
\* takes the child outlet, the eager cache and the executable lookup name
\* g, and action refs are minted -- atomically. Blocked only by another
\* ACTIVE generation; an unloading predecessor (already withdrawn) does
\* not block. The double_active defect drops that guard.
Publish(g) ==
    /\ st[g] = "loading"
    /\ loaded[g]
    /\ Drift = "double_active" \/ \A h \in Gens : st[h] # "active"
    /\ st' = [st EXCEPT ![g] = "active"]
    /\ refMinted' = [refMinted EXCEPT ![g] = TRUE]
    /\ slotOwner' = g
    /\ childOwner' = IF kid[g] THEN g ELSE childOwner
    /\ activeGen' = g
    /\ eagerGen' = g
    /\ UNCHANGED <<verdict, settles, kid, loadPending, loaded,
                   pendingUnmount, retireEcho, lateEcho, journal, nextGen>>

\* Dispatch presents a retained ref (minted at Publish). It executes and is
\* journal-stamped only when the presented generation is the executable
\* lookup. The stale_dispatch defect executes refs of unloading/disposed
\* generations. The eager cache is never consulted here.
Dispatch(g) ==
    /\ refMinted[g]
    /\ \/ g = activeGen /\ st[g] = "active"
       \/ Drift = "stale_dispatch" /\ st[g] \in {"unloading", "disposed"}
    /\ journal' = [gen |-> g, activeAtExec |-> activeGen]
    /\ UNCHANGED <<st, verdict, settles, kid, refMinted, loadPending, loaded,
                   pendingUnmount, retireEcho, lateEcho, activeGen, slotOwner, childOwner, eagerGen, nextGen>>

\* Retire: synchronous withdrawal from every shared outlet (each clear is
\* fenced to entries still naming g), recursive child collapse, settle-once
\* verdict, and queueing of the async teardown (pendingUnmount). The
\* defects each drop one piece: no_collapse keeps the child, keep_published
\* keeps the slot outlet, eager_bypass keeps the eager cache,
\* clobber_activegen clears the lookup unfenced, overwrite_verdict
\* rewrites an already-settled verdict.
Retire(g) ==
    /\ st[g] \in {"active", "loading", "failed"}
    /\ st' = [st EXCEPT ![g] = "unloading"]
    /\ pendingUnmount' = [pendingUnmount EXCEPT ![g] = TRUE]
    /\ kid' = [kid EXCEPT ![g] = IF Drift = "no_collapse" THEN @ ELSE FALSE]
    /\ activeGen' = IF Drift = "clobber_activegen" THEN 0
                    ELSE IF activeGen = g THEN 0 ELSE activeGen
    /\ slotOwner' = IF Drift = "keep_published" THEN slotOwner
                    ELSE IF slotOwner = g THEN 0 ELSE slotOwner
    /\ childOwner' = IF childOwner = g THEN 0 ELSE childOwner
    /\ eagerGen' = IF Drift = "eager_bypass" THEN eagerGen
                   ELSE IF eagerGen = g THEN 0 ELSE eagerGen
    /\ settles' = [settles EXCEPT ![g] = IF @ = 0 THEN 1 ELSE @]
    /\ verdict' = [verdict EXCEPT ![g] =
                     IF Drift = "overwrite_verdict" THEN "retired"
                     ELSE IF @ = "none" THEN "retired" ELSE @]
    /\ journal' = IF journal.gen = g THEN [gen |-> 0, activeAtExec |-> 0] ELSE journal
    \* Retire arms exactly one outstanding duplicate retire request and one
    \* outstanding late-cleanup callback for this generation.
    /\ retireEcho' = [retireEcho EXCEPT ![g] = TRUE]
    /\ lateEcho' = [lateEcho EXCEPT ![g] = TRUE]
    /\ UNCHANGED <<refMinted, loadPending, loaded, nextGen>>

\* Re-entrant retire: absorbs the one outstanding duplicate retire request
\* armed by Retire. Idempotent in effect (no outlet, verdict or settle
\* changes), but a real bounded transition, so a wedged non-terminal state
\* cannot hide behind an unconditional self-loop.
RetireAgain(g) ==
    /\ st[g] \in {"unloading", "disposed"}
    /\ retireEcho[g]
    /\ retireEcho' = [retireEcho EXCEPT ![g] = FALSE]
    /\ UNCHANGED <<st, verdict, settles, kid, refMinted, loadPending, loaded,
                   pendingUnmount, lateEcho, activeGen, slotOwner, childOwner,
                   eagerGen, journal, nextGen>>

\* Fenced sweep shared by the async teardown and duplicate late cleanup:
\* clear a shared outlet only if it still names this generation. The
\* clobber defect makes the TEARDOWN sweep owner-blind (by slot identity),
\* so its mutant can only die on the unloading-overlap path.
FencedSweep(g, ownerBlind) ==
    /\ slotOwner' = IF ownerBlind THEN 0
                    ELSE IF slotOwner = g THEN 0 ELSE slotOwner
    /\ childOwner' = IF ownerBlind THEN 0
                     ELSE IF childOwner = g THEN 0 ELSE childOwner
    /\ activeGen' = IF activeGen = g THEN 0 ELSE activeGen
    /\ eagerGen' = IF eagerGen = g THEN 0 ELSE eagerGen

\* The async disposer / React unmount outstanding during "unloading". This
\* is the step that genuinely overlaps a successor's active lifetime. The
\* stuck_unloading defect lets the disposer run but never complete: the
\* pending flag never clears, so the lease livelocks in unloading and
\* EventuallyDisposed (not deadlock) is what kills it.
AsyncTeardown(g) ==
    /\ st[g] = "unloading"
    /\ pendingUnmount[g]
    /\ pendingUnmount' = [pendingUnmount EXCEPT ![g] =
                            IF Drift = "stuck_unloading" THEN TRUE ELSE FALSE]
    /\ FencedSweep(g, Drift = "clobber")
    /\ UNCHANGED <<st, verdict, settles, kid, refMinted, loadPending, loaded, retireEcho, lateEcho,
                   journal, nextGen>>

FinishUnload(g) ==
    /\ st[g] = "unloading"
    \* The dispose_before_teardown defect skips the pending-teardown gate.
    /\ Drift = "dispose_before_teardown" \/ ~pendingUnmount[g]
    /\ st' = [st EXCEPT ![g] = "disposed"]
    /\ UNCHANGED <<verdict, settles, kid, refMinted, loadPending, loaded,
                   pendingUnmount, retireEcho, lateEcho, activeGen, slotOwner, childOwner, eagerGen,
                   journal, nextGen>>

\* The one outstanding late cleanup callback armed by Retire or FailLoad
\* (a second unmount callback, an async dispose resolving twice). Fenced,
\* idempotent, and bounded: firing consumes lateEcho, so this is a real
\* transition, never an unconditional self-loop masking a deadlock. The
\* double_settle defect makes it settle again. FencedSweep primes
\* slotOwner, childOwner, activeGen and eagerGen; none of them appear in
\* the UNCHANGED list below.
LateCleanup(g) ==
    /\ lateEcho[g]
    /\ st[g] \in {"disposed", "failed"} \/ (st[g] = "unloading" /\ ~pendingUnmount[g])
    /\ lateEcho' = [lateEcho EXCEPT ![g] = FALSE]
    /\ settles' = IF Drift = "double_settle" /\ settles[g] < 2
                  THEN [settles EXCEPT ![g] = @ + 1] ELSE settles
    /\ FencedSweep(g, FALSE)
    /\ UNCHANGED <<st, verdict, kid, refMinted, loadPending, loaded,
                   pendingUnmount, retireEcho, journal, nextGen>>

\* Terminal stutter only: every non-terminal state must offer a real step,
\* so TLC's deadlock check stays meaningful.
Wait ==
    /\ \A g \in Gens : st[g] = "disposed"
    /\ UNCHANGED vars

Next ==
    \/ Wait
    \/ \E g \in Gens :
         \/ Acquire(g) \/ CompleteLoad(g) \/ FailLoad(g)
         \/ AttachChild(g) \/ DetachChild(g)
         \/ Publish(g) \/ Dispatch(g)
         \/ Retire(g) \/ RetireAgain(g)
         \/ AsyncTeardown(g) \/ FinishUnload(g) \/ LateCleanup(g)

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ WF_vars(AsyncTeardown(1)) /\ WF_vars(AsyncTeardown(2))
    /\ WF_vars(FinishUnload(1)) /\ WF_vars(FinishUnload(2))

TypeOK ==
    /\ st \in [Gens -> FiberStates]
    /\ verdict \in [Gens -> Verdicts]
    /\ settles \in [Gens -> 0..2]
    /\ kid \in [Gens -> BOOLEAN]
    /\ refMinted \in [Gens -> BOOLEAN]
    /\ loadPending \in [Gens -> BOOLEAN]
    /\ loaded \in [Gens -> BOOLEAN]
    /\ pendingUnmount \in [Gens -> BOOLEAN]
    /\ retireEcho \in [Gens -> BOOLEAN]
    /\ lateEcho \in [Gens -> BOOLEAN]
    /\ activeGen \in 0..2 /\ slotOwner \in 0..2
    /\ childOwner \in 0..2 /\ eagerGen \in 0..2
    /\ journal \in [gen : 0..2, activeAtExec : 0..2]
    /\ nextGen \in 1..3

SingleActiveLease ==
    \A g, h \in Gens : (st[g] = "active" /\ st[h] = "active") => g = h

\* Biconditional: a generation is executable iff it is active. An active
\* lease that is not the lookup (forgotten or clobbered) is as much a
\* defect as a lookup naming a withdrawn lease.
ExecutableOnlyWhenActive ==
    \A g \in Gens : (st[g] = "active") <=> (activeGen = g)

\* The eager discovery cache is withdrawn with the lease; it can never
\* name a generation that has left active.
EagerLookupWithdrawn ==
    eagerGen = 0 \/ st[eagerGen] = "active"

\* A journaled execution presented a ref minted at Publish whose
\* generation was, and still is (retire clears the journal), the active
\* executable generation.
StaleRefNeverExecutes ==
    journal.gen = 0 \/
        /\ st[journal.gen] = "active"
        /\ journal.activeAtExec = journal.gen
        /\ refMinted[journal.gen]

\* Retire and load-failure collapse every attached child lease; no child
\* survives its parent leaving loading/active.
RetireCollapsesChildren ==
    \A g \in Gens : st[g] \in {"failed", "unloading", "disposed"} => ~kid[g]

\* No shared outlet names a generation that has left active.
WithdrawnNotPublished ==
    /\ slotOwner = 0 \/ st[slotOwner] = "active"
    /\ childOwner = 0 \/ st[childOwner] = "active"

SettleExactlyOnce ==
    \A g \in Gens :
        /\ settles[g] <= 1
        /\ (settles[g] = 1) <=> (verdict[g] # "none")
        \* Biconditional: a settled lease is in a post-settle state, and a
        \* lease in a post-settle state has settled -- so a disposed lease
        \* resurrected to active with settles = 1 cannot slip through.
        /\ (st[g] \in {"failed", "unloading", "disposed"}) <=> (settles[g] = 1)

\* Async teardown work exists only while unloading: disposing before it
\* completes, or arming it on a disposed lease, is a safety violation,
\* not merely a liveness one.
PendingUnmountOnlyWhileUnloading ==
    \A g \in Gens : st[g] # "unloading" => ~pendingUnmount[g]

\* An active generation owns the slot outlet. The child outlet is
\* biconditional: it names g iff g is active with its child attached --
\* a predecessor's teardown during overlap cannot strip it, and a detach
\* that forgets the outlet entry (Lifetime Gap 2) cannot leak it.
ActiveRemainsPublished ==
    \A g \in Gens :
        /\ st[g] = "active" => slotOwner = g
        /\ (childOwner = g) <=> (st[g] = "active" /\ kid[g])

\* Law 2 as an action property, enforced through KernelObligation's
\* SettleOnceLaw: a settled verdict never changes phase or label.
VerdictSettleOnce ==
    [][\A g \in Gens :
         SettleOnceLaw(PhaseOf(verdict[g]), PhaseOf(verdict'[g]),
                       verdict[g], verdict'[g])]_vars

\* Unloading always finishes: the async teardown and unload make progress
\* (WF in Spec). The stuck_unloading mutant kills this.
EventuallyDisposed ==
    \A g \in Gens : (st[g] = "unloading") ~> (st[g] = "disposed")

=============================================================================
