---- MODULE HostWorld ----
\* Coarse interactive world model of Pe.Host wrapping hostile Revit processes.
\* Grounded in:
\*   - Pe.Tools ADR 0060 (DocumentKey vs OpenFence, Save As atomic re-key, Detach isolation)
\*   - Pe.Tools ADR 0038 + ADR 0052 (sync / overwrite / discard of a project doc is held for the person)
\*   - Pe.Tools WorkCommit.tla (durable action journal, SDK receipt, conditional Work retirement)
\*   - Pe.Revit.Sdk ADR 0003 & ADR 0009 (single-threaded Revit queue, modals, hangs, crashes, reset)
\*   - Pe.Revit.Sdk docs/models/DocumentContent.tla (the trunk's nouns, Revit 2026.5 laws; LANES.md R-2):
\*       isModified  Revit IsModified, a law: set by an edit, cleared by a save (here a sync or Save As).
\*       digest      key K4, the content's identity. Never NumberOfSaves: a workshared local's own save
\*                   does not raise it (FALSIFIED in the SDK at d6d2ac3), so two locals share a save count
\*                   over different content. Every same-bytes check here (ApplyBackToMain, the
\*                   DispatchHead conflict gate) compares digests.
\*       source      the Source the bytes descend from. Save As and Detach mint a new one
\*                   (SaveAsMintsSource = TRUE in DocumentContent.tla).
\*
\* Default cfg runs wide enough for live 3D simulation (3 Revits, 3 Actors, 6 Docs).
\* Exhaustive checking uses HostWorld__Check.cfg with a finite StateConstraint.
\* Every lastEvent carries maturity "live" | "vision" from Maturity below, so a UI can stamp
\* LIVE TODAY vs TARGET VISION from TLC state alone.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Drift, MaxOps, MaxInc, MaxCut  \* MaxCut: depth budget read only by CheckConstraint

Revits == {"r1", "r2", "r3"}
Actors == {"user", "pea1", "pea2"}
Peas == {"pea1", "pea2"}
Docs == {"d_main", "d_link", "d_loc2", "d_detach", "d_saveas", "d_fam"}
ManifestDocs == {"d_main", "d_link", "d_loc2", "d_fam"}  \* reopened by an SDK reset
SyncableDocs == {"d_main", "d_loc2"}                     \* project docs only (ADR 0038 rule 3)
PrimaryTab == [r \in Revits |-> CASE r = "r1" -> "d_main" [] r = "r2" -> "d_loc2" [] r = "r3" -> "d_fam"]
OffJobs == {"duct_calc", "fan_curve", "pod_lint"}
Consumers == {"ducts", "fans", "pod"}
NONE == "none"
NO_OP == 0

\* Single source of truth for LIVE TODAY vs TARGET VISION (house Law 8).
\* Sync hold is built (ts/apps/host/src/guards.ts, ScriptSaveHold.cs); bring-back and branch discard are not.
VisionActions == {"ApplyBackToMain", "DiscardDetachedBranch"}
VisionKinds == {"apply_back"}
Maturity(action, kind) == IF action \in VisionActions \/ kind \in VisionKinds THEN "vision" ELSE "live"

VARIABLES
    hostPhase,      \* "up" | "crashed"
    cutRev,         \* monotonic atomic host snapshot cut
    actors,         \* [Actors -> [role, active]] projected directly by the 3D scene
    revitPhase,     \* [Revits -> {"ready", "busy", "modal", "hung", "crashed"}]
    revitInc,       \* [Revits -> 1..MaxInc]
    revitQueue,     \* [Revits -> Seq(OpIds)] single-threaded FIFO queue per Revit
    revitRunning,   \* [Revits -> OpIds \cup {NO_OP}] at most one op on API thread
    activeDoc,      \* [Revits -> Docs \cup {NONE}] Revit's active tab; never a write target
    docs,           \* [Docs -> [revit, open, inc, openId, epoch, role, source, isModified, digest, baseDigest,
                    \*           sandboxDirty]]
    nextOpenId,     \* monotonic openId allocator
    work,           \* [Docs -> [staged, version, committedVersion, owner]]
    offThread,      \* [OffJobs -> {"idle", "running"}]
    consumers,      \* [Consumers -> [cut, torn]] views/Pods reading one closed host cut
    sources,        \* set of [from, to, source, kind, maturity] edges; source is the Source `to` holds after
    ops,            \* [1..MaxOps -> op record with monotonic seq]
    nextOpSlot,     \* 1..MaxOps round-robin slot cursor
    nextOpSeq,      \* monotonic operation sequence id (prevents visual slot-recycling jumps)
    receipts,       \* [1..MaxOps -> "none" | "landed"] SDK native receipt survives host crash
    lastEvent       \* [action, actor, revit, doc, opSlot, detail, maturity]

vars == <<hostPhase, cutRev, actors, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
          docs, nextOpenId, work, offThread, consumers, sources, ops, nextOpSlot, nextOpSeq,
          receipts, lastEvent>>

Ev(action, actor, revit, doc, slot, kind, detail) ==
    [action |-> action, actor |-> actor, revit |-> revit, doc |-> doc, opSlot |-> slot,
     detail |-> detail, maturity |-> Maturity(action, kind)]

Edge(from, to, source, kind) ==
    [from |-> from, to |-> to, source |-> source, kind |-> kind, maturity |-> Maturity("", kind)]

EmptyOp ==
    [seq |-> 0, active |-> FALSE, actor |-> NONE, kind |-> NONE, doc |-> NONE, revit |-> NONE,
     fInc |-> 0, fOpenId |-> 0, fEpoch |-> 0, stage |-> "empty", landed |-> 0,
     validAtApply |-> TRUE, leakedMain |-> FALSE, appliedDoc |-> NONE,
     consumedVersion |-> 0, baseDigest |-> 0, approved |-> FALSE]

EmptyWork == [staged |-> FALSE, version |-> 0, committedVersion |-> 0, owner |-> NONE]

\* ponytail: digest is a per-doc content counter, sound for every comparison here (a doc against itself or
\* against a baseDigest copied from it); a cross-doc same-bytes check needs DocumentContent's global `fresh`.
Doc(revit, open, openId, role, source) ==
    [revit |-> revit, open |-> open, inc |-> 1, openId |-> openId, epoch |-> 0, role |-> role,
     source |-> source, isModified |-> FALSE, digest |-> 0, baseDigest |-> 0, sandboxDirty |-> FALSE]

InitDocs ==
    [d \in Docs |->
        CASE d = "d_main"   -> Doc("r1", TRUE,  1, "main",    "src_central")
          [] d = "d_link"   -> Doc("r1", TRUE,  4, "link",    "src_link")
          [] d = "d_loc2"   -> Doc("r2", TRUE,  2, "peer",    "src_central")
          [] d = "d_detach" -> Doc("r2", FALSE, 0, "sandbox", NONE)
          [] d = "d_saveas" -> Doc("r1", FALSE, 0, "main",    NONE)
          [] d = "d_fam"    -> Doc("r3", TRUE,  3, "family",  "src_fam")]

Init ==
    /\ hostPhase = "up"
    /\ cutRev = 1
    /\ actors = [a \in Actors |-> [role |-> IF a = "user" THEN "human" ELSE "pea", active |-> FALSE]]
    /\ revitPhase = [r \in Revits |-> "ready"]
    /\ revitInc = [r \in Revits |-> 1]
    /\ revitQueue = [r \in Revits |-> <<>>]
    /\ revitRunning = [r \in Revits |-> NO_OP]
    /\ activeDoc = PrimaryTab
    /\ docs = InitDocs
    /\ nextOpenId = 5
    /\ work = [d \in Docs |-> IF d = "d_main"
                              THEN [EmptyWork EXCEPT !.staged = TRUE, !.version = 1, !.owner = "user"]
                              ELSE EmptyWork]
    /\ offThread = [j \in OffJobs |-> "idle"]
    /\ consumers = [c \in Consumers |-> [cut |-> 1, torn |-> FALSE]]
    /\ sources = {Edge("src_central", "d_main", "src_central", "local"),
                  Edge("src_central", "d_loc2", "src_central", "local")}
    /\ ops = [i \in 1..MaxOps |-> EmptyOp]
    /\ nextOpSlot = 1
    /\ nextOpSeq = 1
    /\ receipts = [i \in 1..MaxOps |-> "none"]
    /\ lastEvent = Ev("Init", "host", NONE, NONE, 0, NONE, "Host kernel online; 3 Revit sessions connected")

HostUp == hostPhase = "up"
AdvanceSlot(s) == IF s = MaxOps THEN 1 ELSE s + 1
SlotFree(i) == ops[i].stage \in {"empty", "committed", "previewed", "refused_stale", "refused_closed",
                                 "refused_conflict", "rejected_by_human", "cancelled", "abandoned"}

\* Write scope per actor; reads and sync proposals are not scoped by this.
InScope(actor, d) ==
    CASE actor = "pea1" -> d \in {"d_detach", "d_loc2"}
      [] actor = "pea2" -> d = "d_fam"
      [] actor = "user" -> d \in {"d_main", "d_saveas"}

FenceMatches(op, d) ==
    /\ docs[d].open
    /\ docs[d].inc = op.fInc
    /\ docs[d].openId = op.fOpenId
    /\ docs[d].epoch = op.fEpoch

InQueue(r, id) == \E k \in 1..Len(revitQueue[r]) : revitQueue[r][k] = id
RemoveFromSeq(seq, idx) ==
    [k \in 1..(Len(seq) - 1) |-> IF k < idx THEN seq[k] ELSE seq[k + 1]]

MarkActor(actor) == [a \in Actors |-> [actors[a] EXCEPT !.active = (a = actor)]]
Quiet == [a \in Actors |-> [actors[a] EXCEPT !.active = FALSE]]

\* WorkCommit.tla rule: a landed write retires Work only if nobody edited it since enqueue.
RetireWork(w, v) ==
    IF w.version = v \/ Drift = "clobber_newer_work"
    THEN [w EXCEPT !.staged = FALSE, !.committedVersion = v]
    ELSE w

\* The tab left active when doc d closes in Revit r.
TabAfterClose(r, d) ==
    IF activeDoc[r] # d THEN activeDoc[r]
    ELSE IF r = "r2" /\ docs["d_loc2"].open THEN "d_loc2" ELSE NONE

------------------------------------------------------------------------
(* 1. Off-Revit Host Compute & consumer views *)

StartOffThread(actor, job) ==
    /\ HostUp
    /\ offThread[job] = "idle"
    /\ offThread' = [offThread EXCEPT ![job] = "running"]
    /\ actors' = MarkActor(actor)
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("StartOffThread", actor, "host", NONE, 0, NONE, job)
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, work, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

FinishOffThread(job) ==
    /\ HostUp
    /\ offThread[job] = "running"
    /\ offThread' = [offThread EXCEPT ![job] = "idle"]
    /\ actors' = Quiet
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("FinishOffThread", "host", "host", NONE, 0, NONE, job)
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, work, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

\* Views and user Pods read the host's closed cut; no Revit queue is touched.
\* Correct kernel publishes to every consumer in one step; torn_consumer_cut publishes one at a time.
SyncConsumers(batch) ==
    /\ HostUp
    /\ batch = Consumers \/ (Drift = "torn_consumer_cut" /\ Cardinality(batch) = 1)
    /\ \E c \in batch : consumers[c].cut # cutRev
    /\ consumers' = [c \in Consumers |->
                       IF c \in batch
                       THEN [cut |-> cutRev, torn |-> \E o \in Consumers \ batch : consumers[o].cut # cutRev]
                       ELSE consumers[c]]
    /\ lastEvent' = Ev("SyncConsumers", "host", "host", NONE, 0, NONE,
                       "Views & Pods picked up the closed host cut")
    /\ UNCHANGED <<hostPhase, cutRev, actors, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, work, offThread, sources, ops, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
(* 2. Staging Work & Proposing Fenced Operations *)

StageWork(actor, d) ==
    /\ HostUp
    /\ docs[d].open
    /\ ~work[d].staged
    /\ InScope(actor, d)
    /\ work' = [work EXCEPT ![d] = [@ EXCEPT !.staged = TRUE, !.version = @ + 1, !.owner = actor]]
    /\ actors' = MarkActor(actor)
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("StageWork", actor, docs[d].revit, d, 0, NONE, "Draft edit staged in Host Work")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, offThread, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

\* Work is never locked while Revit runs: the owner keeps editing a doc whose write is in flight.
EditWorkWhileBusy(d) ==
    /\ HostUp
    /\ work[d].owner # NONE
    /\ \E i \in 1..MaxOps : /\ ops[i].doc = d
                            /\ ops[i].kind \in {"write", "preview"}
                            /\ ops[i].stage \in {"queued", "in_revit"}
    /\ work' = [work EXCEPT ![d] = [@ EXCEPT !.staged = TRUE, !.version = @ + 1]]
    /\ actors' = MarkActor(work[d].owner)
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("EditWorkWhileBusy", work[d].owner, docs[d].revit, d, 0, NONE,
                       "Work edited while Revit runs the previous version")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, offThread, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

\* One constructor for every op. stage: "queued" (enters revitQueue), "held_for_human", "refused_conflict".
Propose(actor, kind, d, stage, consumed, baseDigest, leaked, action, detail) ==
    LET s == nextOpSlot
        r == docs[d].revit
    IN /\ SlotFree(s)
       /\ stage = "queued" => (Len(revitQueue[r]) < 3 /\ revitPhase[r] # "crashed")
       /\ ops' = [ops EXCEPT ![s] =
             [EmptyOp EXCEPT !.seq = nextOpSeq, !.active = (stage # "refused_conflict"),
                             !.actor = actor, !.kind = kind, !.doc = d, !.revit = r,
                             !.fInc = docs[d].inc, !.fOpenId = docs[d].openId, !.fEpoch = docs[d].epoch,
                             !.stage = stage, !.leakedMain = leaked,
                             !.consumedVersion = consumed, !.baseDigest = baseDigest]]
       /\ revitQueue' = IF stage = "queued" THEN [revitQueue EXCEPT ![r] = Append(@, s)] ELSE revitQueue
       /\ receipts' = [receipts EXCEPT ![s] = "none"]
       /\ nextOpSlot' = AdvanceSlot(s)
       /\ nextOpSeq' = nextOpSeq + 1
       /\ actors' = MarkActor(actor)
       /\ cutRev' = cutRev + 1
       /\ lastEvent' = Ev(action, actor, r, d, s, kind, detail)

ProposeUnchanged == UNCHANGED <<hostPhase, revitPhase, revitInc, revitRunning, activeDoc, docs,
                                 nextOpenId, work, offThread, consumers, sources>>

EnqueueRead(actor, d) ==
    /\ HostUp
    /\ docs[d].open
    /\ Propose(actor, "read", d, "queued", 0, 0, FALSE, "EnqueueRead", "Fenced read queued")
    /\ ProposeUnchanged

EnqueueWrite(actor, d) ==
    /\ HostUp
    /\ docs[d].open
    /\ work[d].staged
    /\ InScope(actor, d)
    /\ LET targetD == IF Drift = "leak_sandbox_to_main" /\ actor = "pea1" /\ d = "d_detach"
                      THEN "d_main" ELSE d
       IN Propose(actor, "write", targetD, "queued", work[d].version, 0,
                  actor = "pea1" /\ targetD = "d_main",
                  "EnqueueWrite", "Work write admitted to journal & queued")
    /\ ProposeUnchanged

\* TransactRead: runs in Revit, rolls back, changes nothing but the op's stage.
EnqueuePreview(actor, d) ==
    /\ HostUp
    /\ docs[d].open
    /\ work[d].staged
    /\ InScope(actor, d)
    /\ Propose(actor, "preview", d, "queued", work[d].version, 0, FALSE,
               "EnqueuePreview", "Preview queued: runs then rolls back")
    /\ ProposeUnchanged

EnqueueSync(actor, d) ==
    /\ HostUp
    /\ actor \in Peas
    /\ d \in SyncableDocs
    /\ docs[d].open
    /\ Propose(actor, "sync", d, IF Drift = "auto_sync" THEN "queued" ELSE "held_for_human", 0, 0, FALSE,
               "EnqueueSync", "Pea asked to Synchronize with Central: held for the person")
    /\ ProposeUnchanged

\* Bring a detached branch's edits back to d_main: held for review, or refused if main moved on.
ApplyBackToMain ==
    /\ HostUp
    /\ docs["d_detach"].open
    /\ docs["d_main"].open
    /\ docs["d_detach"].digest # docs["d_detach"].baseDigest
    /\ LET base == docs["d_detach"].baseDigest
           stage == CASE docs["d_main"].digest # base    -> "refused_conflict"
                      [] Drift = "unreviewed_merge"       -> "queued"
                      [] OTHER                            -> "held_for_human"
       IN Propose("pea1", "apply_back", "d_main", stage, 0, base, FALSE, "ApplyBackToMain",
                  IF stage = "refused_conflict" THEN "Bring-back refused: d_main advanced past branch base"
                  ELSE "Pea proposed bringing detached edits back to d_main")
    /\ ProposeUnchanged

ApproveHeldAct(s) ==
    /\ HostUp
    /\ ops[s].stage = "held_for_human"
    /\ LET r == ops[s].revit
       IN /\ Len(revitQueue[r]) < 3
          /\ revitPhase[r] # "crashed"
          /\ ops' = [ops EXCEPT ![s].stage = "queued", ![s].approved = TRUE]
          /\ revitQueue' = [revitQueue EXCEPT ![r] = Append(@, s)]
          /\ lastEvent' = Ev("ApproveHeldAct", "user", r, ops[s].doc, s, ops[s].kind,
                             "Person approved the held act; it queues under its original fence")
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitRunning, activeDoc, docs, nextOpenId, work,
                   offThread, consumers, sources, nextOpSlot, nextOpSeq, receipts>>

RejectHeldAct(s) ==
    /\ HostUp
    /\ ops[s].stage = "held_for_human"
    /\ ops' = [ops EXCEPT ![s].stage = "rejected_by_human", ![s].active = FALSE]
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("RejectHeldAct", "user", ops[s].revit, ops[s].doc, s, ops[s].kind,
                       "Person rejected the held act")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc, docs, nextOpenId,
                   work, offThread, consumers, sources, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
(* 3. Fence Gate & Single-Threaded Revit Execution *)

RefusalAction == [refused_closed |-> "RefuseClosed", refused_stale |-> "RefuseStaleFence",
                  refused_conflict |-> "RefuseConflict"]

DispatchHead(r) ==
    /\ HostUp
    \* dispatch_while_hung starts the next call while a hung one still owns the API thread.
    /\ \/ revitPhase[r] = "ready" /\ revitRunning[r] = NO_OP
       \/ Drift = "dispatch_while_hung" /\ revitPhase[r] = "hung"
    /\ Len(revitQueue[r]) > 0
    /\ LET s == Head(revitQueue[r])
           op == ops[s]
           d == op.doc
           \* The fence names the target; Revit's active tab never does.
           applied == IF Drift = "target_active_tab" /\ activeDoc[r] # NONE THEN activeDoc[r] ELSE d
           fenceOk == FenceMatches(op, d)
           admit == IF Drift = "skip_fence_check" THEN docs[d].open ELSE fenceOk
           refusal == CASE ~docs[d].open \/ (op.kind = "apply_back" /\ ~docs["d_detach"].open) -> "refused_closed"
                        [] ~admit                                                               -> "refused_stale"
                        [] op.kind = "apply_back" /\ docs[d].digest # op.baseDigest             -> "refused_conflict"
                        [] OTHER                                                                -> NONE
       IN /\ revitQueue' = [revitQueue EXCEPT ![r] = Tail(@)]
          /\ IF refusal # NONE
             THEN /\ ops' = [ops EXCEPT ![s].stage = refusal, ![s].active = FALSE]
                  /\ UNCHANGED <<revitPhase, revitRunning>>
                  /\ lastEvent' = Ev(RefusalAction[refusal], op.actor, r, d, s, op.kind,
                                     "Fence gate refused op: " \o refusal)
             ELSE /\ ops' = [ops EXCEPT ![s].stage = "in_revit", ![s].validAtApply = fenceOk,
                                        ![s].appliedDoc = applied]
                  /\ revitPhase' = [revitPhase EXCEPT ![r] = "busy"]
                  /\ revitRunning' = [revitRunning EXCEPT ![r] = s]
                  /\ lastEvent' = Ev("DispatchToRevit", op.actor, r, d, s, op.kind,
                                     "Fence verified; entered Revit API thread")
    /\ actors' = Quiet
    /\ cutRev' = cutRev + 1
    /\ UNCHANGED <<hostPhase, revitInc, activeDoc, docs, nextOpenId, work, offThread, consumers, sources,
                   nextOpSlot, nextOpSeq, receipts>>

Journaled == {"write", "sync", "apply_back"}  \* left in_revit across a host crash until receipts reconcile

CompleteInRevit(r) ==
    /\ revitPhase[r] = "busy"
    /\ revitRunning[r] # NO_OP
    /\ LET s == revitRunning[r]
           op == ops[s]
           d == op.appliedDoc
       IN /\ revitPhase' = [revitPhase EXCEPT ![r] = "ready"]
          /\ revitRunning' = [revitRunning EXCEPT ![r] = NO_OP]
          /\ receipts' = [receipts EXCEPT ![s] = "landed"]
          \* An edit mints a digest and sets IsModified; a sync saves and clears it. Reads and previews
          \* (rolled back) change neither.
          /\ docs' = CASE op.kind \in {"write", "apply_back"}
                          -> [docs EXCEPT ![d].digest = @ + 1, ![d].isModified = TRUE,
                                          ![d].sandboxDirty = (@ \/ op.leakedMain)]
                       [] op.kind = "sync" -> [docs EXCEPT ![d].isModified = FALSE]
                       [] OTHER -> docs
          /\ ops' = [ops EXCEPT ![s].stage = (CASE op.kind \in Journaled /\ ~HostUp -> "in_revit"
                                                 [] op.kind = "preview"            -> "previewed"
                                                 [] OTHER                          -> "committed"),
                                ![s].active = (op.kind \in Journaled /\ ~HostUp),
                                ![s].landed = @ + 1]
          /\ work' = IF op.kind = "write" /\ HostUp
                     THEN [work EXCEPT ![op.doc] = RetireWork(@, op.consumedVersion)]
                     ELSE work
          /\ sources' = IF op.kind = "apply_back"
                        THEN sources \cup {Edge("d_detach", "d_main", docs["d_main"].source, "apply_back")}
                        ELSE sources
          /\ lastEvent' = Ev("CompleteInRevit", op.actor, r, d, s, op.kind,
                             (CASE op.kind = "write"      -> "Revit committed write & wrote SDK receipt"
                                [] op.kind = "preview"    -> "Preview ran & rolled back; model unchanged"
                                [] op.kind = "sync"       -> "Synchronized with Central"
                                [] op.kind = "apply_back" -> "Detached edits brought back to d_main"
                                [] OTHER                  -> "Revit read snapshot delivered"))
    /\ cutRev' = cutRev + 1
    /\ UNCHANGED <<hostPhase, actors, revitInc, revitQueue, activeDoc, nextOpenId, offThread, consumers,
                   nextOpSlot, nextOpSeq>>

CancelQueuedOp(r) ==
    /\ HostUp
    /\ Len(revitQueue[r]) > 0
    /\ revitPhase[r] \in {"modal", "hung", "busy"}
    /\ LET s == revitQueue[r][Len(revitQueue[r])]
       IN /\ revitQueue' = [revitQueue EXCEPT ![r] = RemoveFromSeq(@, Len(@))]
          /\ ops' = [ops EXCEPT ![s].stage = "cancelled", ![s].active = FALSE]
          /\ lastEvent' = Ev("CancelQueuedOp", ops[s].actor, r, ops[s].doc, s, ops[s].kind,
                             "Bounded ladder evicted queued op before dispatch")
    /\ cutRev' = cutRev + 1
    /\ UNCHANGED <<hostPhase, actors, revitPhase, revitInc, revitRunning, activeDoc, docs, nextOpenId,
                   work, offThread, consumers, sources, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
(* 4. Document Lifecycle: Tabs, Detach Branch, Save As, Close & Reopen, Discard *)

SwitchActiveTab(r, d) ==
    /\ docs[d].open
    /\ docs[d].revit = r
    /\ activeDoc[r] # d
    /\ revitPhase[r] \in {"ready", "busy"}
    /\ activeDoc' = [activeDoc EXCEPT ![r] = d]
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("SwitchActiveTab", "user", r, d, 0, NONE, "Engineer switched Revit's active tab")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, docs, nextOpenId, work,
                   offThread, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

\* ADR 0060: a detach starts a new lifetime with empty state; d_main keeps its own.
\* The copy mints a new Source and inherits d_main's content, so its digest and baseDigest are d_main's.
DetachCopyForPea ==
    /\ HostUp
    /\ docs["d_main"].open
    /\ ~docs["d_detach"].open
    /\ revitPhase["r2"] \in {"ready", "busy"}
    /\ docs' = [docs EXCEPT !["d_detach"] =
                  [Doc("r2", TRUE, nextOpenId, "sandbox", "src_detach") EXCEPT
                     !.inc = revitInc["r2"], !.digest = docs["d_main"].digest,
                     !.baseDigest = docs["d_main"].digest]]
    /\ activeDoc' = [activeDoc EXCEPT !["r2"] = "d_detach"]
    /\ work' = [work EXCEPT !["d_detach"] = EmptyWork]
    /\ sources' = sources \cup {Edge("d_main", "d_detach", "src_detach", "detach")}
    /\ nextOpenId' = nextOpenId + 1
    /\ actors' = MarkActor("pea1")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("DetachCopyForPea", "pea1", "r2", "d_detach", 0, NONE,
                       "Pea detached copy into R2025 Sandbox; main doc untouched")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, offThread, consumers,
                   ops, nextOpSlot, nextOpSeq, receipts>>

DiscardDetachedBranch ==
    /\ HostUp
    /\ docs["d_detach"].open
    /\ revitPhase["r2"] = "ready"
    /\ docs' = [docs EXCEPT !["d_detach"].open = FALSE]
    /\ activeDoc' = [activeDoc EXCEPT !["r2"] = TabAfterClose("r2", "d_detach")]
    /\ work' = [work EXCEPT !["d_detach"] = EmptyWork]
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("DiscardDetachedBranch", "user", "r2", "d_detach", 0, NONE,
                       "Detached branch discarded; d_main untouched")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, nextOpenId, offThread,
                   consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

SaveAsMainDoc ==
    /\ HostUp
    /\ docs["d_main"].open
    /\ ~docs["d_saveas"].open
    /\ revitPhase["r1"] = "ready"
    /\ docs' = [docs EXCEPT
                  !["d_main"].open = FALSE,
                  \* Save As writes a new file under a new Source: same content and digest, not modified.
                  !["d_saveas"] = [docs["d_main"] EXCEPT !.inc = revitInc["r1"], !.epoch = @ + 1,
                                                         !.source = "src_saveas", !.isModified = FALSE,
                                                         !.sandboxDirty = FALSE]]
    /\ activeDoc' = [activeDoc EXCEPT !["r1"] = IF @ = "d_main" THEN "d_saveas" ELSE @]
    \* Only a Save As moves state (ADR 0060); drop_work_on_saveas loses it instead.
    /\ work' = [work EXCEPT !["d_saveas"] = IF Drift = "drop_work_on_saveas" THEN @ ELSE work["d_main"],
                            !["d_main"] = [@ EXCEPT !.staged = FALSE, !.owner = NONE]]
    /\ sources' = sources \cup {Edge("d_main", "d_saveas", "src_saveas", "saveas")}
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("SaveAsMainDoc", "user", "r1", "d_saveas", 0, NONE,
                       "Save As advanced epoch & atomically moved staged Work")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, nextOpenId, offThread,
                   consumers, ops, nextOpSlot, nextOpSeq, receipts>>

CloseAndReopenDoc(d) ==
    /\ HostUp
    /\ docs[d].open
    /\ revitPhase[docs[d].revit] = "ready"
    /\ docs' = [docs EXCEPT ![d].openId = nextOpenId, ![d].epoch = 0]
    /\ nextOpenId' = nextOpenId + 1
    /\ actors' = MarkActor("user")
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("CloseAndReopenDoc", "user", docs[d].revit, d, 0, NONE,
                       "Document closed & reopened: fresh OpenFence minted")
    /\ UNCHANGED <<hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc, work, offThread,
                   consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
(* 5. Revit Hostility: Modal Dialogs, API Hangs, Crashes, and SDK Reset *)

RevitModalJam(r) ==
    /\ revitPhase[r] \in {"ready", "busy"}
    /\ revitPhase' = [revitPhase EXCEPT ![r] = "modal"]
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("RevitModalJam", "revit", r, NONE, 0, NONE,
                       "Revit threw an unexpected modal dialog; API thread blocked")
    /\ UNCHANGED <<hostPhase, actors, revitInc, revitQueue, revitRunning, activeDoc, docs, nextOpenId,
                   work, offThread, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

RevitApiHang(r) ==
    /\ revitPhase[r] = "busy"
    /\ revitPhase' = [revitPhase EXCEPT ![r] = "hung"]
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("RevitApiHang", "revit", r, NONE, 0, NONE, "Revit API thread hung (unresponsive)")
    /\ UNCHANGED <<hostPhase, actors, revitInc, revitQueue, revitRunning, activeDoc, docs, nextOpenId,
                   work, offThread, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

Abandon(r) ==
    [i \in 1..MaxOps |->
        IF i = revitRunning[r] \/ InQueue(r, i)
        THEN [ops[i] EXCEPT !.stage = "abandoned", !.active = FALSE]
        ELSE ops[i]]

RevitCrash(r) ==
    /\ revitPhase[r] \in {"ready", "busy", "modal", "hung"}
    /\ revitInc[r] < MaxInc
    /\ revitPhase' = [revitPhase EXCEPT ![r] = "crashed"]
    /\ revitRunning' = [revitRunning EXCEPT ![r] = NO_OP]
    /\ revitQueue' = [revitQueue EXCEPT ![r] = <<>>]
    /\ activeDoc' = [activeDoc EXCEPT ![r] = NONE]
    /\ docs' = [d \in Docs |-> IF docs[d].revit = r THEN [docs[d] EXCEPT !.open = FALSE] ELSE docs[d]]
    /\ ops' = Abandon(r)
    /\ cutRev' = cutRev + 1
    /\ lastEvent' = Ev("RevitCrash", "revit", r, NONE, 0, NONE,
                       "Revit crashed! Host retained Work & isolated other sessions")
    /\ UNCHANGED <<hostPhase, actors, revitInc, nextOpenId, work, offThread, consumers, sources,
                   nextOpSlot, nextOpSeq, receipts>>

DismissModal(r) ==
    /\ HostUp
    /\ revitPhase[r] = "modal"
    /\ LET runningId == revitRunning[r]
       IN /\ revitPhase' = [revitPhase EXCEPT ![r] = "ready"]
          /\ revitRunning' = [revitRunning EXCEPT ![r] = NO_OP]
          /\ ops' = IF runningId = NO_OP THEN ops
                    ELSE [ops EXCEPT ![runningId].stage = "cancelled", ![runningId].active = FALSE]
          /\ cutRev' = cutRev + 1
          /\ lastEvent' = Ev("DismissModal", "sdk", r, NONE, 0, NONE,
                             "SDK dismissed blocking dialog & resumed queue")
    /\ UNCHANGED <<hostPhase, actors, revitInc, revitQueue, activeDoc, docs, nextOpenId, work, offThread,
                   consumers, sources, nextOpSlot, nextOpSeq, receipts>>

SessionResetRevit(r) ==
    /\ HostUp
    /\ revitPhase[r] \in {"hung", "crashed"}
    /\ revitInc[r] < MaxInc
    /\ LET newInc == revitInc[r] + 1
       IN /\ revitPhase' = [revitPhase EXCEPT ![r] = "ready"]
          /\ revitInc' = [revitInc EXCEPT ![r] = newInc]
          /\ revitRunning' = [revitRunning EXCEPT ![r] = NO_OP]
          /\ revitQueue' = [revitQueue EXCEPT ![r] = <<>>]
          /\ activeDoc' = [activeDoc EXCEPT ![r] = PrimaryTab[r]]
          /\ ops' = Abandon(r)
          /\ docs' = [d \in Docs |->
                       IF docs[d].revit = r /\ d \in ManifestDocs
                       THEN [docs[d] EXCEPT !.open = TRUE, !.inc = newInc, !.openId = nextOpenId, !.epoch = 0]
                       ELSE docs[d]]
          /\ nextOpenId' = nextOpenId + 1
          /\ cutRev' = cutRev + 1
          /\ lastEvent' = Ev("SessionResetRevit", "sdk", r, NONE, 0, NONE,
                             "SDK reset Revit with fresh incarnation & reopened manifest")
    /\ UNCHANGED <<hostPhase, actors, work, offThread, consumers, sources, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
(* 6. Rare Host Crash & Journal/Receipt Recovery *)

HostCrash ==
    /\ hostPhase = "up"
    /\ \E r \in Revits : revitRunning[r] # NO_OP
    /\ hostPhase' = "crashed"
    /\ offThread' = [j \in OffJobs |-> "idle"]
    /\ lastEvent' = Ev("HostCrash", "host", NONE, NONE, 0, NONE,
                       "Rare host restart triggered; durable journal holds intent")
    /\ UNCHANGED <<cutRev, actors, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
                   docs, nextOpenId, work, consumers, sources, ops, nextOpSlot, nextOpSeq, receipts>>

LandedInFlight(i) == ops[i].stage = "in_revit" /\ receipts[i] = "landed"

HostRecover ==
    /\ hostPhase = "crashed"
    /\ hostPhase' = "up"
    /\ cutRev' = cutRev + 1
    /\ ops' = [i \in 1..MaxOps |->
                 IF LandedInFlight(i)
                 THEN [ops[i] EXCEPT !.stage = "committed", !.active = FALSE,
                                     !.landed = IF Drift = "redispatch_on_recover" THEN @ + 1 ELSE @]
                 ELSE ops[i]]
    /\ work' = [d \in Docs |->
                 LET landed == {i \in 1..MaxOps : LandedInFlight(i) /\ ops[i].kind = "write" /\ ops[i].doc = d}
                 IN IF landed = {} THEN work[d]
                    ELSE RetireWork(work[d], ops[CHOOSE i \in landed : TRUE].consumedVersion)]
    /\ lastEvent' = Ev("HostRecover", "host", "host", NONE, 0, NONE,
                       "Host reconciled SDK receipts & retired landed Work without re-writing")
    /\ UNCHANGED <<actors, revitPhase, revitInc, revitQueue, revitRunning, activeDoc, docs, nextOpenId,
                   offThread, consumers, sources, nextOpSlot, nextOpSeq, receipts>>

------------------------------------------------------------------------
Next ==
    \/ \E a \in Actors, j \in OffJobs : StartOffThread(a, j)
    \/ \E j \in OffJobs : FinishOffThread(j)
    \/ SyncConsumers(Consumers)
    \/ \E c \in Consumers : SyncConsumers({c})
    \/ \E a \in Actors, d \in Docs : StageWork(a, d)
    \/ \E d \in Docs : EditWorkWhileBusy(d)
    \/ \E a \in Actors, d \in Docs : EnqueueRead(a, d)
    \/ \E a \in Actors, d \in Docs : EnqueueWrite(a, d)
    \/ \E a \in Actors, d \in Docs : EnqueuePreview(a, d)
    \/ \E a \in Peas, d \in SyncableDocs : EnqueueSync(a, d)
    \/ ApplyBackToMain
    \/ \E s \in 1..MaxOps : ApproveHeldAct(s)
    \/ \E s \in 1..MaxOps : RejectHeldAct(s)
    \/ \E r \in Revits : DispatchHead(r)
    \/ \E r \in Revits : CompleteInRevit(r)
    \/ \E r \in Revits : CancelQueuedOp(r)
    \/ \E r \in Revits, d \in Docs : SwitchActiveTab(r, d)
    \/ DetachCopyForPea
    \/ DiscardDetachedBranch
    \/ SaveAsMainDoc
    \/ \E d \in ManifestDocs : CloseAndReopenDoc(d)
    \/ \E r \in Revits : RevitModalJam(r)
    \/ \E r \in Revits : RevitApiHang(r)
    \/ \E r \in Revits : RevitCrash(r)
    \/ \E r \in Revits : DismissModal(r)
    \/ \E r \in Revits : SessionResetRevit(r)
    \/ HostCrash
    \/ HostRecover

Spec == Init /\ [][Next]_vars

\* Finite bound & display-free quotient view for exhaustive TLC verification.
\* cutRev is the depth budget and sits in the VIEW, so the explored set does not depend on worker order
\* (a bound over a variable the VIEW drops keeps whichever representative a worker reached first).
\* nextOpSeq is fixed by the ops' seq fields while slots never recycle (2 ops, MaxOps = 2).
\* Mutants run under this same bound, so a kill is a counterexample in the world the correct model passes.
\* ponytail: MaxCut = 5 is depth 4 (8 s); 6 is 1.8M states / 44 s. TLC checks invariants on successors one
\* step past the bound, so UnreviewedMerge (ApplyBackToMain first at cutRev 7) runs at MaxCut = 6.
\* Deeper correct paths (an approved bring-back landing) are reached only by -simulate or a narrowed probe.
CheckConstraint ==
    /\ cutRev <= MaxCut
    /\ nextOpSeq <= 3
    /\ nextOpenId <= 6

\* consumers are projected to (caught up?, torn) so raw cut numbers do not split states.
CheckView ==
    <<cutRev, hostPhase, revitPhase, revitInc, revitQueue, revitRunning, activeDoc,
      docs, nextOpenId, work, offThread, sources, ops, nextOpSlot, receipts,
      [c \in Consumers |-> <<consumers[c].cut = cutRev, consumers[c].torn>>]>>

------------------------------------------------------------------------
(* Safety Invariants checked live on EVERY transition by TLC *)

NeverTargetsWrongDoc ==
    \A i \in 1..MaxOps : ops[i].validAtApply

SingleThreadedRevit ==
    \A r \in Revits : (revitRunning[r] = NO_OP) \/ (revitPhase[r] \in {"busy", "modal", "hung"})

MainDocProtectedFromPea ==
    ~docs["d_main"].sandboxDirty

NoDoubleWriteAfterCrash ==
    \A i \in 1..MaxOps : ops[i].landed <= 1

WorkConservedOnSaveAs ==
    (docs["d_saveas"].open /\ ~docs["d_main"].open /\ work["d_main"].version > 0
     /\ docs["d_saveas"].digest = docs["d_main"].digest)
        => (work["d_saveas"].staged \/ work["d_saveas"].version > 0)

\* Rank 2: Revit applies an op to the doc its fence names, whatever tab is active.
FencedTargetIgnoresActiveTab ==
    \A i \in 1..MaxOps : ops[i].appliedDoc \in {NONE, ops[i].doc}

ActiveTabConsistent ==
    \A r \in Revits : activeDoc[r] = NONE \/ (docs[activeDoc[r]].open /\ docs[activeDoc[r]].revit = r)

\* Rank 3 / Rank 6: a held kind reaches Revit only after the person approved it.
ReviewedBeforeRevit(kind) ==
    \A i \in 1..MaxOps : (ops[i].kind = kind /\ ops[i].stage \in {"queued", "in_revit", "committed"})
                            => ops[i].approved

HumanMustApproveDestructive == ReviewedBeforeRevit("sync")

NoUnreviewedMerge == ReviewedBeforeRevit("apply_back")

\* Rank 4: Work that is no longer staged equals the version that landed; a newer edit is never clobbered.
NoClobberNewerWork ==
    \A d \in Docs : (work[d].owner # NONE /\ ~work[d].staged) => work[d].committedVersion = work[d].version

\* Rank 5-lite: every view and Pod reads the same closed host cut.
ConsumersSeeClosedCut ==
    \A c, o \in Consumers : /\ ~consumers[c].torn
                            /\ consumers[c].cut = consumers[o].cut
                            /\ consumers[c].cut <= cutRev

====
