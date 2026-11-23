--------------------------- MODULE KernelViewLease ---------------------------
EXTENDS Integers, FiniteSets, TLC, KernelBasis, KernelObligation

\* D7: a correlated rendered ack always settles the command. A view, Page,
\* or facts mismatch settles stale in the same transition as the ack.
\* NoRevisionABA requires a host-minted mount epoch. The current wire only
\* carries a local revision, so replay cannot prove the wire's ABA safety.
CONSTANTS MaxMounts, MaxCommands, LeaseTicks, MaxRev, Drift
ASSUME /\ MaxMounts \in Nat
       /\ MaxCommands \in Nat \ {0}
       /\ LeaseTicks \in Nat \ {0}

VARIABLES leases, mounts, commands
vars == <<leases, mounts, commands>>

Instances == {"ID1", "ID2"}
CommandIds == [n \in 1..MaxCommands |-> ToString(n)]
CommandIdSet == {"R1", "R2"} \cup {CommandIds[n] : n \in DOMAIN CommandIds}
NoView == [context |-> "NONE", page |-> "NONE", facts |-> "NONE"]
BaseView == [context |-> "CTX", page |-> "A", facts |-> "FA"]
Postimage(view) == [view EXCEPT
    !.page = IF @ = "A" THEN "B" ELSE "A",
    !.facts = IF @ = "FA" THEN "FB" ELSE "FA"]
UserViews(view) == {
    [view EXCEPT !.context = IF @ = "CTX" THEN "OTHER" ELSE "CTX"],
    [view EXCEPT !.page = IF @ = "A" THEN "B" ELSE "A"],
    [view EXCEPT !.facts = IF @ = "FA" THEN "OTHER" ELSE "FA"]
}
Views == {NoView} \cup [context : {"CTX", "OTHER"}, page : {"A", "B"}, facts : {"FA", "FB", "OTHER"}]
LocalRevisions == 1..MaxRev
Revision(epoch, local) == MkBasis(0, epoch, local)
EpochOf(revision) == revision.epoch
Revisions == {ZeroBasis} \cup {Revision(e, r) : e \in 1..MaxMounts, r \in LocalRevisions}

NoCommit == [commandId |-> "NONE", instance |-> "NONE", revision |-> ZeroBasis, view |-> NoView]
NoCommand == [
    id |-> "NONE", basisRevision |-> ZeroBasis, basis |-> NoView, stage |-> "none",
    result |-> "none", commit |-> NoCommit, acked |-> NoView, currentAtAck |-> NoView,
    reactAtAck |-> NoView, ackRevision |-> ZeroBasis, ackReceived |-> FALSE, liveAtAck |-> FALSE,
    timedOut |-> FALSE, moved |-> FALSE
]
EmptyLease == [
    epoch |-> 0, ticks |-> 0, revision |-> ZeroBasis, page |-> NoView,
    react |-> NoView, published |-> NoView, command |-> NoCommand, pendingIds |-> {}
]
Pending(row) == row.pendingIds # {}
Live(row) == row.ticks > 0
Stamp(i, row) == [
    commandId |-> row.command.id, instance |-> i,
    revision |-> row.command.basisRevision, view |-> row.react
]
SetLease(i, row) == leases' = [leases EXCEPT ![i] = row]

Init ==
    /\ leases = [i \in Instances |-> EmptyLease]
    /\ mounts = 0
    /\ commands = 0

Mount(i) ==
    /\ ~Live(leases[i])
    /\ mounts < MaxMounts
    /\ SetLease(i, [EmptyLease EXCEPT
         !.epoch = mounts + 1, !.ticks = LeaseTicks,
         !.revision = Revision(mounts + 1, 1),
         !.page = BaseView, !.react = BaseView, !.published = BaseView])
    /\ mounts' = mounts + 1
    /\ UNCHANGED commands

Heartbeat(i, epoch) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ row.epoch = epoch
    /\ SetLease(i, [row EXCEPT !.ticks = LeaseTicks])
    /\ UNCHANGED <<mounts, commands>>

EndLease(row, outcome) == [row EXCEPT
    !.ticks = 0, !.pendingIds = {},
    !.command.result = IF Pending(row) THEN outcome ELSE row.command.result]

Remove(i, epoch) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ row.epoch = epoch
    /\ SetLease(i, EndLease(row, "stale"))
    /\ UNCHANGED <<mounts, commands>>

LeaseTick(i) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ SetLease(i, IF row.ticks = 1 THEN EndLease(row, "expired")
                   ELSE [row EXCEPT !.ticks = @ - 1])
    /\ UNCHANGED <<mounts, commands>>

\* Timeout delivery is independent of lease ticks. Expiry ends the wait,
\* preserving any reducer edit or React commit already recorded.
CommandTimeout(i) ==
    LET row == leases[i] IN
    /\ Pending(row)
    /\ SetLease(i, [row EXCEPT
         !.pendingIds = {}, !.command.result = "expired", !.command.timedOut = TRUE])
    /\ UNCHANGED <<mounts, commands>>

Dispatch(i, expectedRevision, commandId) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ BasisAdmitted(expectedRevision, row.revision)
    /\ (~Pending(row) \/ Drift = "double_pending")
    /\ row.page = row.react
    /\ row.react = row.published
    /\ commands < MaxCommands
    /\ commandId \in CommandIdSet
    /\ commandId \notin row.pendingIds
    /\ SetLease(i, [row EXCEPT !.pendingIds = @ \cup {commandId}, !.command = [NoCommand EXCEPT
         !.id = commandId, !.basisRevision = expectedRevision,
         !.basis = row.published, !.stage = "dispatched"]])
    /\ commands' = commands + 1
    /\ UNCHANGED mounts

Matches(row, commandId, revision) ==
    /\ Pending(row)
    /\ row.command.id = commandId
    /\ BasisAdmitted(row.command.basisRevision, revision)
    /\ EpochOf(revision) = row.epoch

ReducerCommit(i, commandId, revision) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ row.command.id = commandId
    /\ (Matches(row, commandId, revision) \/ row.command.timedOut)
    /\ row.command.stage = "dispatched"
    /\ BasisAdmitted(row.revision, revision)
    /\ BasisAdmitted(row.command.basisRevision, revision)
    /\ row.page = row.command.basis
    /\ row.react = row.command.basis
    /\ SetLease(i, [row EXCEPT !.page = Postimage(row.command.basis), !.command.stage = "reduced"])
    /\ UNCHANGED <<mounts, commands>>

RefuseIntent(i, commandId, revision) ==
    LET row == leases[i] IN
    /\ Matches(row, commandId, revision)
    /\ row.command.stage = "dispatched"
    /\ SetLease(i, [row EXCEPT !.command.stage = "refusing"])
    /\ UNCHANGED <<mounts, commands>>

\* React can still observe an accepted edit after the Host stops waiting.
ReactCommit(i, commandId, revision) ==
    LET row == leases[i] IN
    /\ row.command.id = commandId
    /\ row.command.basisRevision = revision
    /\ row.command.stage = "reduced"
    /\ SetLease(i, [row EXCEPT
         !.react = row.page, !.command.stage = "committed",
         !.command.commit = Stamp(i, [row EXCEPT !.react = row.page])])
    /\ UNCHANGED <<mounts, commands>>

\* An independent browser change can run between the command's commit and
\* the acknowledgement. Its view can differ in context, Page, or facts.
UserCommit(i, view) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ Pending(row)
    /\ row.command.stage \in {"dispatched", "committed"}
    /\ ~row.command.moved
    /\ view \in UserViews(row.react)
    /\ SetLease(i, [row EXCEPT !.page = view, !.react = view, !.command.moved = TRUE])
    /\ UNCHANGED <<mounts, commands>>

PublishView(i, epoch, view) ==
    LET row == leases[i] IN
    /\ Live(row)
    /\ row.epoch = epoch
    /\ view = row.react
    /\ view # row.published
    /\ row.revision.rev < MaxRev
    /\ SetLease(i, [row EXCEPT
         !.published = view, !.ticks = LeaseTicks, !.revision = Revision(epoch, @.rev + 1)])
    /\ UNCHANGED <<mounts, commands>>

IsRendered(i, row, view) ==
    /\ Live(row)
    /\ row.command.commit = Stamp(i, row)
    /\ row.command.stage = "committed"
    /\ view = row.react
    /\ view = row.published
    /\ view = Postimage(row.command.basis)
    /\ BasisStrictlyAdvances(row.command.basisRevision, row.revision)

SettleAck(i, row, outcome, view) ==
    IF outcome = "rendered" /\ IsRendered(i, row, view)
    THEN [row.command EXCEPT
        !.result = "rendered", !.acked = view,
        !.currentAtAck = row.published, !.reactAtAck = row.react,
        !.ackRevision = row.revision, !.ackReceived = TRUE, !.liveAtAck = Live(row)]
    ELSE IF outcome = "rendered" /\ Drift = "mismatch_wedge"
    THEN [row.command EXCEPT !.ackReceived = TRUE]
    ELSE [row.command EXCEPT
        !.ackReceived = TRUE,
        !.result = IF /\ outcome = "refused"
                      /\ row.command.stage = "refusing"
                      /\ view = row.command.basis
                      /\ view = row.published
                      /\ view = row.react
                   THEN "refused" ELSE "stale"]

Ack(i, commandId, revision, outcome, view) ==
    LET row == leases[i] IN
    /\ outcome \in {"rendered", "refused"}
    /\ IF Matches(row, commandId, revision)
       THEN LET settled == SettleAck(i, row, outcome, view) IN
            /\ SetLease(i, [row EXCEPT
                 !.command = settled,
                 !.pendingIds = IF settled.result = "none" THEN @ ELSE @ \ {commandId}])
            /\ UNCHANGED <<mounts, commands>>
       ELSE UNCHANGED vars

Wait == UNCHANGED vars
Next ==
    \/ Wait
    \* Initial instance names are interchangeable in the exhaustive model.
    \/ \E i \in (IF mounts > 0 THEN Instances ELSE {"ID1"}) : Mount(i)
    \/ \E i \in Instances :
       \/ LeaseTick(i)
       \/ CommandTimeout(i)
       \/ Heartbeat(i, leases[i].epoch)
       \/ Remove(i, leases[i].epoch)
       \/ PublishView(i, leases[i].epoch, leases[i].react)
       \/ \E v \in UserViews(leases[i].react) : UserCommit(i, v)
       \/ LET row == leases[i] IN
          \/ commands < MaxCommands /\ Dispatch(i, row.revision, CommandIds[commands + 1])
          \/ ReducerCommit(i, row.command.id, row.command.basisRevision)
          \/ ReactCommit(i, row.command.id, row.command.basisRevision)
          \/ RefuseIntent(i, row.command.id, row.command.basisRevision)
          \/ \E o \in (IF Pending(row) THEN {"rendered", "refused"} ELSE {}),
                v \in {row.react, row.command.commit.view, row.command.basis, NoView} :
                 Ack(i, row.command.id, row.command.basisRevision, o, v)

CommitType == [
    commandId : CommandIdSet \cup {"NONE"}, instance : Instances \cup {"NONE"},
    revision : Revisions, view : Views
]
CommandType == [
    id : CommandIdSet \cup {"NONE"}, basisRevision : Revisions, basis : Views,
    stage : {"none", "dispatched", "reduced", "committed", "refusing"},
    result : {"none", "rendered", "refused", "stale", "expired"},
    commit : CommitType, acked : Views, currentAtAck : Views, reactAtAck : Views,
    ackRevision : Revisions, ackReceived : BOOLEAN, liveAtAck : BOOLEAN,
    timedOut : BOOLEAN, moved : BOOLEAN
]
TypeOK ==
    /\ mounts \in 0..MaxMounts
    /\ commands \in 0..MaxCommands
    /\ leases \in [Instances -> [
         epoch : 0..MaxMounts, ticks : 0..LeaseTicks, revision : Revisions,
         page : Views, react : Views, published : Views, command : CommandType,
         pendingIds : SUBSET CommandIdSet]]

OnePendingPerInstance ==
    LET active == {i \in Instances : Pending(leases[i])} IN
    /\ \A i \in active :
        /\ Live(leases[i])
        /\ leases[i].pendingIds = {leases[i].command.id}
    /\ UniqueNonNoneOwner([i \in Instances |->
         IF i \in active THEN leases[i].command.id ELSE "NONE"], "NONE")

AckMatchesCommittedPostimage ==
    \A i \in Instances :
      LET c == leases[i].command IN
      c.result = "rendered" =>
        /\ c.commit = [commandId |-> c.id, instance |-> i,
                       revision |-> c.basisRevision, view |-> c.acked]
        /\ c.acked = Postimage(c.basis)
        /\ c.acked = c.currentAtAck
        /\ c.acked = c.reactAtAck
        /\ BasisStrictlyAdvances(c.basisRevision, c.ackRevision)
        /\ EpochOf(c.ackRevision) = EpochOf(c.basisRevision)

NoSilentWedgeOnMismatch ==
    \A i \in Instances :
      LET row == leases[i] IN row.command.ackReceived => ~Pending(row)

NoRevisionABA ==
    /\ \A i \in Instances :
       LET row == leases[i] IN
       /\ row.epoch > 0 => /\ row.epoch <= mounts
                           /\ EpochOf(row.revision) = row.epoch
       /\ Pending(row) => /\ EpochOf(row.command.basisRevision) = row.epoch
                          /\ BasisRatchets(row.command.basisRevision, row.revision)
    /\ LET mounted == {i \in Instances : leases[i].epoch > 0} IN
       Cardinality({leases[i].epoch : i \in mounted}) = Cardinality(mounted)

RevisionRatchet == \A i \in Instances :
    /\ leases'[i].epoch >= leases[i].epoch
    /\ BasisRatchets(leases[i].revision, leases'[i].revision)

LeaseExpiryHonest ==
    \A i \in Instances :
      LET row == leases[i] IN
      /\ ~Live(row) => ~Pending(row)
      /\ row.command.result = "rendered" => row.command.liveAtAck
      /\ row.command.result = "expired" => ~row.command.ackReceived

TimeoutHonest ==
    \A i \in Instances :
      LET row == leases[i] IN row.command.timedOut =>
        /\ row.command.result = "expired"
        /\ ~Pending(row)
        /\ ~row.command.ackReceived

CheckStep ==
    /\ Assert(RevisionRatchet, "lease epoch or revision decreased")
    /\ Assert(\A i \in Instances :
         LET before == leases[i].command
             after == leases'[i].command
         IN before.id = after.id /\ leases[i].epoch = leases'[i].epoch =>
              SettleOnceLaw(before.result, after.result, before.result, after.result),
         "an already settled command changed its verdict")
=============================================================================
