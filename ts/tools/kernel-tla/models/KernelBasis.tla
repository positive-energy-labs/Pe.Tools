---- MODULE KernelBasis ----
\* Shared Platonic Law 1 (Round 4 — Extracted from Suite-Wide Cold Audit A1/D-A1).
\*
\* Every Pe.Tools kernel obligation is born under a monotonic Basis = (inc, epoch, rev)
\* minted by a single authority. Acting, delivering, or acknowledging re-checks basis
\* equality at the last moment. Bases only ratchet and never alias (no ABA); tombstones
\* may be pruned only while unpinned by any active admission.
\*
\* Standard modules only (plain TLC v2.19 compatible, zero CommunityModules).

EXTENDS Naturals, Sequences

MkBasis(inc, epoch, rev) ==
    [inc |-> inc, epoch |-> epoch, rev |-> rev]

ZeroBasis == MkBasis(0, 0, 0)

BasisEq(a, b) ==
    /\ a.inc = b.inc
    /\ a.epoch = b.epoch
    /\ a.rev = b.rev

BasisLt(a, b) ==
    \/ a.inc < b.inc
    \/ (a.inc = b.inc /\ a.epoch < b.epoch)
    \/ (a.inc = b.inc /\ a.epoch = b.epoch /\ a.rev < b.rev)

BasisLeq(a, b) ==
    BasisEq(a, b) \/ BasisLt(a, b)

\* Core admission check: an obligation born under `born` may act/deliver only while
\* `current` matches its exact basis tuple.
BasisAdmitted(born, current) ==
    BasisEq(born, current)

\* Ratchet law: a basis sequence never moves backward.
BasisRatchets(prev, next) ==
    BasisLeq(prev, next)

\* Strict advance law: a new attachment/incarnation/commit strictly advances the basis.
BasisStrictlyAdvances(prev, next) ==
    BasisLt(prev, next)

\* Tombstone pruning law: pruning may never remove a tombstone still pinned by an
\* active admission or in-flight request.
TombstonePruneSafe(prunedSet, pinnedSet) ==
    prunedSet \cap pinnedSet = {}

\* No-ABA history law: a sequence of minted bases is strictly increasing.
NoBasisABA(history) ==
    \A i, j \in 1..Len(history) : i < j => BasisLt(history[i], history[j])

====
