---------------------------- MODULE KernelCommand ----------------------------
(***************************************************************************)
(* M5 KernelCommand: the IDEAL command kernel for one Pea apply.  Unifies: *)
(*   client outbox    ts/packages/mcps/src/shared/takeoff-action-client.ts *)
(*                    + invocation-context(.browser).ts (pre/post-ACK,     *)
(*                    x-pe-admission-resend, contextHash)                  *)
(*   write boundary   ts/apps/host/src/work-write-boundary.ts (single-use  *)
(*                    preview WriteSeal checked at prepare/validateDispatch)*)
(*   journal          ts/apps/host/src/action-journal.ts (memRows vs       *)
(*                    diskRows, append, torn tail, compaction, discard,    *)
(*                    pure settle() lattice, step save vs settleExit)      *)
(*   run registry     run-registry.ts (ADR 0038)                           *)
(*   guards           guards.ts (ADR 0038/0052: held, never waited)        *)
(*                                                                         *)
(* PERFECTION, not current code.  This spec forbids:                       *)
(*   D1  action-journal.ts:2022-2031 cancel checks `running` on a snapshot *)
(*       and commits cancellationRequested without re-checking in serial.  *)
(*       Here Cancel re-checks inside the commit: TerminalStable.          *)
(*   D2  memory/disk divergence is MODELED (mem vs disk) and allowed only  *)
(*       in the safe direction: a failed commit makes memory `unknown`,    *)
(*       disk keeps the last durable revision, boot folds it.              *)
(*   D3  action-journal.ts:2462 a torn append is later prefixed "\n", so   *)
(*       its partial bytes become a non-tail corrupt line and boot discards*)
(*       the whole journal.  The file is a durable prefix (disk) + a torn  *)
(*       tail flag + an interior-corruption flag; the ideal next append    *)
(*       truncates the torn tail first: NoSelfInducedInteriorCorruption,   *)
(*       PartialAppendSafe.                                                *)
(*   D5  takeoff-action-client.ts:70 the client terminal set lacks         *)
(*       incomplete and unknown.  ClientTerminal is the client's own set;  *)
(*       ClientObservesAllHostTerminals checks the client stops waiting on *)
(*       every host terminal it saw.                                       *)
(*   D14 an outbox entry replays only under the contextHash it was written *)
(*       with (invocation-context.browser.ts lacks this): ContextBound.    *)
(* Drift (cfg CONSTANT) selects one explicit mutant; "none" is the ideal:  *)
(*   newline_prefix           D3: append over a torn tail without repair   *)
(*   cancel_mutates_terminal  D1: Cancel trusts a stale `running` snapshot *)
(*   skip_preview_seal        Prepare neither checks nor claims the seal   *)
(*   client_terminal_d5       D5: client set {succeeded, failed, cancelled}*)
(* ponytail: one action id, one native step, two clock ticks.  Add a       *)
(* second id when a law spans rows (claim exclusion, waitForTurn order).   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC, KernelObligation

CONSTANT Drift
ASSUME Drift \in {"none", "newline_prefix", "cancel_mutates_terminal", "skip_preview_seal",
                  "client_terminal_d5"}

NONE == "NONE"
MaxT == 1
HostTerminal == {"succeeded", "failed", "cancelled", "incomplete", "unknown"}
ClientTerminal ==
  IF Drift = "client_terminal_d5" THEN {"succeeded", "failed", "cancelled"} ELSE HostTerminal
ASSUME HostTerminal \subseteq ObligationTerminalPhases
RowStates == {"none", "running"} \cup HostTerminal
Steps == {"none", "running", "succeeded", "failed", "failedEff", "cancelled", "unknown"}
Refusals == {"none", "held", "run", "seal"}
Runs == {"open", "completed", "failed", "stopped", "restart"}

Row == [state : RowStates, stage : {"none", "admitted", "prepared"}, step : Steps,
        cancel : BOOLEAN, eff : BOOLEAN, refusal : Refusals]
NoRow == [state |-> "none", stage |-> "none", step |-> "none", cancel |-> FALSE,
          eff |-> FALSE, refusal |-> "none"]

\* The pure settle() lattice (action-journal.ts:412-505), transcribed.
SettleOf(r) ==
  CASE r.step \in {"running", "unknown"} -> "unknown"     \* NoHiddenUncertainty
    [] r.step = "succeeded"              -> "succeeded"
    [] r.step = "failedEff"              -> "incomplete"  \* KnownEffectNeverErased
    [] r.step = "failed"                 -> "failed"
    [] r.step = "cancelled"              -> "cancelled"
    [] r.refusal # "none"                -> "failed"
    [] r.cancel                          -> "cancelled"
    [] OTHER                             -> "failed"      \* interrupted, notDispatched

\* Boot replay of one row: a running row is interrupted.
Fold(r) == IF r.state = "running" THEN [r EXCEPT !.state = SettleOf(r)] ELSE r

VARIABLES
  mem, disk, fiber, torn, corruptMid,   \* memory row, durable prefix, attempt, torn tail, interior corruption
  down, rot, discardCause, discardedAt, now,
  run, pv, sealGen, docGen, claims, dispatches, runAtDispatch, sealAtDispatch,
  outbox, sent, sentAt, octx, cctx, act, clientSaw,
  admitSentAt, admitCtx, admitRun,
  settledRow                            \* history: the current terminal revision (TerminalStable)

jv      == <<mem, disk, fiber, torn, corruptMid>>
hostv   == <<down, rot, discardCause, discardedAt, now>>
gatev   == <<run, pv, sealGen, docGen, claims, dispatches, runAtDispatch, sealAtDispatch>>
clientv == <<outbox, sent, sentAt, octx, cctx, act, clientSaw>>
admv    == <<admitSentAt, admitCtx, admitRun>>
coreVars == <<jv, hostv, gatev, clientv, admv>>
vars == <<coreVars, settledRow>>

TypeOK ==
  /\ mem \in Row /\ disk \in Row /\ settledRow \in Row
  /\ fiber \in BOOLEAN /\ down \in BOOLEAN
  /\ torn \in BOOLEAN /\ corruptMid \in BOOLEAN /\ rot \in BOOLEAN
  /\ discardCause \in {"none", "bitrot", "torn"}
  /\ discardedAt \in -1..MaxT /\ now \in 0..MaxT
  /\ run \in Runs /\ pv \in {"none", "sealed", "claimed"}
  /\ sealGen \in 0..1 /\ docGen \in 0..1 /\ claims \in 0..2
  /\ dispatches \in 0..2
  /\ runAtDispatch \in {NONE} \cup Runs /\ sealAtDispatch \in {NONE, "fresh", "stale"}
  /\ outbox \in {"empty", "pre", "post"} /\ sent \in BOOLEAN
  /\ sentAt \in -1..MaxT /\ octx \in {NONE, "C1", "C2"} /\ cctx \in {"C1", "C2"}
  /\ act \in {NONE, "apply", "sync"}
  /\ clientSaw \in {"none", "refused"} \cup RowStates
  /\ admitSentAt \in -1..MaxT /\ admitCtx \in {NONE, "C1", "C2"} /\ admitRun \in {NONE} \cup Runs

Init ==
  /\ mem = NoRow /\ disk = NoRow /\ settledRow = NoRow
  /\ fiber = FALSE /\ down = FALSE
  /\ torn = FALSE /\ corruptMid = FALSE /\ rot = FALSE
  /\ discardCause = "none" /\ discardedAt = -1 /\ now = 0
  /\ run = "open" /\ pv = "none" /\ sealGen = 0 /\ docGen = 0 /\ claims = 0
  /\ dispatches = 0 /\ runAtDispatch = NONE /\ sealAtDispatch = NONE
  /\ outbox = "empty" /\ sent = FALSE /\ sentAt = -1 /\ octx = NONE /\ cctx = "C1"
  /\ act = NONE /\ clientSaw = "none"
  /\ admitSentAt = -1 /\ admitCtx = NONE /\ admitRun = NONE

------------------------------------------------------------------------------
\* One journal append through `serial`.
\* Ok: the revision is durable.  The ideal truncates a torn tail to the last validated
\* boundary FIRST; the D3 mutant prefixes "\n" over it, burying the partial record.
\* Fail: the append tears, memory says unknown, disk keeps the durable prefix (D2 shape).
CommitOk(new, stop) ==
  /\ mem' = new /\ disk' = new /\ torn' = FALSE
  /\ corruptMid' = (corruptMid \/ (torn /\ Drift = "newline_prefix"))
  /\ fiber' = IF stop THEN FALSE ELSE fiber

CommitFail(new) ==
  /\ mem' = [new EXCEPT !.state = "unknown"] /\ torn' = TRUE /\ fiber' = FALSE
  /\ UNCHANGED <<disk, corruptMid>>

Commit(new, stop) == CommitOk(new, stop) \/ CommitFail(new)

Settle(new) == Commit([new EXCEPT !.state = SettleOf(new)], TRUE)

HostUp == ~down

------------------------------------------------------------------------------
\* Client and environment.
Preview ==
  /\ HostUp /\ pv = "none"
  /\ pv' = "sealed" /\ sealGen' = docGen
  /\ UNCHANGED <<jv, hostv, run, docGen, claims, dispatches, runAtDispatch, sealAtDispatch,
                 clientv, admv>>

DocEdit ==
  /\ docGen < 1
  /\ docGen' = docGen + 1
  /\ UNCHANGED <<jv, hostv, run, pv, sealGen, claims, dispatches, runAtDispatch,
                 sealAtDispatch, clientv, admv>>

Tick ==
  /\ now < MaxT
  /\ now' = now + 1
  /\ UNCHANGED <<jv, down, rot, discardCause, discardedAt, gatev, clientv, admv>>

\* The pre-ACK admission is durable in the outbox before the POST.
Send(k) ==
  /\ ~sent /\ k \in {"apply", "sync"}
  /\ sent' = TRUE /\ outbox' = "pre" /\ sentAt' = now /\ octx' = cctx /\ act' = k
  /\ UNCHANGED <<jv, hostv, gatev, cctx, clientSaw, admv>>

SwitchContext ==
  /\ cctx = "C1"
  /\ cctx' = "C2"
  /\ UNCHANGED <<jv, hostv, gatev, outbox, sent, sentAt, octx, act, clientSaw, admv>>

\* POST /actions (resend = x-pe-admission-resend).  The outbox replays only
\* under its own contextHash (D14).  A resend older than a discard is refused.
\* Guards hold a non-human sync at once: failed, notDispatched, nothing waits.
Admit(resend) ==
  /\ HostUp /\ outbox = "pre" /\ octx = cctx /\ mem.state = "none"
  \* Ideal: the fence keys on sentAt for every POST, not only on the resend header.
  /\ IF discardedAt # -1 /\ sentAt <= discardedAt
       THEN /\ outbox' = "empty" /\ clientSaw' = "refused"
            /\ UNCHANGED <<jv, admv>>
       ELSE LET new == IF act = "sync"
                         THEN [NoRow EXCEPT !.state = "failed", !.refusal = "held"]
                       ELSE IF run # "open"
                         THEN [NoRow EXCEPT !.state = "failed", !.refusal = "run"]
                       ELSE [NoRow EXCEPT !.state = "running", !.stage = "admitted"]
            IN \/ /\ CommitOk(new, FALSE)
                  /\ admitSentAt' = sentAt /\ admitCtx' = cctx /\ admitRun' = run
                  /\ UNCHANGED <<outbox, clientSaw>>
               \/ \* torn admission append: 5xx, nothing indexed, outbox stays pre-ACK
                  /\ torn' = TRUE
                  /\ UNCHANGED <<mem, disk, fiber, corruptMid, outbox, clientSaw, admv>>
  /\ UNCHANGED <<hostv, gatev, sent, sentAt, octx, cctx, act>>

Ack ==
  /\ HostUp /\ outbox = "pre" /\ octx = cctx /\ mem.state # "none"
  /\ outbox' = "post"
  /\ UNCHANGED <<jv, hostv, gatev, sent, sentAt, octx, cctx, act, clientSaw, admv>>

\* Post-ACK wait (SSE or long-poll).  The client stops on a status in ITS terminal set.
Observe ==
  /\ HostUp /\ outbox = "post"
  /\ clientSaw' = IF mem.state = "none" THEN "refused" ELSE mem.state
  /\ outbox' = IF mem.state = "none" \/ mem.state \in ClientTerminal THEN "empty" ELSE "post"
  /\ UNCHANGED <<jv, hostv, gatev, sent, sentAt, octx, cctx, act, admv>>

------------------------------------------------------------------------------
\* Host attempt.  DurableBeforeFork: the disk already holds `running`.
Fork ==
  /\ HostUp /\ ~fiber /\ mem.state = "running" /\ mem.stage = "admitted"
  /\ mem.step = "none" /\ disk.state = "running"
  /\ fiber' = TRUE
  /\ UNCHANGED <<mem, disk, torn, corruptMid, hostv, gatev, clientv, admv>>

SealFresh == pv \in {"sealed", "claimed"} /\ sealGen = docGen

\* authorize + preflight + prepare: run must be open; the single-use preview is claimed.
\* A refusal here settles the row (failed, notDispatched) in the same commit.
Prepare ==
  /\ HostUp /\ fiber /\ mem.state = "running" /\ mem.stage = "admitted"
  /\ IF run # "open"
       THEN Settle([mem EXCEPT !.refusal = "run"]) /\ UNCHANGED <<pv, claims>>
     ELSE IF Drift = "skip_preview_seal"
       THEN Commit([mem EXCEPT !.stage = "prepared"], FALSE) /\ UNCHANGED <<pv, claims>>
     ELSE IF pv # "sealed" \/ sealGen # docGen
       THEN Settle([mem EXCEPT !.refusal = "seal"]) /\ UNCHANGED <<pv, claims>>
     ELSE /\ Commit([mem EXCEPT !.stage = "prepared"], FALSE)
          /\ pv' = "claimed" /\ claims' = claims + 1
  /\ UNCHANGED <<hostv, run, sealGen, docGen, dispatches, runAtDispatch, sealAtDispatch,
                 clientv, admv>>

\* Step entry (validateDispatch, then the durable `running` step before send):
\* cancel, run checkpoint (completed is fine), seal re-derived.
Dispatch ==
  /\ HostUp /\ fiber /\ mem.state = "running" /\ mem.stage = "prepared" /\ mem.step = "none"
  /\ IF mem.cancel
       THEN Settle(mem) /\ UNCHANGED <<dispatches, runAtDispatch, sealAtDispatch>>
     ELSE IF run \notin {"open", "completed"}
       THEN Settle([mem EXCEPT !.refusal = "run"]) /\ UNCHANGED <<dispatches, runAtDispatch, sealAtDispatch>>
     ELSE IF ~SealFresh
       THEN Settle([mem EXCEPT !.refusal = "seal"]) /\ UNCHANGED <<dispatches, runAtDispatch, sealAtDispatch>>
     ELSE /\ Commit([mem EXCEPT !.step = "running"], FALSE)
          /\ dispatches' = dispatches + 1 /\ runAtDispatch' = run
          /\ sealAtDispatch' = "fresh"
  /\ UNCHANGED <<hostv, run, pv, sealGen, docGen, claims, clientv, admv>>

\* Step save: the native step's answer is durable on the step; the ACTION stays running.
\* `cancelled` only if Revit honored op.cancel before any effect.
StepResult(v) ==
  /\ HostUp /\ fiber /\ mem.state = "running" /\ mem.step = "running"
  /\ v \in {"succeeded", "failed", "failedEff", "unknown"} \cup (IF mem.cancel THEN {"cancelled"} ELSE {})
  /\ Commit([mem EXCEPT !.step = v, !.eff = (v \in {"succeeded", "failedEff"})], FALSE)
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* settleExit: the attempt's Exit settles the action once, from its steps.  A step still
\* running (interrupted exit) is recorded unknown and settles the action unknown.
ActionSettle ==
  /\ HostUp /\ fiber /\ mem.state = "running" /\ mem.stage = "prepared" /\ mem.step # "none"
  /\ Settle([mem EXCEPT !.step = IF @ = "running" THEN "unknown" ELSE @])
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* A prepared action that returns with zero native steps (synthesized preview,
\* work-write-boundary.ts:355) settles succeeded with no effect.
SettleZeroStep ==
  /\ HostUp /\ fiber /\ mem.state = "running" /\ mem.stage = "prepared"
  /\ mem.step = "none" /\ ~mem.cancel
  /\ Commit([mem EXCEPT !.state = "succeeded"], TRUE)
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* Cancel re-checks `running` INSIDE the commit (forbids D1).  The D1 mutant trusts the
\* snapshot it took before awaiting the read owner's Stop: any row that ever ran.
Cancel ==
  /\ HostUp /\ ~mem.cancel
  /\ IF Drift = "cancel_mutates_terminal" THEN mem.stage # "none" ELSE mem.state = "running"
  /\ Commit([mem EXCEPT !.cancel = TRUE], FALSE)
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* ADR 0038: a run closes once; a closed run never reopens.
CloseRun(reason) ==
  /\ HostUp /\ run = "open" /\ reason \in {"completed", "failed", "stopped"}
  /\ run' = reason
  /\ UNCHANGED <<jv, hostv, pv, sealGen, docGen, claims, dispatches, runAtDispatch,
                 sealAtDispatch, clientv, admv>>

\* Reconciliation of an unknown row from native receipt evidence; never redispatches.
Recover(v) ==
  /\ HostUp /\ ~fiber /\ mem.state = "unknown" /\ v \in {"succeeded", "failed"}
  /\ LET known == mem.step \in {"succeeded", "failed", "failedEff", "cancelled"}
         step  == IF known THEN mem.step ELSE IF mem.step = "none" THEN "none" ELSE v
     IN /\ (known \/ mem.step = "none") => v = "failed"   \* one branch when nothing to learn
        /\ Settle([mem EXCEPT !.step = step,
                              !.eff = (step \in {"succeeded", "failedEff"})])
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* Retirement-only re-entry (action-journal.ts:2204): an incomplete row whose effects are
\* proven reuses its step results and publishes only the retirement; nothing is redispatched.
\* A failed retirement append leaves the incomplete revision in place.
Retire ==
  /\ HostUp /\ ~fiber /\ mem.state = "incomplete" /\ mem.eff
  /\ \/ CommitOk([mem EXCEPT !.state = "succeeded"], FALSE)
     \/ torn' = TRUE /\ UNCHANGED <<mem, disk, fiber, corruptMid>>
  /\ UNCHANGED <<hostv, gatev, clientv, admv>>

\* Atomic compaction (write-temp + rename) drops a torn tail.
Compact ==
  /\ HostUp /\ torn
  /\ torn' = FALSE
  /\ UNCHANGED <<mem, disk, fiber, corruptMid, hostv, gatev, clientv, admv>>

------------------------------------------------------------------------------
\* Crash, external bit rot, boot.
Crash ==
  /\ HostUp
  /\ down' = TRUE /\ mem' = NoRow /\ fiber' = FALSE
  /\ run' = IF run = "open" THEN "restart" ELSE run
  /\ UNCHANGED <<disk, torn, corruptMid, rot, discardCause, discardedAt, now, pv, sealGen,
                 docGen, claims, dispatches, runAtDispatch, sealAtDispatch, clientv, admv>>

BitRot ==
  /\ down /\ ~rot /\ disk.state # "none"
  /\ rot' = TRUE
  /\ UNCHANGED <<jv, down, discardCause, discardedAt, now, gatev, clientv, admv>>

\* Load: a torn TAIL is tolerated and dropped; an interior corrupt line discards (ADR 0039).
Boot ==
  /\ down
  /\ down' = FALSE /\ torn' = FALSE
  /\ IF rot \/ corruptMid
       THEN /\ disk' = NoRow /\ mem' = NoRow /\ discardedAt' = now
            /\ discardCause' = IF corruptMid THEN "torn" ELSE "bitrot"
            /\ rot' = FALSE /\ corruptMid' = FALSE
       ELSE /\ mem' = Fold(disk) /\ disk' = Fold(disk)
            /\ UNCHANGED <<discardedAt, discardCause, rot, corruptMid>>
  /\ UNCHANGED <<fiber, now, gatev, clientv, admv>>

Quiet == HostUp /\ ~fiber /\ mem.state \notin {"running", "unknown", "incomplete"} /\ ~torn

Core ==
  \/ Preview \/ DocEdit \/ Tick \/ SwitchContext \/ Ack \/ Observe
  \/ \E k \in {"apply", "sync"} : Send(k)
  \/ \E b \in BOOLEAN : Admit(b)
  \/ Fork \/ Prepare \/ Dispatch \/ ActionSettle \/ SettleZeroStep \/ Cancel \/ Retire
  \/ Compact \/ Crash \/ BitRot \/ Boot
  \/ \E v \in Steps : StepResult(v)
  \/ \E v \in {"succeeded", "failed"} : Recover(v)
  \/ \E reason \in {"completed", "failed", "stopped"} : CloseRun(reason)

Terminal(r) == r.state \in {"succeeded", "failed", "cancelled", "incomplete"}
Retired(r) == [r EXCEPT !.state = "succeeded"]

\* History: the current terminal revision.  It is set by the first terminal revision and
\* may move only by the one legal refinement, incomplete -> retired succeeded.
Track ==
  settledRow' =
    IF \/ settledRow.state \in {"none", "unknown"} /\ Terminal(mem')
       \/ settledRow.state = "incomplete" /\ mem' = Retired(settledRow)
      THEN mem' ELSE settledRow

Done == Quiet /\ UNCHANGED vars

Next == (Core /\ Track) \/ Done

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Invariants.
\* A terminal revision is immutable; the row may vanish only with the host down or discarded.
TerminalStable ==
  Terminal(settledRow) =>
    \/ mem = settledRow
    \/ mem = NoRow /\ (down \/ discardCause # "none")

NoHiddenUncertainty ==
  \A r \in {mem, disk} : (r.step \in {"running", "unknown"} /\ r.state # "running") => r.state = "unknown"

CancelNeverRollback ==
  \A r \in {mem, disk} : r.state = "cancelled" => ~r.eff

KnownEffectNeverErased ==
  \A r \in {mem, disk} : (r.eff /\ Terminal(r)) => r.state \in {"succeeded", "incomplete"}

NoRedispatch == dispatches <= 1

DurableBeforeFork == fiber => disk.state = "running"

HoldIsNotDispatch ==
  \A r \in {mem, disk} : r.refusal = "held" => r.state = "failed" /\ r.step = "none" /\ ~fiber

\* No append ever buries a partial record in the interior of the file (D3).
NoSelfInducedInteriorCorruption == ~corruptMid

\* A torn append never costs the journal: boot discards only for external bit rot.
PartialAppendSafe == discardCause # "torn"

\* The client stops waiting on every host terminal status it observed (D5).
ClientObservesAllHostTerminals == clientSaw \in HostTerminal => outbox = "empty"

SingleUsePreviewSeal ==
  /\ claims <= 1
  /\ dispatches > 0 => sealAtDispatch = "fresh" /\ pv = "claimed"

DiscardEpochFence ==
  (discardedAt # -1 /\ mem.state # "none") => admitSentAt > discardedAt

ContextBound == admitCtx # NONE => admitCtx = octx

RunGateSound ==
  /\ runAtDispatch \in {NONE, "open", "completed"}
  /\ (mem.state # "none" /\ mem.refusal = "none") => admitRun = "open"
=============================================================================
