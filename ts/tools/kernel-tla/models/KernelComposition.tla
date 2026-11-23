------------------------- MODULE KernelComposition -------------------------
EXTENDS Integers, Sequences, KernelBasis

CONSTANT Drift

None == [empty |-> TRUE]
NoTarget == "none"
Root == "root"
Frame == "frame"
Routes == {"routeA", "routeB"}
Roles == Routes \cup {Root, Frame}
FirstKey == <<"p1", "d1">>
Domains == {"inv", "plc", "thr", "att"}
SlotKinds == {"pane", "picture", "sheet", "overlay"}

\* The frame workload exercises two routes and two acts on one attachment.
\* The host workload races one contribution and one act against lease
\* replacement, cut delivery and readmission on the same document. The
\* Work workload also changes DocumentKey and races staging against those
\* host inputs. Staging is independent of acts.
VARIABLE s

FirstAttachment == MkBasis(1, 1, 0)
NextAttachments == {MkBasis(1, 2, 0), MkBasis(2, 1, 0)}
AtAttachment(b, a) == b.inc = a.inc /\ b.epoch = a.epoch
Reading(b, vv, result) == [basis |-> b, vector |-> vv, result |-> result]
Success(v) == [kind |-> "success", value |-> v]
Failure == [kind |-> "failure", value |-> "inventory unavailable"]

\* S3 supplies candidate cuts. Inventory recovers at a newer basis while
\* the other domains keep their bases. The hybrid represents a torn cut.
Cuts(a, doc) ==
    LET b == MkBasis(a.inc, a.epoch, 1)
        recovered == MkBasis(a.inc, a.epoch, 2)
        zero == [inv |-> a, plc |-> a, thr |-> a, att |-> a]
        pair == [inv |-> b, plc |-> b, thr |-> a, att |-> a]
        recoveredVector == [inv |-> recovered, plc |-> b, thr |-> a, att |-> a]
        initial == [inv |-> Reading(a, zero, Success(doc)),
                     plc |-> Reading(a, zero, Success("follow")),
                     thr |-> Reading(a, zero, Success("thread")),
                     att |-> Reading(a, zero, Success("visible"))]
        failed == [initial EXCEPT !.inv = Reading(b, pair, Failure),
                                   !.plc = Reading(b, pair, Success("pinned"))]
        newer == [failed EXCEPT !.inv = Reading(recovered, recoveredVector, Success(doc))]
    IN <<initial, failed, [failed EXCEPT !.plc = initial.plc], newer>>

CutBases(c) == [d \in Domains |-> c[d].basis]
Settled == {"applied", "held", "failed", "unknown", "discarded"}

\* A stale attachment retains its last closed cut for inspection.
IsClosed(c) ==
    \A d \in Domains :
        /\ c[d].vector[d] = c[d].basis
        /\ \A k \in Domains : BasisLeq(c[d].vector[k], c[k].basis)

FreshCut ==
    /\ s.admission.live
    /\ \A d \in Domains : AtAttachment(s.cut[d].basis, s.admission.attachment)

\* S5 fills this admission port. Entry identity is minted at claim. The
\* shell uses the returned pair directly as its Work address.
EntryFence(n) == <<"entry", n>>
AdmissionPort(n, a, key) ==
    [fence |-> EntryFence(n), attachment |-> a, key |-> key, live |-> TRUE,
     custody |-> "controlled"]

\* S6 fills the contribution lease. Replacement retires the whole lease
\* and its declarations. The generation also distinguishes empty leases.
LeaseFence(entry, n) == <<"lease", entry, n>>
InvocationFence(entry, n) == <<"invocation", entry, n>>
Handle(role, lease) == [role |-> role, lease |-> lease, issuer |-> "kernel"]
ForgedHandle(h) == [h EXCEPT !.issuer = "caller"]
CurrentHandle(role) == Handle(role, LeaseFence(s.admission.fence, s.lease))
EmptyRoutes == [r \in Routes |-> None]
RootHandle == Handle(Root, <<"kernel-root">>)
FrameHandle == Handle(Frame, <<"kernel-frame">>)

Slot(kind, body) == [kind |-> kind, body |-> body]
RouteSlots ==
    [routeA |-> Slot("sheet", "review"), routeB |-> Slot("overlay", "marks")]
Slots ==
    [id \in {"pea", "goal", "picture"} \cup {r \in Routes : s.routes[r] # None} |->
        CASE id = "pea" -> Slot("pane", "opaque Pea")
          [] id = "goal" -> Slot("pane", "goal")
          [] id = "picture" -> Slot("picture", "viewport")
          [] OTHER -> s.routes[id].slot]

\* Private producers. Frame receives only slot descriptors and positions.
\* Notice projection shares the command result and the retained failure.
Notices ==
    (IF s.act.status \in Settled THEN {s.act.status} ELSE {})
    \cup (IF s.cut.inv.result.kind = "failure" /\ Drift # "drop_failure_notice"
          THEN {"inventory failure"} ELSE {})
    \cup (IF FreshCut THEN {} ELSE {"stale"})

ResolveTarget ==
    IF FreshCut /\ s.cut.inv.result.kind = "success"
    THEN IF s.cut.plc.result.value = "follow" THEN s.cut.inv.result.value ELSE s.admission.key[2]
    ELSE NoTarget
Wide == s.layoutOwner # "none"
Solve == [id \in DOMAIN Slots |-> IF id = "pea" /\ Wide THEN "wide" ELSE "normal"]
ComputeChrome ==
    [connection |-> IF ResolveTarget = NoTarget THEN "unavailable" ELSE "ready",
     drawerOpen |-> s.drawer.open,
     canAct |-> s.admission.custody = "controlled" /\ ResolveTarget # NoTarget]
FrameSlots ==
    [id \in DOMAIN Slots |->
        IF Drift = "frame_interprets" /\ Wide /\ id = "pea"
        THEN Slots[id] ELSE [kind |-> Slots[id].kind]]
Projection ==
    [target |-> ResolveTarget, layout |-> Solve,
     chrome |-> IF Drift = "second_producer" /\ Wide
                THEN [ComputeChrome EXCEPT !.connection = "external"] ELSE ComputeChrome,
     slots |-> FrameSlots, inventory |-> s.cut.inv.result, notices |-> Notices]

Version ==
    <<s.admission.fence, s.admission.live, s.admission.custody, CutBases(s.cut), s.lease,
      DOMAIN Slots, IF Drift = "unversioned_layout" THEN FALSE ELSE Wide,
      IF Drift = "unversioned_drawer" THEN 0 ELSE s.drawer.rev,
      s.act.seq, IF Drift = "unversioned_status" THEN "idle" ELSE s.act.status>>

\* Identity models possession of the privately minted object, distinct
\* from a caller copying every public field. Values crossing the port
\* are snapshots. ProbeFrame captures query replies without changing the frame.
MintView == [identity |-> "kernel", version |-> Version, snapshot |-> Projection]
ForgedView(v) == [v EXCEPT !.identity = "caller"]
OwnsView(v) ==
    /\ s.view # None
    /\ v.version = s.view.version
    /\ v.snapshot = s.view.snapshot
    /\ (v.identity = "kernel" \/ Drift = "forge_view")
ReadView(v) ==
    IF ~OwnsView(v) THEN None
    ELSE IF Drift = "alias_view" THEN Projection ELSE v.snapshot

ProbeFrame ==
    /\ s.view # None
    /\ s' = [s EXCEPT !.frameRead =
          [current |-> MintView, owned |-> ReadView(s.view),
           forged |-> ReadView(ForgedView(s.view))]]

Intent(rev, seal) == [rev |-> rev, seal |-> seal]
CurrentBasis == [attachment |-> s.admission.attachment, cut |-> CutBases(s.cut),
                 entry |-> s.admission.fence, claim |-> s.admission.key,
                 lease |-> s.lease, rev |-> s.intent.rev]
Attempt(seq, status, fence, basis, evidence) ==
    [seq |-> seq, status |-> status, fence |-> fence, basis |-> basis,
     evidence |-> evidence, ack |-> FALSE, undo |-> None, dispatchVersion |-> None]
Receipt(a) ==
    [fence |-> a.fence, basis |-> a.basis, status |-> "ready", before |-> s.drawer.open]

Init ==
    \E workload \in {"frame", "host", "work"} :
        s = [workload |-> workload, admission |-> AdmissionPort(1, FirstAttachment, FirstKey),
             cut |-> Cuts(FirstAttachment, FirstKey[2])[1], cutOwner |-> Root,
             lease |-> 0, routes |-> EmptyRoutes, layoutOwner |-> "none", view |-> None,
             frameRead |-> None,
             intent |-> Intent(0, None), act |-> Attempt(0, "idle", None, None, None),
             work |-> {}, workOwner |-> None, drawer |-> [open |-> FALSE, rev |-> 0]]

TakeCut(h, c) ==
    /\ h = RootHandle \/ (Drift = "frame_ingests_cut" /\ h = FrameHandle)
    /\ \A d \in Domains : AtAttachment(c[d].basis, s.admission.attachment)
    /\ IsClosed(c) \/ Drift = "partial_cut"
    /\ (/\ \A d \in Domains : BasisLeq(s.cut[d].basis, c[d].basis)
        /\ \E d \in Domains : BasisLt(s.cut[d].basis, c[d].basis))
       \/ (Drift = "regress_cut" /\ s.cut # c)
    /\ s' = [s EXCEPT !.cutOwner = h.role, !.cut =
        IF Drift = "drop_failure" /\ c.inv.result.kind = "failure"
        THEN [c EXCEPT !.inv.result = s.cut.inv.result] ELSE c]

Retire(h) ==
    /\ h = RootHandle /\ s.admission.live
    /\ s' = [s EXCEPT !.admission.live = FALSE,
                      !.routes = IF Drift = "retire_keeps_routes" THEN @ ELSE EmptyRoutes]

ObserveCustody(h) ==
    /\ h = RootHandle /\ s.admission.live /\ s.admission.custody = "controlled"
    /\ s' = [s EXCEPT !.admission.custody = "observed"]

Admit(h, a, key, callerFence) ==
    /\ h = RootHandle /\ ~s.admission.live
    /\ s.admission.attachment = FirstAttachment
    /\ s' = [s EXCEPT
        !.admission = IF Drift = "caller_entry"
                      THEN [AdmissionPort(2, a, key) EXCEPT !.fence = callerFence]
                      ELSE AdmissionPort(2, a, key),
        !.lease = 0]

ReplaceLease(h, callerGeneration) ==
    /\ h = RootHandle /\ s.admission.live /\ s.lease = 0
    /\ s' = [s EXCEPT !.lease = IF Drift = "caller_lease" THEN callerGeneration ELSE @ + 1,
                      !.routes = EmptyRoutes]

RoutePublish(h, route) ==
    /\ s.admission.live /\ s.routes[route] = None
    /\ \/ h = CurrentHandle(route)
       \/ /\ Drift = "forge_handle" /\ h = ForgedHandle(CurrentHandle(route))
       \/ /\ Drift = "frame_publish" /\ h = FrameHandle
       \/ /\ Drift = "other_route" /\ h.role \in Routes /\ h = CurrentHandle(h.role)
       \/ /\ Drift = "retired_lease" /\ s.lease = 1
          /\ h = Handle(route, LeaseFence(s.admission.fence, 0))
       \/ /\ Drift = "retired_entry_lease" /\ s.admission.attachment # FirstAttachment
          /\ h = Handle(route, LeaseFence(EntryFence(1), 0))
    /\ s' = [s EXCEPT !.routes[route] = [owner |-> h, slot |-> RouteSlots[route]]]

Arrange(h) ==
    /\ ~Wide
    /\ h = FrameHandle \/ (Drift = "route_chrome" /\ h.role \in Routes)
    /\ s' = [s EXCEPT !.layoutOwner = h.role]

AcquireView ==
    /\ s.admission.live
    /\ IF s.view = None THEN TRUE ELSE s.view.version # Version
    /\ s' = [s EXCEPT !.view = MintView]

StageWork(h) ==
    /\ ResolveTarget = s.admission.key[2]
    /\ \/ /\ h = CurrentHandle("routeA")
          /\ \/ /\ s.routes.routeA # None /\ s.routes.routeA.owner = h
             \/ Drift = "stage_unpublished"
       \/ /\ Drift = "stage_stale_lease" /\ h # CurrentHandle("routeA")
          /\ h.role = "routeA"
    /\ s.admission.key \notin s.work
    /\ s' = [s EXCEPT !.workOwner = h, !.work = @ \cup
        {CASE Drift = "work_by_place" -> <<s.admission.key[1], FirstKey[2]>>
           [] Drift = "work_by_document" -> <<FirstKey[1], s.admission.key[2]>>
           [] OTHER -> s.admission.key}]

\* An edit does not clear the seal or settle an in-flight command.
EditIntent ==
    /\ s.admission.live /\ s.intent.rev < 2
    /\ s' = [s EXCEPT !.intent.rev = @ + 1]

UsableEvidence ==
    /\ s.admission.live
    /\ s.cut.inv.result.kind = "success"
    /\ \/ FreshCut
       \/ /\ Drift = "dead_inc_evidence"
          /\ s.cut.inv.basis.inc < s.admission.attachment.inc
       \/ /\ Drift = "dead_epoch_evidence"
          /\ s.cut.inv.basis.inc = s.admission.attachment.inc
          /\ s.cut.inv.basis.epoch < s.admission.attachment.epoch

SealIntent ==
    /\ s.intent.rev > 0 /\ s.intent.seal # CurrentBasis /\ UsableEvidence
    /\ s.act.status = "idle"
    /\ s' = [s EXCEPT !.intent.seal = CurrentBasis]

CancelIntent ==
    /\ s.intent.seal # None /\ s.act.status = "idle"
    /\ s' = [s EXCEPT !.intent.seal = None]

FrameViewAllowed(owned, version, current) == owned /\ version = current

Dispatch(v, callerFence) ==
    /\ FrameViewAllowed(OwnsView(v), v.version, Version)
       \/ (OwnsView(v) /\ Drift = "stale_dispatch")
    /\ s.act.status = "idle" /\ s.act.seq < (IF s.workload = "frame" THEN 2 ELSE 1)
    /\ s.admission.custody = "controlled" \/ Drift = "dispatch_uncontrolled"
    /\ UsableEvidence /\ s.intent.seal = CurrentBasis
    /\ LET n == s.act.seq + 1
           fence == IF Drift = "caller_invocation" THEN callerFence
                    ELSE InvocationFence(s.admission.fence, n)
           attempt == Attempt(n, "dispatched", fence, CurrentBasis, s.cut.inv.basis)
       IN s' = [s EXCEPT !.act = [attempt EXCEPT !.dispatchVersion = Version]]

ApplyComparison(b) ==
    CASE Drift = "basis_drops_lease" -> [b EXCEPT !.lease = 0]
      [] Drift = "basis_drops_cut" -> [b EXCEPT !.cut = None]
      [] OTHER -> b

ApplyBasis ==
    /\ FreshCut /\ s.cut.inv.result.kind = "success"
    /\ ApplyComparison(s.act.basis) = ApplyComparison(CurrentBasis)
    /\ ApplyComparison(s.intent.seal) = ApplyComparison(CurrentBasis)

ApplyGuard == ApplyBasis /\ s.admission.custody = "controlled"

Apply ==
    /\ s.act.status = "dispatched"
    /\ \/ ApplyGuard
       \/ Drift = "apply_skips_recheck"
       \/ /\ Drift = "apply_observed" /\ ApplyBasis
    /\ s' = [s EXCEPT !.act.status = "applied", !.act.undo = Receipt(s.act),
                      !.act.dispatchVersion = None,
                      !.drawer.open = ~@, !.drawer.rev = @ + 1]

Settle(status) ==
    /\ \/ s.act.status = "dispatched"
       \/ /\ s.act.status = "held" /\ status = "discarded"
       \/ /\ Drift = "overwrite_applied" /\ s.act.status = "applied" /\ status = "failed"
    /\ s' = [s EXCEPT !.act.status = status, !.act.ack = FALSE, !.act.dispatchVersion = None]

AckHeld ==
    /\ s.act.status = "held" /\ ~s.act.ack
    /\ s' = [s EXCEPT !.act.ack = TRUE]

UndoBound(r) ==
    /\ s.admission.live /\ s.admission.custody = "controlled" /\ r.basis = CurrentBasis
    /\ r.fence = s.act.fence /\ r.basis = s.act.basis

SettleUndo(r) ==
    /\ s.act.status = "applied"
    /\ r = s.act.undo \/ Drift = "undo_foreign"
    /\ s.act.undo.status = "ready" \/ (Drift = "undo_twice" /\ r.status = "fired")
    /\ LET fire == UndoBound(r) \/ Drift = "undo_unbound"
                   \/ (Drift = "undo_foreign" /\ r.basis = CurrentBasis)
       IN s' = [s EXCEPT !.act.undo = [r EXCEPT !.status = IF fire THEN "fired" ELSE "refused"],
                         !.drawer.open = IF fire THEN r.before ELSE @,
                         !.drawer.rev = IF fire THEN @ + 1 ELSE @]

Drain ==
    /\ s.act.status \in Settled
    /\ s.act.status # "held" \/ s.act.ack \/ Drift = "drain_unacked"
    /\ IF s.act.status = "applied" THEN s.act.undo.status # "ready" ELSE TRUE
    /\ s' = [s EXCEPT !.act = Attempt(s.act.seq, "idle", None, None, None),
                      !.intent.seal = None]

WorkHandles ==
    {RootHandle, FrameHandle, CurrentHandle("routeA"),
     Handle("routeA", LeaseFence(s.admission.fence, 0)),
     Handle("routeA", LeaseFence(EntryFence(1), 0))}

HostInputs ==
    \/ Retire(RootHandle)
    \/ ObserveCustody(RootHandle)
    \/ \E a \in NextAttachments :
           LET other == IF a.inc = 1 THEN <<"p1", "d2">> ELSE <<"p2", "d1">>
               keys == CASE s.workload = "work" -> {FirstKey, other}
                         [] a.inc = 1 -> {FirstKey}
                         [] OTHER -> {other}
           IN \E key \in keys : Admit(RootHandle, a, key, <<"caller", 2>>)
    \/ ReplaceLease(RootHandle, 0)
    \/ RoutePublish(CurrentHandle("routeA"), "routeA")
    \/ /\ s.admission.attachment # FirstAttachment
       /\ RoutePublish(Handle("routeA", LeaseFence(EntryFence(1), 0)), "routeA")

FrameInputs ==
    \/ ReplaceLease(RootHandle, 0)
    \/ \E route \in Routes :
           \E h \in {FrameHandle, RootHandle}
                 \cup {CurrentHandle(r) : r \in Routes}
                 \cup {ForgedHandle(CurrentHandle(route))}
                 \cup {Handle(route, LeaseFence(s.admission.fence, 0))} :
               RoutePublish(h, route)
    \/ \E h \in {FrameHandle, RootHandle} \cup {CurrentHandle(r) : r \in Routes} : Arrange(h)

ActInputs ==
    \/ EditIntent
    \/ SealIntent
    \/ CancelIntent
    \/ /\ s.view # None
       /\ \E v \in {s.view, ForgedView(s.view)} : Dispatch(v, <<"caller", s.act.seq + 1>>)
    \/ Apply
    \/ \E status \in {"held", "failed", "unknown", "discarded"} : Settle(status)
    \/ AckHeld
    \/ /\ s.act.undo # None
       /\ \E r \in {s.act.undo, [s.act.undo EXCEPT !.fence = InvocationFence(s.admission.fence, 0)]} :
              SettleUndo(r)
    \/ Drain

CutInputs ==
    LET cuts == Cuts(s.admission.attachment, s.admission.key[2])
        indices == IF s.admission.attachment = FirstAttachment THEN 1..Len(cuts) ELSE {1}
    IN \E h \in {RootHandle, FrameHandle}, i \in indices : TakeCut(h, cuts[i])

Operating ==
    \/ IF s.workload = "frame" THEN FrameInputs ELSE (HostInputs \/ CutInputs)
    \/ /\ s.workload = "work"
       /\ \E h \in WorkHandles : StageWork(h)
    \/ /\ s.workload # "work"
       /\ ActInputs
    \/ AcquireView
    \/ ProbeFrame
    \* With no outstanding commands the clients may wait for more input.
    \/ /\ s.act.status = "idle"
       /\ UNCHANGED s

\* A read has no effect on later operations. Observe it once on a terminal branch.
Next == IF s.frameRead = None THEN Operating ELSE UNCHANGED s
Spec == Init /\ [][Next]_s

\* State laws. Inspect published values and the actual accepted credentials
\* rather than extra variables recording which path was exercised.
ClosedCut == IsClosed(s.cut)
FailureSurvives ==
    s.cut.inv.basis.rev = 1 => s.cut.inv.result.kind = "failure"
FailureNotice ==
    s.frameRead # None /\ s.cut.inv.result.kind = "failure" =>
        "inventory failure" \in s.frameRead.current.snapshot.notices
DeadEvidence ==
    s.act.status = "dispatched" => AtAttachment(s.act.evidence, s.act.basis.attachment)

EntryMinted ==
    s.admission.fence = EntryFence(IF s.admission.attachment = FirstAttachment THEN 1 ELSE 2)
InvocationMinted ==
    s.act.status # "idle" => s.act.fence = InvocationFence(s.act.basis.entry, s.act.seq)
FrameIsolated ==
    \A r \in Routes : s.routes[r] # None => s.routes[r].owner.role # Frame
RouteIsolated ==
    \A r \in Routes : s.routes[r] # None /\ s.routes[r].owner.role \in Routes =>
        s.routes[r].owner.role = r
LeaseBound ==
    \A r \in Routes : s.routes[r] # None /\ s.routes[r].owner.role = r =>
        s.admission.live /\ s.routes[r].owner.lease = CurrentHandle(r).lease
SealedHandle ==
    \A r \in Routes : s.routes[r] # None => s.routes[r].owner.issuer = "kernel"

FourSlotKinds ==
    /\ \A id \in DOMAIN Slots : Slots[id].kind \in SlotKinds
    /\ Slots.pea.kind = "pane" /\ Slots.goal.kind = "pane"
FrameOpacity ==
    s.frameRead # None =>
        LET slots == s.frameRead.current.snapshot.slots IN
        \A id \in DOMAIN slots : DOMAIN slots[id] = {"kind"}
SoleProducers ==
    s.frameRead # None =>
        LET projected == s.frameRead.current.snapshot IN
        /\ projected.target = ResolveTarget
        /\ projected.layout = Solve
        /\ projected.chrome = ComputeChrome

SealedView == s.frameRead # None => s.frameRead.forged = None
SnapshotRead == s.frameRead # None => s.frameRead.owned = s.view.snapshot
VersionCoversProjection ==
    s.frameRead # None /\ s.view.version = s.frameRead.current.version =>
        s.view.snapshot = s.frameRead.current.snapshot

\* Transition laws use the before state so a retirement, edit, or newer
\* cut may race both dispatch and apply without retroactively undoing them.
CutRatchets == [][\A d \in Domains : BasisLeq(s.cut[d].basis, s'.cut[d].basis)]_s
LeaseMinted ==
    [][s.admission = s'.admission /\ s.admission.live
       /\ (s.lease # s'.lease \/ (s.routes # EmptyRoutes /\ s'.routes = EmptyRoutes))
       => s'.lease = s.lease + 1]_s
FrameCannotIngest == [][s.cut # s'.cut => s'.cutOwner = Root]_s
RouteCannotArrange == [][s.layoutOwner # s'.layoutOwner => s'.layoutOwner = Frame]_s
CurrentViewDispatch ==
    [][s.act.status = "idle" /\ s'.act.status = "dispatched" =>
        s.view.version = s'.act.dispatchVersion]_s
DispatchControlled ==
    [][s.act.status = "idle" /\ s'.act.status = "dispatched"
       => s.admission.live /\ s.admission.custody = "controlled"]_s

\* The law reads the live sources independently of CurrentBasis and the
\* Apply guard so a field deleted from the captured basis also fails.
MatchesLiveActBasis(b) ==
    /\ DOMAIN b = {"attachment", "cut", "entry", "claim", "lease", "rev"}
    /\ b.attachment = s.admission.attachment
    /\ b.entry = s.admission.fence /\ b.claim = s.admission.key
    /\ b.lease = s.lease /\ b.rev = s.intent.rev
    /\ DOMAIN b.cut = Domains
    /\ \A d \in Domains : b.cut[d] = s.cut[d].basis

ApplyRechecks ==
    [][s.act.status = "dispatched" /\ s'.act.status = "applied" =>
        /\ s.admission.live /\ s.admission.custody = "controlled"
        /\ s.cut.inv.result.kind = "success"
        /\ \A d \in Domains :
            /\ s.cut[d].basis.inc = s.admission.attachment.inc
            /\ s.cut[d].basis.epoch = s.admission.attachment.epoch
        /\ MatchesLiveActBasis(s.act.basis) /\ MatchesLiveActBasis(s.intent.seal)]_s
HeldNeedsAck ==
    [][s.act.status = "held" /\ s'.act.status = "idle" => s.act.ack]_s
AppliedSettlesOnce ==
    [][s.act.status = "applied" => s'.act.status \in {"applied", "idle"}]_s
UndoMatchesAct ==
    [][s'.drawer # s.drawer /\ s.act.status = "applied" => UndoBound(s'.act.undo)]_s
UndoSettlesOnce ==
    [][s.act.status = "applied" /\ s'.act.status = "applied" /\ s.act.undo.status # "ready"
       => s'.act.undo = s.act.undo /\ s'.drawer = s.drawer]_s
WorkOwnedByPair ==
    [][s'.work # s.work => s.admission.live /\ s'.work = s.work \cup {s.admission.key}]_s
WorkLeaseBound ==
    [][s'.work # s.work =>
        /\ s.admission.live /\ s.routes.routeA # None
        /\ LET owner == s.routes.routeA.owner
           IN /\ owner.role = "routeA" /\ owner.issuer = "kernel"
              /\ owner.lease = LeaseFence(s.admission.fence, s.lease)
              /\ s'.workOwner = owner]_s

=============================================================================
