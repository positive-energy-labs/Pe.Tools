----------------------- MODULE KernelComposition -----------------------
(************************************************************************)
(* M7 KernelComposition -- zero-state end-to-end seam composer.         *)
(* Owns ZERO state beyond the minimal seam projections of the six       *)
(* agreements: (1) Incarnation/Custody, (2) AdmissionEpoch,              *)
(* (3) EvidenceBirthEpoch, (4) IntentRevision, (5) CommandAttempt,      *)
(* (6) ViewLease. Notices are a PURE DERIVED OPERATOR (no variable),    *)
(* per the KernelObligation derived-notices law.                        *)
(*                                                                      *)
(* Every seam projection is a shared KernelBasis tuple                  *)
(* MkBasis(inc, epoch, rev): admBasis, evBasis, intentBasis, cmdBasis,  *)
(* cmdEvBasis, viewBasis, snapBasis. Acting re-checks basis equality    *)
(* at the last moment (BasisAdmitted); bases only ratchet (X1).         *)
(*                                                                      *)
(* PERFECTION / drift forbidden:                                        *)
(*  - Basis change is SPLIT from the command hold: RetireAdmission,     *)
(*    CustodyObserve, Incarnate and ObserveDrift NEVER touch cmdState.  *)
(*    The lagging NoticeRetire step holds a dispatched command later,   *)
(*    and Apply RACES it -- so X6 is proven by Apply's full basis       *)
(*    re-check, not by an atomic side effect (mutant                    *)
(*    Drift = "apply_skips_recheck" dies on X6).                        *)
(*  - Evidence, intent, snapshot and view lease are tagged with the     *)
(*    incarnation via their Basis: evidence born under incarnation 1    *)
(*    cannot feed Seal/Dispatch/Apply in incarnation 2 (X2; mutant      *)
(*    Drift = "dead_inc_evidence" dies on X2).                          *)
(*  - A concurrent author may advance the intent revision while sealed  *)
(*    or dispatched (ConcurrentIntentEdit); Apply must survive it by    *)
(*    re-checking, never by assuming the revision stood still.          *)
(*  - X3/AckHeld: a held result (ADR 0038/0052) cannot be cleared by    *)
(*    ResetCmd until the person acknowledges it (HeldNeedsAck).         *)
(*  - X4: reads are real steps (reads/lastReadBasis) that provably      *)
(*    never write natively (ReadNeverWrites); only Apply writes, and    *)
(*    nativeWrites runs 0..2 so second-cycle ABA is reachable.          *)
(*  - X5 forbids chimeric ?at= snapshots mixing incarnations/epochs/    *)
(*    lifetimes; ViewLeaseSeam does the same for the view lease.        *)
(*  - A sealed intent under a retired admission never wedges:           *)
(*    CancelIntent / ReopenIntent always offer a way out.               *)
(************************************************************************)
EXTENDS Integers, Naturals, Sequences, FiniteSets, TLC,
        KernelBasis, KernelObligation

CONSTANTS MaxE, Drift

NONE == "NONE"
Lifetimes == {"A", "A2", "B"}
BasisVals == [inc: 0..2, epoch: 0..MaxE, rev: 0..MaxE]

VARIABLES incarnation, custody,
          admBasis, admLive, admLifetime,
          evBasis, evLifetime, evState,
          intentBasis, intentLifetime, intentState,
          cmdState, cmdBasis, cmdEvBasis, heldAcked,
          viewState, viewBasis,
          nativeWrites, reads, lastReadBasis,
          snapBasis, snapLifetime, snapValid, drift
vars == <<incarnation, custody, admBasis, admLive, admLifetime,
          evBasis, evLifetime, evState,
          intentBasis, intentLifetime, intentState,
          cmdState, cmdBasis, cmdEvBasis, heldAcked,
          viewState, viewBasis, nativeWrites, reads, lastReadBasis,
          snapBasis, snapLifetime, snapValid, drift>>

\* PURE DERIVED OPERATOR -- zero mutable notice state.
Notices ==
  (IF cmdState = "held" THEN {"held"} ELSE {})
  \cup (IF cmdState = "discarded" THEN {"discarded"} ELSE {})
  \cup (IF cmdState = "unknown" THEN {"unknown"} ELSE {})
  \cup (IF cmdState = "failed" THEN {"failed"} ELSE {})
  \cup (IF drift THEN {"drift"} ELSE {})
  \cup (IF cmdState = "applied" THEN {"applied"} ELSE {})

\* The seam basis a command is born under at Dispatch time.
CurrentSeamBasis == MkBasis(incarnation, admBasis.epoch, intentBasis.rev)

LiveBasis ==
  admLive /\ custody = "controlled" /\ incarnation >= 1
  /\ admBasis.inc = incarnation

\* The full last-moment re-check Apply (and only Apply) may act under.
ApplyGuard ==
  /\ LiveBasis /\ intentState = "sealed"
  /\ BasisAdmitted(cmdBasis, CurrentSeamBasis)
  /\ evState = "fresh"
  /\ evBasis.inc = cmdBasis.inc /\ evBasis.epoch = cmdBasis.epoch

TypeOK ==
  /\ incarnation \in 0..2 /\ custody \in {"none","controlled","observed"}
  /\ admBasis \in BasisVals /\ admLive \in BOOLEAN
  /\ admLifetime \in Lifetimes \cup {NONE}
  /\ evBasis \in BasisVals /\ evLifetime \in Lifetimes \cup {NONE}
  /\ evState \in {"none","fresh","stale"}
  /\ intentBasis \in BasisVals
  /\ intentLifetime \in Lifetimes \cup {NONE}
  /\ intentState \in {"none","open","sealed"}
  /\ cmdState \in {"idle","dispatched","applied","held","failed","unknown","discarded"}
  /\ cmdBasis \in BasisVals /\ cmdEvBasis \in BasisVals
  /\ heldAcked \in BOOLEAN
  /\ viewState \in {"none","held","expired"} /\ viewBasis \in BasisVals
  /\ nativeWrites \in 0..2 /\ reads \in 0..2 /\ lastReadBasis \in BasisVals
  /\ snapBasis \in BasisVals /\ snapLifetime \in Lifetimes \cup {NONE}
  /\ snapValid \in BOOLEAN /\ drift \in BOOLEAN

Init ==
  /\ incarnation = 0 /\ custody = "none"
  /\ admBasis = ZeroBasis /\ admLive = FALSE /\ admLifetime = NONE
  /\ evBasis = ZeroBasis /\ evLifetime = NONE /\ evState = "none"
  /\ intentBasis = ZeroBasis /\ intentLifetime = NONE
  /\ intentState = "none"
  /\ cmdState = "idle" /\ cmdBasis = ZeroBasis /\ cmdEvBasis = ZeroBasis
  /\ heldAcked = FALSE
  /\ viewState = "none" /\ viewBasis = ZeroBasis
  /\ nativeWrites = 0 /\ reads = 0 /\ lastReadBasis = ZeroBasis
  /\ snapBasis = ZeroBasis /\ snapLifetime = NONE
  /\ snapValid = FALSE /\ drift = FALSE

\* Basis change ONLY: no atomic command hold (C7-1). A dispatched command
\* keeps flying under its dead basis until NoticeRetire or Apply's
\* re-check resolves the race. The old admission/evidence keep their
\* incarnation-1 basis tags, so they can never feed incarnation 2 (C7-2).
Incarnate ==
  /\ incarnation < 2 /\ cmdState # "applied"
  /\ incarnation' = incarnation + 1 /\ custody' = "controlled"
  /\ UNCHANGED <<admBasis, admLive, admLifetime, evBasis, evLifetime,
    evState, intentBasis, intentLifetime, intentState, cmdState, cmdBasis,
    cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites, reads,
    lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

CustodyObserve ==
  /\ custody = "controlled" /\ cmdState # "applied" /\ custody' = "observed"
  /\ UNCHANGED <<incarnation, admBasis, admLive, admLifetime, evBasis,
    evLifetime, evState, intentBasis, intentLifetime, intentState,
    cmdState, cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>

Admit ==
  /\ (~admLive \/ admBasis.inc # incarnation)
  /\ cmdState # "applied" /\ admBasis.epoch < MaxE /\ incarnation >= 1
  /\ \E lt \in Lifetimes :
       /\ admBasis' = MkBasis(incarnation, admBasis.epoch + 1, 0)
       /\ admLive' = TRUE /\ admLifetime' = lt
  \* A new admission basis invalidates snapshot and view projections
  \* (local projections, not the in-flight command).
  /\ snapValid' = FALSE
  /\ viewState' = IF viewState = "held" THEN "expired" ELSE viewState
  /\ UNCHANGED <<incarnation, custody, evBasis, evLifetime, evState,
    intentBasis, intentLifetime, intentState, cmdState, cmdBasis,
    cmdEvBasis, heldAcked, viewBasis, nativeWrites, reads, lastReadBasis,
    snapBasis, snapLifetime, drift>>

RetireAdmission ==
  /\ admLive /\ cmdState # "applied" /\ admLive' = FALSE
  /\ snapValid' = FALSE
  /\ viewState' = IF viewState = "held" THEN "expired" ELSE viewState
  /\ evState' = IF evState = "fresh" THEN "stale" ELSE evState
  /\ UNCHANGED <<incarnation, custody, admBasis, admLifetime, evBasis,
    evLifetime, intentBasis, intentLifetime, intentState, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewBasis, nativeWrites, reads,
    lastReadBasis, snapBasis, snapLifetime, drift>>

\* The lagging hold (C7-1): retirement is noticed LATER, in its own step,
\* racing Apply. Enabled exactly when a dispatched command's basis no
\* longer passes the Apply re-check.
NoticeRetire ==
  /\ cmdState = "dispatched" /\ ~ApplyGuard
  /\ cmdState' = "held" /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdBasis, cmdEvBasis, viewState, viewBasis,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>

BirthEvidence ==
  /\ admLive /\ cmdState # "applied"
  /\ evBasis' = MkBasis(incarnation, admBasis.epoch, 0)
  /\ evLifetime' = admLifetime /\ evState' = "fresh"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    intentBasis, intentLifetime, intentState, cmdState, cmdBasis,
    cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites, reads,
    lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

\* A REAL read step (C7-3): it observes the evidence basis into
\* lastReadBasis and counts the read; ReadNeverWrites proves it can
\* never move nativeWrites.
ReadEvidence ==
  /\ evState = "fresh" /\ reads < 2
  /\ reads' = reads + 1 /\ lastReadBasis' = evBasis
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdState, cmdBasis, cmdEvBasis, heldAcked, viewState,
    viewBasis, nativeWrites, snapBasis, snapLifetime, snapValid, drift>>

OpenIntent ==
  /\ admLive /\ intentState \in {"none", "open"} /\ intentBasis.rev < MaxE
  /\ intentBasis' = MkBasis(incarnation, admBasis.epoch, intentBasis.rev + 1)
  /\ intentLifetime' = admLifetime /\ intentState' = "open"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, cmdState, cmdBasis, cmdEvBasis,
    heldAcked, viewState, viewBasis, nativeWrites, reads, lastReadBasis,
    snapBasis, snapLifetime, snapValid, drift>>

\* A second author edits while sealed/dispatched (C7-3): the intent
\* revision advances under a live seal, so Dispatch/Apply equality with
\* the sealed revision must be re-proven at act time, never assumed.
ConcurrentIntentEdit ==
  /\ intentState = "sealed" /\ cmdState # "applied"
  /\ intentBasis.rev < MaxE
  /\ intentBasis' = [intentBasis EXCEPT !.rev = intentBasis.rev + 1]
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentLifetime, intentState, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

SealChecked ==
  /\ intentState = "open" /\ admLive
  /\ evState = "fresh" /\ evBasis.inc = incarnation
  /\ evBasis.epoch = admBasis.epoch /\ evLifetime = admLifetime
  /\ intentBasis.inc = incarnation /\ intentBasis.epoch = admBasis.epoch
  /\ intentLifetime = admLifetime
  /\ intentState' = "sealed"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

\* Mutant only (Drift = "dead_inc_evidence"): sealing ignores the
\* evidence basis entirely, so evidence born under incarnation 1 can be
\* sealed into an incarnation-2 intent and dispatched from there.
SealDeadEvidence ==
  /\ intentState = "open" /\ admLive
  /\ evState = "fresh"
  /\ intentBasis.inc = incarnation /\ intentBasis.epoch = admBasis.epoch
  /\ intentLifetime = admLifetime
  /\ intentState' = "sealed"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

SealIntent ==
  \/ (Drift # "dead_inc_evidence" /\ SealChecked)
  \/ (Drift = "dead_inc_evidence" /\ SealDeadEvidence)

\* Anti-wedge exits (C7-5): a sealed intent whose admission retired can
\* always be cancelled or reopened instead of wedging the seam forever.
CancelIntent ==
  /\ intentState \in {"open", "sealed"}
  /\ cmdState \notin {"dispatched", "applied"}
  /\ intentState' = "none"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

ReopenIntent ==
  /\ intentState = "sealed" /\ cmdState = "idle"
  /\ intentState' = "open"
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime, cmdState,
    cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis, nativeWrites,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

DispatchChecked ==
  \* X1 guard: live basis + sealed intent + fresh same-basis evidence,
  \* incarnation included on every tag.
  /\ LiveBasis /\ intentState = "sealed" /\ cmdState = "idle"
  /\ intentBasis.inc = incarnation /\ intentBasis.epoch = admBasis.epoch
  /\ intentLifetime = admLifetime
  /\ evState = "fresh" /\ evBasis.inc = incarnation
  /\ evBasis.epoch = admBasis.epoch /\ evLifetime = admLifetime
  /\ cmdState' = "dispatched" /\ cmdBasis' = CurrentSeamBasis
  /\ cmdEvBasis' = evBasis /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, viewState, viewBasis, nativeWrites, reads,
    lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

\* Mutant only (Drift = "dead_inc_evidence"): dispatch accepts evidence
\* born under a dead incarnation / retired epoch.
DispatchDeadEvidence ==
  /\ LiveBasis /\ intentState = "sealed" /\ cmdState = "idle"
  /\ intentBasis.inc = incarnation /\ intentBasis.epoch = admBasis.epoch
  /\ intentLifetime = admLifetime
  /\ evState = "fresh"
  /\ cmdState' = "dispatched" /\ cmdBasis' = CurrentSeamBasis
  /\ cmdEvBasis' = evBasis /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, viewState, viewBasis, nativeWrites, reads,
    lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

Dispatch ==
  \/ (Drift # "dead_inc_evidence" /\ DispatchChecked)
  \/ (Drift = "dead_inc_evidence" /\ DispatchDeadEvidence)

ApplyChecked ==
  \* X6 guard: re-verify EVERY basis at the native write instant. This
  \* re-check -- not NoticeRetire -- is what X6 proves, because Retire /
  \* Incarnate / CustodyObserve no longer hold the command atomically.
  /\ cmdState = "dispatched" /\ ApplyGuard /\ nativeWrites < 2
  /\ cmdState' = "applied" /\ nativeWrites' = nativeWrites + 1
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

\* Mutant only (Drift = "apply_skips_recheck"): apply fires on dispatch
\* alone, e.g. after a lagging RetireAdmission nobody noticed yet.
ApplyUnchecked ==
  /\ cmdState = "dispatched" /\ nativeWrites < 2
  /\ cmdState' = "applied" /\ nativeWrites' = nativeWrites + 1
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdBasis, cmdEvBasis, heldAcked, viewState, viewBasis,
    reads, lastReadBasis, snapBasis, snapLifetime, snapValid, drift>>

Apply ==
  \/ (Drift # "apply_skips_recheck" /\ ApplyChecked)
  \/ (Drift = "apply_skips_recheck" /\ ApplyUnchecked)

SettleCmd(s) ==
  /\ cmdState = "dispatched" /\ cmdState' = s /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdBasis, cmdEvBasis, viewState, viewBasis,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>
HoldCmd == SettleCmd("held")
FailCmd == SettleCmd("failed")
UnknownCmd == SettleCmd("unknown")
DiscardCmd ==
  /\ cmdState \in {"dispatched", "held"} /\ cmdState' = "discarded"
  /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdBasis, cmdEvBasis, viewState, viewBasis,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>

\* The person's acknowledgment (ADR 0038/0052): the ONLY way a held
\* result becomes clearable. ResetCmd from held requires it (X3 teeth).
AckHeld ==
  /\ cmdState = "held" /\ ~heldAcked /\ heldAcked' = TRUE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdState, cmdBasis, cmdEvBasis, viewState, viewBasis,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>

ObserveDrift ==
  /\ ~drift /\ drift' = TRUE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdState, cmdBasis, cmdEvBasis, heldAcked, viewState,
    viewBasis, nativeWrites, reads, lastReadBasis, snapBasis,
    snapLifetime, snapValid>>

AcquireView ==
  /\ admLive /\ viewState # "held"
  /\ viewState' = "held"
  /\ viewBasis' = MkBasis(admBasis.inc, admBasis.epoch, 0)
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdState, cmdBasis, cmdEvBasis, heldAcked,
    nativeWrites, reads, lastReadBasis, snapBasis, snapLifetime,
    snapValid, drift>>

Snapshot ==
  /\ admLive
  /\ snapBasis' = MkBasis(admBasis.inc, admBasis.epoch, 0)
  /\ snapLifetime' = admLifetime /\ snapValid' = TRUE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime,
    intentState, cmdState, cmdBasis, cmdEvBasis, heldAcked, viewState,
    viewBasis, nativeWrites, reads, lastReadBasis, drift>>

ResetCmd ==
  /\ (cmdState \in {"applied","failed","unknown","discarded"}
      \/ (cmdState = "held" /\ heldAcked))
  /\ cmdState' = "idle" /\ intentState' = "none" /\ heldAcked' = FALSE
  /\ UNCHANGED <<incarnation, custody, admBasis, admLive, admLifetime,
    evBasis, evLifetime, evState, intentBasis, intentLifetime, cmdBasis,
    cmdEvBasis, viewState, viewBasis, nativeWrites, reads, lastReadBasis,
    snapBasis, snapLifetime, snapValid, drift>>

Wait == UNCHANGED vars

Next == Incarnate \/ CustodyObserve \/ Admit \/ RetireAdmission
        \/ NoticeRetire \/ BirthEvidence \/ ReadEvidence \/ OpenIntent
        \/ ConcurrentIntentEdit \/ SealIntent \/ CancelIntent
        \/ ReopenIntent \/ Dispatch \/ Apply \/ HoldCmd \/ FailCmd
        \/ UnknownCmd \/ DiscardCmd \/ AckHeld \/ ObserveDrift
        \/ AcquireView \/ Snapshot \/ ResetCmd \/ Wait

Spec == Init /\ [][Next]_vars

\* Model-checking VIEW: reads/lastReadBasis are pure observers (no action's
\* guard or priming of any other variable reads them except ReadEvidence's
\* own counter bound), so states differing only there have identical seam
\* futures and identical X-invariant verdicts. Projecting them away keeps
\* the checked graph small without hiding any seam distinction.
SeamView == <<incarnation, custody, admBasis, admLive, admLifetime,
              evBasis, evLifetime, evState, intentBasis, intentLifetime,
              intentState, cmdState, cmdBasis, cmdEvBasis, heldAcked,
              viewState, viewBasis, nativeWrites, snapBasis, snapLifetime,
              snapValid, drift>>

\* ---------------- Cross-seam invariants ----------------
\* X1 (ratchet form): a dispatched command was born under a basis the
\* seam has only ratcheted away from -- never an ABA-returned basis.
\* (Dispatched under a BROKEN basis is now reachable by design; X6 is
\* the invariant that forbids ACTING under it.)
X1 == cmdState = "dispatched" => BasisLeq(cmdBasis, CurrentSeamBasis)
\* X2: the evidence basis captured at Dispatch is the command's own
\* basis (incarnation + admission epoch). Dead-incarnation evidence
\* captured here is exactly what the mutant produces.
X2 == cmdState \in {"dispatched","applied"} =>
        cmdEvBasis.inc = cmdBasis.inc /\ cmdEvBasis.epoch = cmdBasis.epoch
X3 == /\ (heldAcked => cmdState = "held")
      /\ (cmdState = "held" => "held" \in Notices)
      /\ (cmdState = "discarded" => "discarded" \in Notices)
      /\ (cmdState = "unknown" => "unknown" \in Notices)
      /\ (cmdState = "failed" => "failed" \in Notices)
      /\ (drift => "drift" \in Notices)
      /\ (cmdState = "applied" => "applied" \in Notices)
X4 == cmdState = "applied" => nativeWrites >= 1
X5 == snapValid =>
        admLive /\ snapBasis.inc = admBasis.inc
        /\ snapBasis.epoch = admBasis.epoch
        /\ snapLifetime = admLifetime
X6 == cmdState = "applied" =>
        LiveBasis /\ BasisAdmitted(cmdBasis, CurrentSeamBasis)
        /\ evState = "fresh" /\ evBasis.inc = cmdBasis.inc
        /\ evBasis.epoch = cmdBasis.epoch /\ intentState = "sealed"
ViewLeaseSeam ==
  viewState = "held" =>
    admLive /\ viewBasis.inc = admBasis.inc
    /\ viewBasis.epoch = admBasis.epoch

\* ---------------- Action properties (KernelObligation) ----------------
\* A read step never moves the native write counter.
ReadNeverWrites == [][ReadEvidence => nativeWrites' = nativeWrites]_vars
\* A held result leaves "held" for "idle" only after acknowledgment.
HeldNeedsAck == [][cmdState = "held" /\ cmdState' = "idle" => heldAcked]_vars
\* Settle-once: an applied verdict never mutates into another verdict;
\* it only returns to idle for a fresh cycle via ResetCmd.
AppliedSettlesOnce ==
  [][cmdState = "applied" => cmdState' \in {"applied", "idle"}]_vars

================================================================
