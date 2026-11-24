---- MODULE TraceShellReadings ----
EXTENDS KernelBasis, Sequences, FiniteSets, TLC

CONSTANT Trace
VARIABLES cursor, host, seen, subscribers, valid
traceVars == <<cursor, host, seen, subscribers, valid>>

LOCAL INSTANCE ShellReadings WITH
    Mutant <- "none", MaxCommits <- 3, Cap <- 2,
    journal <- <<>>, frames <- <<>>, browser <- <<>>, act <- <<>>, nativeOpen <- 0

BasisOf(stamp) == MkBasis(stamp.incarnation, stamp.epoch, stamp.rev)
NormalizeFrame(frame) ==
    [frame EXCEPT !.basis = BasisOf(@), !.vector = [d \in Domains |-> BasisOf(@[d])]]
Vector(frames) == [d \in Domains |-> frames[d].basis]
Merge(previous, transfer) ==
    [d \in Domains |->
        LET supplied == {frame \in {transfer.frames[i] : i \in 1..Len(transfer.frames)} :
                             frame.domain = d}
        IN IF supplied = {} THEN previous[d]
           ELSE NormalizeFrame(CHOOSE frame \in supplied : TRUE)]
CommitFrames(transfer, cut) ==
    /\ Cardinality({transfer.frames[i].domain : i \in 1..Len(transfer.frames)}) = Len(transfer.frames)
    /\ \A i \in 1..Len(transfer.frames) :
        LET frame == NormalizeFrame(transfer.frames[i])
        IN frame.vector = Vector(cut)
Documents(cut) ==
    LET outcome == cut.Inventory.outcome
    IN IF outcome.kind = "success"
       THEN {outcome.value.documents[i].key : i \in 1..Len(outcome.value.documents)}
       ELSE {}
FieldMemory(cut) == cut.Places.outcome.value.fields
Clients == {Trace[i].subscriber : i \in {j \in 1..Len(Trace) : Trace[j].kind = "shell-delivery"}}
Display(ready, sequence, cut) == [ready |-> ready, sequence |-> sequence, cut |-> cut]
RECURSIVE MoveFields(_, _)
MoveFields(prior, events) ==
    IF Len(events) = 0 THEN prior
    ELSE LET event == Head(events)
             after == IF /\ event.kind = "save-as"
                         /\ event.fromKey \in DOMAIN prior
                         /\ event.toKey \notin DOMAIN prior
                      THEN [key \in (DOMAIN prior \ {event.fromKey}) \cup {event.toKey} |->
                                IF key = event.toKey THEN prior[event.fromKey] ELSE prior[key]]
                      ELSE prior
         IN MoveFields(after, Tail(events))

SameLifetime(a, b) ==
    /\ a.kind = "save-as" /\ b.kind = "save-as"
    /\ a.incarnationId = b.incarnationId
    /\ a.toFence.openId = b.fromFence.openId

LineageMatches(events, previous, cut) ==
    /\ (Len(events) > 0 => FieldMemory(cut) = MoveFields(FieldMemory(previous), events))
    /\ \A i \in 1..Len(events) :
         LET event == events[i]
             later == (i + 1)..Len(events)
         IN /\ \A j \in later :
                  events[j].incarnationId = event.incarnationId => event.seq < events[j].seq
            /\ (event.kind = "save-as" /\ ~\E j \in later : SameLifetime(event, events[j])) =>
                  /\ event.toKey \in Documents(cut)
                  /\ event.fromKey \notin Documents(cut)

TraceInit ==
    /\ Len(Trace) > 0
    /\ Trace[1].kind = "shell-delivery"
    /\ Trace[1].transfer.kind = "full"
    /\ cursor = 1
    /\ host = Merge(<<>>, Trace[1].transfer)
    /\ seen = <<host>>
    /\ subscribers = [id \in Clients |->
         IF id = Trace[1].subscriber THEN Display(TRUE, Trace[1].transfer.sequence, host)
         ELSE Display(FALSE, 0, host)]
    /\ valid = CutReady(host)

BasisMap(raw) == [d \in DOMAIN raw |-> BasisOf(raw[d])]
Exact(reads, required, vector) ==
    /\ DOMAIN reads = required
    /\ \A d \in required : reads[d] = vector[d]

TraceNext ==
    \/ cursor = Len(Trace) /\ UNCHANGED traceVars
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ LET event == Trace[cursor + 1]
          IN CASE event.kind = "shell-commit" ->
                   /\ host' = Merge(host, event.transfer)
                   /\ seen' = Append(seen, host')
                   /\ UNCHANGED subscribers
                   /\ valid' = (CutReady(host') /\ CommitFrames(event.transfer, host') /\
                        Vector(host') = BasisMap(event.bases) /\
                        LineageMatches(event.lineage, host, host'))
               [] event.kind = "shell-delivery" ->
                   /\ UNCHANGED <<host, seen>>
                   /\ LET previous == subscribers[event.subscriber]
                          transfer == event.transfer
                          delta == transfer.kind = "delta"
                          cut == Merge(IF delta THEN previous.cut ELSE <<>>, transfer)
                      IN /\ subscribers' = [subscribers EXCEPT ![event.subscriber] =
                                  Display(TRUE, transfer.sequence, cut)]
                         /\ valid' = (/\ (delta => previous.ready /\
                                            transfer.sequence = previous.sequence + 1)
                                      /\ CutReady(cut)
                                      /\ (previous.ready => \A d \in Domains :
                                           BasisLeq(previous.cut[d].basis, cut[d].basis))
                                      /\ IF delta THEN
                                           /\ CommitFrames(transfer, cut)
                                           /\ \A i \in 1..Len(transfer.frames) :
                                                LET d == transfer.frames[i].domain IN
                                                cut[d].basis = Advance(previous.cut[d].basis, "delta")
                                         ELSE Cardinality({transfer.frames[i].domain :
                                               i \in 1..Len(transfer.frames)}) = Cardinality(Domains)
                                      /\ \E i \in 1..Len(seen) : cut = seen[i])
               [] event.kind = "shell-act" ->
                   /\ UNCHANGED <<host, seen, subscribers>>
                   /\ LET before == BasisMap(event.before)
                          old == CHOOSE cut \in {seen[i] : i \in 1..Len(seen)} : Vector(cut) = before
                          input == event.act
                      IN valid' =
                          /\ input.kind = "write-fields"
                          /\ Exact(BasisMap(input.reads), {"Inventory", "Places"}, before)
                          /\ IF event.result.kind = "committed"
                             THEN LET result == BasisMap(event.result.bases)
                                      after == CHOOSE cut \in {seen[i] : i \in 1..Len(seen)} :
                                                    Vector(cut) = result
                                      stored == FieldMemory(old)
                                  IN /\ input.key \in Documents(old)
                                     /\ input.expected = IF input.key \in DOMAIN stored
                                                         THEN stored[input.key].revision ELSE 0
                                     /\ input.key \in DOMAIN FieldMemory(after)
                                     /\ FieldMemory(after)[input.key].revision = input.expected + 1
                                     /\ FieldMemory(after)[input.key].value = input.fields
                             ELSE /\ event.result.reason = "closed"
                                  /\ input.key \notin Documents(old)
               [] event.kind = "shell-dispatch" ->
                   /\ UNCHANGED <<host, seen, subscribers>>
                   /\ valid' = ((event.outcome.kind = "dispatched") <=>
                       (Exact(BasisMap(event.fence.reads), {"Inventory", "Places"}, Vector(host)) /\
                        event.fence.target.key \in Documents(host)))
               [] OTHER -> /\ UNCHANGED <<host, seen, subscribers>> /\ valid' = FALSE

TraceConforms == valid
====
