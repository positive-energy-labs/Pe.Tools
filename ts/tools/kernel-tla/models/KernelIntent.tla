---- MODULE KernelIntent ----
\* M4: KernelIntent — Authoritative Work, OCC, Dual-Sub Feed, Undo/Redo & Timeline.
\* Extends KernelBasis & KernelObligation (TLC v2.19, std modules only).
\* 9-variable Platonic core: 6 host vars + wire + zero-oracle client + writer.
\* HostRev, HostDoc, CanonicalPost, HostEpoch, JournalOwner are pure derived operators.
\* Drift mutants: "non_atomic_carryover" (D8), "stale_snapshot_regresses" (D10),
\*                "stranded_refusal" (D11), "undo_skips_recheck" (I4-3).

EXTENDS Naturals, Integers, Sequences, FiniteSets, TLC, KernelBasis, KernelObligation

CONSTANTS
    WorkKeys, Fingerprints, Authors, Paths, Values, ReceiptIds,
    TerminalReceiptStatuses, WriteKinds, AllowWithdraw, MaxRev, OverlapPairs, Drift

NONE == "NONE"
DefaultVal == "V0"
EmptyDoc == [p \in Paths |-> DefaultVal]
NoDoc == [p \in Paths |-> NONE]
AbsentJournal == [present |-> FALSE, log |-> <<>>]
EmptyJournal  == [present |-> TRUE,  log |-> <<>>]
NoSnap == [present |-> FALSE, key |-> "open", fp |-> NONE, rev |-> -1, doc |-> NoDoc]
NoReceipt == [status |-> "none", key |-> NONE, consumedRev |-> -1, path |-> NONE]
NoStep == [status |-> "none", author |-> NONE, dir |-> "none",
           key |-> NONE, targetRev |-> -1, path |-> NONE, pre |-> NONE, post |-> NONE]
NoIntent == [state |-> "none", path |-> NONE, val |-> NONE, baseRev |-> -1]
NoReply  == [status |-> "none", rev |-> -1, base |-> -1, stale |-> FALSE]

PathOverlaps(a, b) == <<a, b>> \in OverlapPairs
DefaultOverlapPairs == { <<p, p>> : p \in Paths }
ParentChildOverlapPairs ==
    { <<p, p>> : p \in Paths }
    \cup (IF "P1" \in Paths /\ "P2" \in Paths THEN { <<"P1", "P2">>, <<"P2", "P1">> } ELSE {})

VARIABLES hostFp, retiredFps, journal, saveAs, receipts, pendingStep, wire, client, writer

hostVars == <<hostFp, retiredFps, journal, saveAs, receipts, pendingStep>>
vars     == <<hostFp, retiredFps, journal, saveAs, receipts, pendingStep, wire, client, writer>>

\* --- Derived Operators (zero duplicated host state) ---
KeyPresent(k) == journal[k].present
HostRev(k)    == IF journal[k].present THEN Len(journal[k].log) ELSE -1
HostEpoch     == Cardinality(retiredFps) + 1
HostBasis(k)  == MkBasis(1, HostEpoch, IF journal[k].present THEN Len(journal[k].log) ELSE 0)

DocAt(h, r) ==
    [p \in Paths |->
        LET idxs == { i \in 1..r : h[i].path = p }
        IN  IF idxs = {} THEN DefaultVal
            ELSE h[CHOOSE m \in idxs : \A n \in idxs : m >= n].post]

HostDoc(k) == IF journal[k].present THEN DocAt(journal[k].log, Len(journal[k].log)) ELSE EmptyDoc
CanonicalPost(k, r) ==
    IF journal[k].present /\ r \in 0..Len(journal[k].log) THEN DocAt(journal[k].log, r) ELSE NoDoc
JournalOwner(k) ==
    IF journal[k].present \/ (client.phase = "ready" /\ client.key = k) THEN "canonical" ELSE "none"

\* --- Types & Timeline Helpers ---
DocType == [Paths -> Values]
EntryType == [rev : 1..MaxRev, base : 0..(MaxRev - 1), author : Authors, path : Paths,
              pre : Values, post : Values, kind : {"apply", "restore", "publish"}, restoreOf : -1..MaxRev]
ReceiptType == [status : {"none", "running", "succeeded_write", "succeeded_preview",
                          "failed", "cancelled", "unknown"},
                key : WorkKeys \cup {NONE}, consumedRev : -1..MaxRev, path : Paths \cup {NONE}]
StepType == [status : {"none", "prepared"}, author : Authors \cup {NONE},
             dir : {"none", "undo", "redo"}, key : WorkKeys \cup {NONE},
             targetRev : -1..MaxRev, path : Paths \cup {NONE}, pre : Values \cup {NONE}, post : Values \cup {NONE}]
SnapType == [present : BOOLEAN, key : WorkKeys, fp : Fingerprints \cup {NONE},
             rev : -1..MaxRev, doc : [Paths -> Values \cup {NONE}]]
AckType == [key : WorkKeys, fp : Fingerprints, rev : 1..MaxRev, base : 0..(MaxRev - 1),
            doc : DocType, author : Authors, kind : {"apply", "restore", "publish"}]
WireType == [snapWork : SnapType, snapAcks : SnapType, acks : SUBSET AckType,
             fail : Fingerprints \cup {NONE},
             reply : [status : {"none", "committed", "refused"}, rev : -1..MaxRev, base : -1..MaxRev, stale : BOOLEAN]]
ClientType == [live : BOOLEAN, key : WorkKeys, fp : Fingerprints,
               phase : {"pending", "absent", "ready", "gap", "failed"},
               rev : -1..MaxRev, highRev : -1..MaxRev, doc : DocType,
               latched : SUBSET Fingerprints, departed : SUBSET (WorkKeys \X (1..MaxRev))]
WriterType == [intent : [state : {"none", "pending", "refused"}, path : Paths \cup {NONE},
                         val : Values \cup {NONE}, baseRev : -1..MaxRev],
               conflict : BOOLEAN, obs : {"idle", "pending", "settled"}]

RestoreCount(h, i) == Cardinality({ j \in (i + 1)..Len(h) : h[j].kind = "restore" /\ h[j].restoreOf = i })
SupersededAfter(h, i, limit) ==
    \E j \in (i + 1)..limit : h[j].kind \in {"apply", "publish"} /\ PathOverlaps(h[j].path, h[i].path)
HasActiveBarrier(k, rev, p) ==
    \E rid \in ReceiptIds :
        /\ receipts[rid].key = k /\ receipts[rid].status \in {"running", "succeeded_write", "unknown"}
        /\ receipts[rid].consumedRev >= rev /\ PathOverlaps(receipts[rid].path, p)

EligibleStep(k, a, dir, i) ==
    /\ KeyPresent(k)
    /\ LET h == journal[k].log
       IN  /\ i \in 1..Len(h) /\ h[i].kind = "apply" /\ h[i].author = a
           /\ (IF dir = "undo" THEN (RestoreCount(h, i) % 2) = 0 ELSE (RestoreCount(h, i) % 2) = 1)
           /\ ~SupersededAfter(h, i, Len(h)) /\ ~HasActiveBarrier(k, i, h[i].path)
           /\ HostDoc(k)[h[i].path] = IF dir = "undo" THEN h[i].post ELSE h[i].pre

Init ==
    /\ hostFp = "FP1" /\ retiredFps = {}
    /\ journal = [k \in WorkKeys |-> IF k = "open" THEN EmptyJournal ELSE AbsentJournal]
    /\ saveAs = "idle" /\ receipts = [rid \in ReceiptIds |-> NoReceipt] /\ pendingStep = NoStep
    /\ wire = [snapWork |-> NoSnap, snapAcks |-> NoSnap, acks |-> {}, fail |-> NONE, reply |-> NoReply]
    /\ client = [live |-> TRUE, key |-> "open", fp |-> "FP1", phase |-> "pending",
                 rev |-> -1, highRev |-> -1, doc |-> EmptyDoc, latched |-> {}, departed |-> {}]
    /\ writer = [intent |-> NoIntent, conflict |-> FALSE, obs |-> "idle"]

\* --- Host Admission, Materialization & Snapshots ---
HostReplaceFingerprint(nextFp) ==
    /\ nextFp \in Fingerprints /\ nextFp # hostFp /\ nextFp \notin retiredFps
    /\ hostFp # NONE /\ pendingStep.status = "none"
    /\ retiredFps' = retiredFps \cup {hostFp} /\ hostFp' = nextFp
    /\ wire' = [wire EXCEPT !.snapWork = NoSnap, !.snapAcks = NoSnap]
    /\ UNCHANGED <<journal, saveAs, receipts, pendingStep, client, writer>>

HostWithdrawAdmission ==
    /\ AllowWithdraw /\ hostFp # NONE /\ retiredFps = {}
    /\ retiredFps' = retiredFps \cup {hostFp} /\ hostFp' = NONE
    /\ wire' = [wire EXCEPT !.snapWork = NoSnap, !.snapAcks = NoSnap]
    /\ UNCHANGED <<journal, saveAs, receipts, pendingStep, client, writer>>

HostNotifyAdmissionFailure ==
    /\ client.live /\ wire.fail = NONE /\ (hostFp = NONE \/ hostFp # client.fp)
    /\ wire' = [wire EXCEPT !.fail = client.fp]
    /\ UNCHANGED <<hostVars, client, writer>>

HostMaterialize(k) ==
    /\ k \in WorkKeys /\ ~KeyPresent(k) /\ hostFp # NONE /\ ~(saveAs = "carried" /\ k = "open")
    /\ journal' = [journal EXCEPT ![k] = EmptyJournal]
    /\ UNCHANGED <<hostFp, retiredFps, saveAs, receipts, pendingStep, wire, client, writer>>

MkSnap(k) == [present |-> TRUE, key |-> k, fp |-> hostFp,
              rev |-> HostRev(k), doc |-> IF KeyPresent(k) THEN HostDoc(k) ELSE NoDoc]

HostEmitWorkSnapshot(k) ==
    /\ k \in WorkKeys /\ k = client.key /\ client.live /\ client.phase \in {"pending", "gap"}
    /\ ~wire.snapWork.present /\ hostFp # NONE
    /\ wire' = [wire EXCEPT !.snapWork = MkSnap(k)]
    /\ UNCHANGED <<hostVars, client, writer>>

HostEmitAcksSnapshot(k) ==
    /\ k \in WorkKeys /\ k = client.key /\ client.live /\ client.phase \in {"pending", "gap"}
    /\ ~wire.snapAcks.present /\ hostFp # NONE
    /\ wire' = [wire EXCEPT !.snapAcks = MkSnap(k)]
    /\ UNCHANGED <<hostVars, client, writer>>

HostResendAck(k, r) ==
    /\ k \in WorkKeys /\ hostFp # NONE /\ KeyPresent(k) /\ r \in 1..HostRev(k)
    /\ LET e == journal[k].log[r]
           ack == [key |-> k, fp |-> hostFp, rev |-> r, base |-> e.base,
                   doc |-> CanonicalPost(k, r), author |-> e.author, kind |-> e.kind]
       IN  ack \notin wire.acks /\ wire' = [wire EXCEPT !.acks = @ \cup {ack}]
    /\ UNCHANGED <<hostVars, client, writer>>

HostRefuseDirectWrite(k, expectedRev) ==
    k \in WorkKeys /\ expectedRev # HostRev(k) /\ UNCHANGED vars

\* --- Zero-Oracle Browser Client (reads ONLY client-local state + incoming message) ---
ApplySnapshot(snap) ==
    /\ snap.present /\ client.live /\ snap.key = client.key
    /\ client.phase \in {"pending", "gap"} /\ client.fp \notin client.latched
    /\ IF snap.fp # client.fp
       THEN /\ client' = [client EXCEPT !.phase = "failed", !.latched = @ \cup {client.fp}]
            /\ UNCHANGED writer
       ELSE IF snap.rev = -1
       THEN IF client.rev = -1
            THEN client' = [client EXCEPT !.phase = "absent"] /\ UNCHANGED writer
            ELSE IF Drift = "stale_snapshot_regresses"
            THEN client' = [client EXCEPT !.phase = "absent", !.rev = -1, !.doc = EmptyDoc] /\ UNCHANGED writer
            ELSE UNCHANGED <<client, writer>>
       ELSE IF snap.rev >= client.rev
       THEN /\ client' = [client EXCEPT !.phase = "ready", !.rev = snap.rev, !.doc = snap.doc,
                                        !.highRev = IF snap.rev > @ THEN snap.rev ELSE @]
            /\ writer' = [writer EXCEPT !.conflict = IF @ /\ snap.rev > writer.intent.baseRev THEN FALSE ELSE @]
       ELSE IF Drift = "stale_snapshot_regresses"
       THEN client' = [client EXCEPT !.phase = "ready", !.rev = snap.rev, !.doc = snap.doc] /\ UNCHANGED writer
       ELSE UNCHANGED <<client, writer>>

ClientReceiveWorkSnapshot ==
    /\ ApplySnapshot(wire.snapWork) /\ wire' = [wire EXCEPT !.snapWork = NoSnap]
    /\ UNCHANGED hostVars

ClientReceiveAcksSnapshot ==
    /\ ApplySnapshot(wire.snapAcks) /\ wire' = [wire EXCEPT !.snapAcks = NoSnap]
    /\ UNCHANGED hostVars

ClientDiscardWrongKeySnapshot ==
    /\ ((wire.snapWork.present /\ wire.snapWork.key # client.key /\ wire' = [wire EXCEPT !.snapWork = NoSnap])
        \/ (wire.snapAcks.present /\ wire.snapAcks.key # client.key /\ wire' = [wire EXCEPT !.snapAcks = NoSnap]))
    /\ UNCHANGED <<hostVars, client, writer>>

ClientReceiveStale ==
    /\ client.live /\ client.phase = "ready"
    /\ client' = [client EXCEPT !.phase = "pending"]
    /\ UNCHANGED <<hostVars, wire, writer>>

ClientObserveAdmissionFailure ==
    /\ client.live /\ client.phase \in {"pending", "absent", "ready", "gap"} /\ wire.fail = client.fp
    /\ client' = [client EXCEPT !.phase = "failed", !.latched = @ \cup {client.fp}]
    /\ wire' = [wire EXCEPT !.fail = NONE, !.snapWork = NoSnap, !.snapAcks = NoSnap]
    /\ UNCHANGED <<hostVars, writer>>

ClientReceiveAck(ack) ==
    /\ ack \in wire.acks /\ client.live /\ client.phase = "ready" /\ client.fp \notin client.latched
    /\ ack.key = client.key /\ ack.fp = client.fp /\ ack.base = client.rev /\ ack.rev = client.rev + 1
    /\ client' = [client EXCEPT !.rev = ack.rev, !.doc = ack.doc,
                                !.highRev = IF ack.rev > @ THEN ack.rev ELSE @]
    /\ wire' = [wire EXCEPT !.acks = @ \ {ack}]
    /\ writer' = [writer EXCEPT !.conflict = IF @ /\ ack.rev > writer.intent.baseRev THEN FALSE ELSE @]
    /\ UNCHANGED hostVars

ClientReceiveDuplicateAck(ack) ==
    /\ ack \in wire.acks /\ client.live /\ client.phase = "ready"
    /\ ack.key = client.key /\ ack.fp = client.fp /\ ack.rev <= client.rev
    /\ wire' = [wire EXCEPT !.acks = @ \ {ack}]
    /\ UNCHANGED <<hostVars, client, writer>>

ClientDiscardStaleAck(ack) ==
    /\ ack \in wire.acks /\ client.live /\ (ack.fp # client.fp \/ ack.key # client.key)
    /\ wire' = [wire EXCEPT !.acks = @ \ {ack}]
    /\ UNCHANGED <<hostVars, client, writer>>

WireDropAck(ack) ==
    /\ ack \in wire.acks
    /\ wire' = [wire EXCEPT !.acks = @ \ {ack}]
    /\ UNCHANGED <<hostVars, client, writer>>

ClientDetectGap(ack) ==
    /\ ack \in wire.acks /\ client.live /\ client.phase = "ready"
    /\ ack.key = client.key /\ ack.fp = client.fp
    /\ ack.rev > client.rev /\ (ack.base # client.rev \/ ack.rev # client.rev + 1)
    /\ client' = [client EXCEPT !.phase = "gap"]
    /\ UNCHANGED <<hostVars, wire, writer>>

ClientRecoverFromGap ==
    /\ client.live /\ client.phase = "gap"
    /\ client' = [client EXCEPT !.phase = "pending"]
    /\ UNCHANGED <<hostVars, wire, writer>>

\* --- Scope Lifecycle, Save-As Re-Homing & Reload ---
DepartScope ==
    /\ client.live /\ writer.obs # "pending" /\ client.phase # "failed" /\ client.departed = {}
    /\ client' = [client EXCEPT !.live = FALSE]
    /\ UNCHANGED <<hostVars, wire, writer>>

AcceptDepartedAck(ack) ==
    /\ ack \in wire.acks /\ ~client.live /\ ack.fp = client.fp
    /\ client' = [client EXCEPT !.departed = @ \cup {<<ack.key, ack.rev>>}]
    /\ wire' = [wire EXCEPT !.acks = @ \ {ack}]
    /\ UNCHANGED <<hostVars, writer>>

ResetClientMount(k, fp, latchedSet) ==
    [client EXCEPT !.live = TRUE, !.key = k, !.fp = fp, !.phase = "pending",
                   !.rev = -1, !.highRev = -1, !.doc = EmptyDoc, !.latched = latchedSet]

ReenterScope(k) ==
    /\ k \in WorkKeys /\ ~client.live /\ client.fp \notin client.latched
    /\ client' = ResetClientMount(k, client.fp, client.latched)
    /\ wire' = [wire EXCEPT !.snapWork = NoSnap, !.snapAcks = NoSnap]
    /\ writer' = [writer EXCEPT !.conflict = FALSE]
    /\ UNCHANGED hostVars

ClientRehomeToAddr ==
    /\ client.live /\ "addr" \in WorkKeys /\ saveAs = "carried" /\ client.key = "open"
    /\ writer.obs # "pending" /\ client.phase # "failed"
    /\ client' = ResetClientMount("addr", client.fp, client.latched)
    /\ wire' = [wire EXCEPT !.snapWork = NoSnap, !.snapAcks = NoSnap]
    /\ writer' = [writer EXCEPT !.conflict = FALSE]
    /\ UNCHANGED hostVars

ClientReload ==
    /\ client.phase = "failed" /\ hostFp # NONE /\ hostFp # client.fp /\ writer.obs # "pending"
    /\ client' = ResetClientMount(client.key, hostFp, {})
    /\ wire' = [wire EXCEPT !.snapWork = NoSnap, !.snapAcks = NoSnap, !.fail = NONE]
    /\ writer' = [writer EXCEPT !.conflict = FALSE]
    /\ UNCHANGED hostVars

\* --- Split Human Write Commit / Reply Delivery & Host Direct Writes ---
SubmitEdit(p, v) ==
    /\ p \in Paths /\ v \in Values /\ client.live /\ client.phase = "ready" /\ ~writer.conflict
    /\ writer.intent.state \in {"none", "refused"} /\ writer.obs \in {"idle", "settled"}
    /\ wire.reply.status = "none" /\ v # client.doc[p]
    /\ writer' = [writer EXCEPT !.intent = [state |-> "pending", path |-> p, val |-> v, baseRev |-> client.rev],
                                !.obs = "pending"]
    /\ UNCHANGED <<hostVars, wire, client>>

AppendWrite(k, a, p, v, kd, restoreOf) ==
    LET baseRev == HostRev(k)
        nextRev == baseRev + 1
        nextDoc == [HostDoc(k) EXCEPT ![p] = v]
        entry   == [rev |-> nextRev, base |-> baseRev, author |-> a, path |-> p,
                    pre |-> HostDoc(k)[p], post |-> v, kind |-> kd, restoreOf |-> restoreOf]
        ack     == [key |-> k, fp |-> hostFp, rev |-> nextRev, base |-> baseRev,
                    doc |-> nextDoc, author |-> a, kind |-> kd]
    IN  /\ journal' = [journal EXCEPT ![k].log = Append(@, entry)]
        /\ wire' = [wire EXCEPT !.acks = @ \cup {ack}]

HostCommitHumanWrite ==
    /\ writer.intent.state = "pending" /\ writer.obs = "pending" /\ wire.reply.status = "none"
    /\ hostFp # NONE /\ hostFp = client.fp
    /\ KeyPresent(client.key) /\ HostRev(client.key) = writer.intent.baseRev /\ HostRev(client.key) < MaxRev
    /\ LET k == client.key b == HostRev(k) next == b + 1
           nextDoc == [HostDoc(k) EXCEPT ![writer.intent.path] = writer.intent.val]
           e == [rev |-> next, base |-> b, author |-> "human", path |-> writer.intent.path,
                 pre |-> HostDoc(k)[writer.intent.path], post |-> writer.intent.val, kind |-> "apply", restoreOf |-> -1]
           ack == [key |-> k, fp |-> hostFp, rev |-> next, base |-> b, doc |-> nextDoc, author |-> "human", kind |-> "apply"]
       IN  /\ journal' = [journal EXCEPT ![k].log = Append(@, e)]
           /\ wire' = [wire EXCEPT !.acks = @ \cup {ack},
                                   !.reply = [status |-> "committed", rev |-> next, base |-> b, stale |-> FALSE]]
    /\ UNCHANGED <<hostFp, retiredFps, saveAs, receipts, pendingStep, client, writer>>

HostRefusePendingWrite ==
    /\ writer.intent.state = "pending" /\ writer.obs = "pending" /\ wire.reply.status = "none"
    /\ (hostFp = NONE \/ hostFp # client.fp \/ ~KeyPresent(client.key) \/ HostRev(client.key) # writer.intent.baseRev)
    /\ wire' = [wire EXCEPT !.reply = [status |-> "refused", rev |-> HostRev(client.key), base |-> writer.intent.baseRev,
                                       stale |-> (KeyPresent(client.key) /\ HostRev(client.key) # writer.intent.baseRev)]]
    /\ UNCHANGED <<hostVars, client, writer>>

ClientReceiveWriteReply ==
    /\ writer.intent.state = "pending" /\ writer.obs = "pending" /\ wire.reply.status \in {"committed", "refused"}
    /\ writer' = IF wire.reply.status = "committed"
                 THEN [writer EXCEPT !.intent = NoIntent, !.obs = "settled"]
                 ELSE [writer EXCEPT !.intent.state = "refused", !.obs = "settled",
                                     !.conflict = IF wire.reply.stale /\ client.rev <= writer.intent.baseRev THEN TRUE ELSE @]
    /\ wire' = [wire EXCEPT !.reply = NoReply]
    /\ UNCHANGED <<hostVars, client>>

ExecutorRejectWrite ==
    /\ writer.intent.state = "pending" /\ writer.obs = "pending"
    /\ writer' = [writer EXCEPT !.intent.state = "refused",
                                !.obs = IF Drift = "stranded_refusal" THEN "pending" ELSE "settled"]
    /\ wire' = [wire EXCEPT !.reply = NoReply]
    /\ UNCHANGED <<hostVars, client>>

HostWrite(k, a, p, v, kd) ==
    /\ k \in WorkKeys /\ a \in Authors /\ p \in Paths /\ v \in Values /\ kd \in WriteKinds
    /\ hostFp # NONE /\ KeyPresent(k) /\ HostRev(k) < MaxRev /\ v # HostDoc(k)[p]
    /\ AppendWrite(k, a, p, v, kd, -1)
    /\ UNCHANGED <<hostFp, retiredFps, saveAs, receipts, pendingStep, client, writer>>

\* --- Save-As Carry-Over (D8), Receipts & Two-Phase Timeline ---
SaveAsCarryOver ==
    /\ "open" \in WorkKeys /\ "addr" \in WorkKeys
    /\ hostFp # NONE /\ saveAs = "idle" /\ pendingStep.status = "none" /\ KeyPresent("open")
    /\ IF ~KeyPresent("addr")
       THEN /\ saveAs' = "carried"
            /\ journal' = IF Drift = "non_atomic_carryover"
                          THEN [journal EXCEPT !["addr"] = journal["open"]]
                          ELSE [journal EXCEPT !["addr"] = journal["open"], !["open"] = AbsentJournal]
       ELSE saveAs' = "preserved" /\ UNCHANGED journal
    /\ UNCHANGED <<hostFp, retiredFps, receipts, pendingStep, wire, client, writer>>

RecordReceipt(rid, k, p) ==
    /\ rid \in ReceiptIds /\ k \in WorkKeys /\ p \in Paths
    /\ receipts[rid].status = "none" /\ KeyPresent(k) /\ HostRev(k) >= 1 /\ HostRev(k) < MaxRev
    /\ receipts' = [receipts EXCEPT ![rid] = [status |-> "running", key |-> k, consumedRev |-> HostRev(k), path |-> p]]
    /\ UNCHANGED <<hostFp, retiredFps, journal, saveAs, pendingStep, wire, client, writer>>

SettleReceipt(rid, st) ==
    /\ rid \in ReceiptIds /\ st \in TerminalReceiptStatuses /\ receipts[rid].status = "running"
    /\ receipts' = [receipts EXCEPT ![rid].status = st]
    /\ UNCHANGED <<hostFp, retiredFps, journal, saveAs, pendingStep, wire, client, writer>>

PrepareTimelineStep(k, a, dir, idx) ==
    /\ k \in WorkKeys /\ a \in Authors /\ dir \in {"undo", "redo"}
    /\ pendingStep.status = "none" /\ hostFp # NONE /\ KeyPresent(k) /\ HostRev(k) >= 1 /\ HostRev(k) < MaxRev
    /\ EligibleStep(k, a, dir, idx)
    /\ LET e == journal[k].log[idx]
       IN  pendingStep' = [status |-> "prepared", author |-> a, dir |-> dir, key |-> k,
                           targetRev |-> idx, path |-> e.path, pre |-> e.pre, post |-> e.post]
    /\ UNCHANGED <<hostFp, retiredFps, journal, saveAs, receipts, wire, client, writer>>

CommitTimelineStep ==
    /\ pendingStep.status = "prepared" /\ hostFp # NONE
    /\ LET k == pendingStep.key a == pendingStep.author dir == pendingStep.dir
           idx == pendingStep.targetRev toV == IF dir = "undo" THEN pendingStep.pre ELSE pendingStep.post
       IN  /\ KeyPresent(k) /\ HostRev(k) >= 1 /\ HostRev(k) < MaxRev
           /\ (Drift # "undo_skips_recheck") => EligibleStep(k, a, dir, idx)
           /\ AppendWrite(k, a, pendingStep.path, toV, "restore", idx)
           /\ pendingStep' = NoStep
    /\ UNCHANGED <<hostFp, retiredFps, saveAs, receipts, client, writer>>

RefuseTimelineStep ==
    /\ pendingStep.status = "prepared"
    /\ LET k == pendingStep.key
       IN  (hostFp = NONE \/ ~KeyPresent(k) \/ HostRev(k) = MaxRev
            \/ ~EligibleStep(k, pendingStep.author, pendingStep.dir, pendingStep.targetRev))
    /\ pendingStep' = NoStep
    /\ UNCHANGED <<hostFp, retiredFps, journal, saveAs, receipts, wire, client, writer>>

Done ==
    /\ writer.obs # "pending" /\ wire.reply.status = "none" /\ pendingStep.status = "none"
    /\ client.phase # "gap" /\ \A rid \in ReceiptIds : receipts[rid].status # "running"
    /\ (client.phase \in {"failed", "absent"} \/ hostFp = NONE \/ ~client.live
        \/ (KeyPresent(client.key) /\ HostRev(client.key) = MaxRev))
    /\ UNCHANGED vars

Next ==
    \/ \E fp \in Fingerprints : HostReplaceFingerprint(fp)
    \/ HostWithdrawAdmission \/ HostNotifyAdmissionFailure
    \/ \E k \in WorkKeys : HostMaterialize(k) \/ HostEmitWorkSnapshot(k) \/ HostEmitAcksSnapshot(k)
    \/ ClientReceiveWorkSnapshot \/ ClientReceiveAcksSnapshot \/ ClientDiscardWrongKeySnapshot
    \/ ClientReceiveStale \/ ClientObserveAdmissionFailure
    \/ \E ack \in wire.acks : ClientReceiveAck(ack) \/ ClientReceiveDuplicateAck(ack)
                              \/ ClientDiscardStaleAck(ack) \/ ClientDetectGap(ack)
                              \/ AcceptDepartedAck(ack) \/ WireDropAck(ack)
    \/ ClientRecoverFromGap \/ DepartScope \/ ClientRehomeToAddr \/ ClientReload
    \/ \E k \in WorkKeys : ReenterScope(k)
    \/ \E p \in Paths, v \in Values : SubmitEdit(p, v)
    \/ HostCommitHumanWrite \/ HostRefusePendingWrite \/ ClientReceiveWriteReply \/ ExecutorRejectWrite
    \/ \E k \in WorkKeys, p \in Paths, v \in Values, kd \in WriteKinds : HostWrite(k, "pea", p, v, kd)
    \/ SaveAsCarryOver
    \/ \E rid \in ReceiptIds, k \in WorkKeys, p \in Paths : RecordReceipt(rid, k, p)
    \/ \E rid \in ReceiptIds, st \in TerminalReceiptStatuses : SettleReceipt(rid, st)
    \/ \E k \in WorkKeys, a \in Authors, dir \in {"undo", "redo"}, i \in 1..MaxRev : PrepareTimelineStep(k, a, dir, i)
    \/ CommitTimelineStep \/ RefuseTimelineStep \/ Done

Spec == Init /\ [][Next]_vars

\* --- Orthogonal BFS Bound (CONSTRAINT in KernelIntent.cfg ONLY; stripped in trace mode) ---
TotalRevs == (IF KeyPresent("open") THEN HostRev("open") ELSE 0) + (IF KeyPresent("addr") THEN HostRev("addr") ELSE 0)
AnyReceipt == \E rid \in ReceiptIds : receipts[rid].status # "none"

StateBound ==
    /\ TotalRevs <= MaxRev
    /\ (KeyPresent("open") /\ KeyPresent("addr") /\ Drift = "none") => (HostRev("addr") = 0 /\ HostRev("open") <= 1)
    /\ Cardinality(wire.acks) <= 1
    /\ (wire.snapWork.present /\ wire.snapAcks.present) =>
           (wire.snapWork.rev < wire.snapAcks.rev /\ wire.acks = {} /\ writer.intent.state = "none")
    /\ Cardinality(client.departed) <= 1
    /\ ("R1" \in ReceiptIds /\ "R2" \in ReceiptIds /\ receipts["R2"].status # "none") =>
           (receipts["R1"].status # "none" /\ receipts["R1"].consumedRev <= receipts["R2"].consumedRev)
    /\ \A k \in WorkKeys : KeyPresent(k) =>
           Cardinality({ i \in 1..Len(journal[k].log) : journal[k].log[i].kind = "publish" }) <= 1
    /\ (writer.intent.state # "none" \/ writer.conflict) =>
           (TotalRevs <= 2 /\ ~wire.snapWork.present /\ ~wire.snapAcks.present
            /\ client.phase = "ready" /\ client.live /\ retiredFps = {} /\ saveAs = "idle" /\ ~AnyReceipt)
    /\ (TotalRevs > 2) =>
           (~wire.snapWork.present /\ ~wire.snapAcks.present /\ writer.intent.state = "none"
            /\ ~writer.conflict /\ client.phase \in {"pending", "ready"}
            /\ (client.phase = "ready" => client.rev = HostRev(client.key))
            /\ client.live /\ retiredFps = {} /\ saveAs = "idle")
    /\ AnyReceipt =>
           (~wire.snapWork.present /\ ~wire.snapAcks.present /\ wire.acks = {}
            /\ writer.intent.state = "none" /\ writer.obs # "pending"
            /\ client.phase = "pending" /\ client.rev = -1
            /\ client.live /\ retiredFps = {} /\ saveAs = "idle")
    /\ (pendingStep.status = "prepared") =>
           (~wire.snapWork.present /\ ~wire.snapAcks.present /\ wire.acks = {}
            /\ client.live /\ writer.obs # "pending")
    /\ (retiredFps # {}) =>
           (TotalRevs <= 1 /\ saveAs = "idle" /\ ~AnyReceipt /\ pendingStep.status = "none" /\ writer.intent.state = "none")
    /\ (saveAs # "idle") =>
           (TotalRevs <= 1 /\ retiredFps = {} /\ ~AnyReceipt /\ pendingStep.status = "none" /\ writer.intent.state = "none")
    /\ (~client.live \/ client.departed # {}) =>
           (TotalRevs <= 1 /\ saveAs = "idle" /\ retiredFps = {} /\ ~AnyReceipt /\ writer.intent.state = "none")

\* --- Platonic Invariants ---
TypeOK ==
    /\ hostFp \in Fingerprints \cup {NONE} /\ retiredFps \subseteq Fingerprints
    /\ \A k \in WorkKeys :
           /\ journal[k].present \in BOOLEAN /\ Len(journal[k].log) <= MaxRev
           /\ (~journal[k].present => Len(journal[k].log) = 0)
           /\ \A i \in 1..Len(journal[k].log) : journal[k].log[i] \in EntryType
    /\ saveAs \in {"idle", "carried", "preserved"}
    /\ receipts \in [ReceiptIds -> ReceiptType] /\ pendingStep \in StepType
    /\ wire \in WireType /\ client \in ClientType /\ writer \in WriterType

OneWorkOneJournal ==
    /\ \A k \in WorkKeys : JournalOwner(k) \in {"none", "canonical"}
    /\ (client.phase = "ready") => (JournalOwner(client.key) = "canonical")

ExpectedRevisionOCC ==
    \A k \in WorkKeys : KeyPresent(k) =>
        /\ \A i \in 1..Len(journal[k].log) : journal[k].log[i].base = journal[k].log[i].rev - 1
        /\ \A i, j \in 1..Len(journal[k].log) : (i # j) => (journal[k].log[i].rev # journal[k].log[j].rev)

RevisionContiguity ==
    /\ \A k \in WorkKeys : KeyPresent(k) =>
           \A i \in 1..Len(journal[k].log) : journal[k].log[i].rev = i /\ journal[k].log[i].base = i - 1
    /\ (client.phase = "ready" /\ KeyPresent(client.key)) => (client.rev >= 0 /\ client.rev <= HostRev(client.key))

ClientRevMonotonic ==
    /\ (client.phase = "ready") => BasisRatchets(MkBasis(1, 0, client.highRev), MkBasis(1, 0, client.rev))
    /\ (client.phase = "absent") => (client.highRev = -1)

CanonicalPostimageUnique ==
    /\ \A ack \in wire.acks : (CanonicalPost(ack.key, ack.rev) # NoDoc) => (ack.doc = CanonicalPost(ack.key, ack.rev))
    /\ (wire.snapWork.present /\ wire.snapWork.rev >= 0 /\ CanonicalPost(wire.snapWork.key, wire.snapWork.rev) # NoDoc) =>
           (wire.snapWork.doc = CanonicalPost(wire.snapWork.key, wire.snapWork.rev))
    /\ (wire.snapAcks.present /\ wire.snapAcks.rev >= 0 /\ CanonicalPost(wire.snapAcks.key, wire.snapAcks.rev) # NoDoc) =>
           (wire.snapAcks.doc = CanonicalPost(wire.snapAcks.key, wire.snapAcks.rev))
    /\ (client.phase = "ready" /\ client.rev >= 0 /\ CanonicalPost(client.key, client.rev) # NoDoc) =>
           (client.doc = CanonicalPost(client.key, client.rev))

UndoBarrierSound ==
    \A k \in WorkKeys : KeyPresent(k) =>
        \A j \in 1..Len(journal[k].log) :
            (journal[k].log[j].kind = "restore") =>
                LET targetIdx == journal[k].log[j].restoreOf
                    restoreRev == journal[k].log[j].rev
                    rPath == journal[k].log[j].path
                IN  /\ targetIdx \in 1..(j - 1) /\ ~SupersededAfter(journal[k].log, targetIdx, j - 1)
                    /\ ~\E rid \in ReceiptIds :
                           /\ receipts[rid].key = k /\ receipts[rid].status \in {"running", "succeeded_write", "unknown"}
                           /\ receipts[rid].consumedRev >= targetIdx /\ receipts[rid].consumedRev < restoreRev
                           /\ PathOverlaps(receipts[rid].path, rPath)

SaveAsWorkConserved ==
    ("open" \in WorkKeys /\ "addr" \in WorkKeys /\ saveAs = "carried") => (~KeyPresent("open") /\ KeyPresent("addr"))

IntentSurvivesRefusal ==
    (writer.intent.state = "refused") =>
        (writer.intent.path # NONE /\ writer.intent.val # NONE /\ IsObligationTerminal(writer.obs))

FingerprintEnvelopeClosed ==
    /\ hostFp \notin retiredFps
    /\ (client.fp \in client.latched) => (client.phase = "failed")
    /\ (client.phase = "ready") => (client.fp \notin client.latched)

=============================================================================
