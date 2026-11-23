---------------------------- MODULE KernelEvidence ----------------------------
EXTENDS Integers, FiniteSets, TLC, KernelBasis, KernelObligation

\* D12: the history list and its error belong to the newest request for
\* this document. An older completion can drain but cannot write the list.
\* P1/P3: an HTTP request cannot create an SSE slot, and a released
\* generation cannot be resurrected by HTTP, an SSE frame, or a late read.
\* Two history documents, two publication IDs, one capacity slot, one shared
\* flight, and a one-event ordered tail expose the races without payload bytes.
CONSTANTS MaxEpoch, MaxMints, Drift
ASSUME /\ MaxEpoch \in Nat \ {0}
       /\ MaxMints \in Nat \ {0}

VARIABLES wire, pub, flight, history
vars == <<wire, pub, flight, history>>

Ids == {"ID1", "ID2"}
Epochs == 1..MaxEpoch
Generations == 1..MaxMints
Docs == {"D1", "D2"}
ReadResults == {"value", "unknown"}
HistoryRequests == 1..2
HistoryResults == {"rows", "error"}
NoBirth == [id |-> "NONE", generation |-> -1, epoch |-> -1]
NoSlot == [
    birth |-> NoBirth, phase |-> "absent", snapshot |-> "none",
    reading |-> "none"
]
NoFlight == [
    birth |-> NoBirth, consumers |-> 0, publication |-> FALSE,
    phase |-> "idle", dirty |-> FALSE, aborted |-> FALSE, result |-> "none"]
FlightResults == ReadResults \cup {"aborted", "unobserved"}
InitialHistory == [
    requested |-> 0, document |-> "NONE", inFlight |-> {},
    docs |-> [g \in HistoryRequests |-> "NONE"],
    applied |-> 0, appliedDoc |-> "NONE", result |-> "none", accepted |-> 0]
EmptyTail == [queued |-> FALSE, dropped |-> 0, gap |-> FALSE]

InitialWire == [
    source |-> -1, opening |-> -1, observationEpoch |-> 1,
    hidden |-> FALSE, retired |-> FALSE, sync |-> -1, tail |-> EmptyTail,
    candidateToken |-> "NONE"]
InitialPub == [
    minted |-> [id \in Ids |-> 0], released |-> [id \in Ids |-> 0],
    highWater |-> [id \in Ids |-> 0],
    candidate |-> "NONE", capacity |-> "none", slot |-> NoSlot]

Init ==
    /\ wire = InitialWire
    /\ pub = InitialPub
    /\ flight = NoFlight
    /\ history = InitialHistory

WireOpen(w) == ~w.hidden /\ ~w.retired /\ w.source # -1
CurrentWire(w) == WireOpen(w) /\ w.source = w.observationEpoch
InCurrentGeneration(p, id, gen) == p.minted[id] = gen /\ gen > p.released[id]
SlotAdmitted(p, w, birth) ==
    /\ birth.id \in Ids
    /\ p.slot.birth = birth
    /\ CurrentWire(w)
    /\ birth.epoch = w.source
    /\ InCurrentGeneration(p, birth.id, birth.generation)

DropConsumer(f) ==
    LET lastRunning == f.phase = "running" /\ f.consumers = 1 IN
    [f EXCEPT
        !.consumers = @ - 1,
        !.phase = IF lastRunning THEN "aborted" ELSE @,
        !.aborted = @ \/ lastRunning]

DropPublication(f) ==
    IF f.publication
    THEN [DropConsumer(f) EXCEPT !.publication = FALSE]
    ELSE f

PinnedTombstones(f) == IF f.birth = NoBirth THEN {} ELSE {f.birth.id}

WithoutSlot(p) == [p EXCEPT
    !.slot = NoSlot, !.capacity = IF @ = "waiting" THEN "woken" ELSE @]

RetireSlot(p) ==
    /\ pub' = WithoutSlot(p)
    /\ flight' = DropPublication(flight)

RefreshSlot(slot) == [slot EXCEPT
    !.phase = "refresh", !.snapshot = "none",
    !.reading = IF @ = "unknown" THEN @ ELSE "none"]

OpenCandidate ==
    /\ ~wire.hidden
    /\ wire.opening = -1
    /\ wire.source # wire.observationEpoch
    /\ wire' = [wire EXCEPT !.opening = wire.observationEpoch]
    /\ UNCHANGED <<pub, flight, history>>

OpenSource(epoch) ==
    /\ ~wire.hidden
    /\ epoch = wire.opening
    /\ epoch \in Epochs
    /\ epoch = wire.observationEpoch
    /\ wire' = [wire EXCEPT
         !.source = epoch, !.opening = -1, !.retired = FALSE, !.tail = EmptyTail]
    /\ RetireSlot(pub)
    /\ UNCHANGED <<history>>

Fence ==
    /\ ~wire.hidden
    /\ wire.observationEpoch < MaxEpoch
    /\ wire' = [wire EXCEPT !.observationEpoch = @ + 1]
    /\ pub' = [pub EXCEPT !.slot = IF @ = NoSlot THEN @ ELSE RefreshSlot(@)]
    /\ UNCHANGED <<flight, history>>

HidePage ==
    /\ ~wire.hidden
    /\ wire.observationEpoch < MaxEpoch
    /\ wire' = [wire EXCEPT
         !.source = -1, !.opening = -1, !.hidden = TRUE, !.retired = FALSE,
         !.tail = EmptyTail, !.observationEpoch = @ + 1]
    /\ RetireSlot(pub)
    /\ UNCHANGED <<history>>

ShowPage ==
    /\ wire.hidden
    /\ wire' = [wire EXCEPT !.hidden = FALSE]
    /\ UNCHANGED <<pub, flight, history>>

PostSubscriptions(epoch) ==
    /\ CurrentWire(wire)
    /\ wire.source = epoch
    /\ wire.sync = -1
    /\ wire' = [wire EXCEPT !.sync = epoch]
    /\ UNCHANGED <<pub, flight, history>>

HostRetire(epoch) ==
    /\ WireOpen(wire)
    /\ wire.source = epoch
    /\ wire' = [wire EXCEPT !.retired = TRUE, !.tail = EmptyTail]
    /\ RetireSlot(pub)
    /\ UNCHANGED <<history>>

SourceLost(epoch) ==
    /\ wire.source = epoch
    /\ epoch \in Epochs
    /\ epoch < wire.observationEpoch \/ wire.observationEpoch < MaxEpoch
    /\ wire' = [wire EXCEPT
         !.source = -1, !.retired = FALSE, !.tail = EmptyTail,
         !.observationEpoch = IF @ = epoch THEN @ + 1 ELSE @]
    /\ RetireSlot(pub)
    /\ UNCHANGED <<history>>

SubscriptionsResult(epoch, status) ==
    /\ epoch \in Epochs
    /\ wire.sync = epoch
    /\ IF status = 200
       THEN wire' = [wire EXCEPT !.sync = -1]
       ELSE /\ status = 409
            /\ (wire.source # epoch \/ wire.retired)
            /\ wire' = IF wire.source # epoch
                        THEN [wire EXCEPT !.sync = -1]
                        ELSE [wire EXCEPT
                          !.sync = -1, !.source = -1, !.retired = FALSE,
                          !.observationEpoch = IF @ = epoch THEN @ + 1 ELSE @]
            /\ wire'.observationEpoch \in Epochs
    /\ UNCHANGED <<pub, flight, history>>

\* The ordered tail signals a gap before its surviving event. Snapshot
\* coalescing has a separate one-latest-value slot and does not create gaps.
QueueEvent(epoch) ==
    /\ WireOpen(wire)
    /\ wire.source = epoch
    /\ wire' = [wire EXCEPT
         !.tail.queued = TRUE,
         !.tail.dropped = IF wire.tail.queued THEN 1 ELSE @,
         !.tail.gap = @ \/ wire.tail.queued]
    /\ UNCHANGED <<pub, flight, history>>

DeliverGap(epoch) ==
    /\ WireOpen(wire)
    /\ wire.source = epoch
    /\ wire.tail.gap
    /\ wire' = [wire EXCEPT !.tail.dropped = 0, !.tail.gap = FALSE]
    /\ UNCHANGED <<pub, flight, history>>

DeliverEvent(epoch) ==
    /\ WireOpen(wire)
    /\ wire.source = epoch
    /\ wire.tail.queued
    /\ ~wire.tail.gap
    /\ wire' = [wire EXCEPT !.tail.queued = FALSE]
    /\ UNCHANGED <<pub, flight, history>>

Mint(id, gen) ==
    /\ pub.candidate = "NONE"
    /\ pub.minted["ID1"] + pub.minted["ID2"] < MaxMints
    /\ gen = pub.minted[id] + 1
    /\ pub' = [pub EXCEPT
         !.minted[id] = gen, !.candidate = id,
         !.slot = IF @.birth.id = id THEN RefreshSlot(@) ELSE @]
    /\ UNCHANGED <<wire, flight, history>>

WaitCapacity(id, gen) ==
    /\ CurrentWire(wire)
    /\ pub.candidate = id
    /\ InCurrentGeneration(pub, id, gen)
    /\ pub.capacity = "none"
    /\ pub.slot.birth.id \in Ids \ {id}
    /\ pub' = [pub EXCEPT !.capacity = "waiting"]
    /\ UNCHANGED <<wire, flight, history>>

ObserveSlot(id, gen, epoch) ==
    LET birth == [id |-> id, generation |-> gen, epoch |-> epoch] IN
    /\ CurrentWire(wire)
    /\ wire.source = epoch
    /\ InCurrentGeneration(pub, id, gen)
    /\ (gen > pub.highWater[id] \/ flight.birth = birth)
    /\ pub.slot.birth.id \in {"NONE", id}
    /\ pub.slot.birth # birth
    /\ pub' = [pub EXCEPT
         !.slot = [NoSlot EXCEPT !.birth = birth, !.phase = "refresh"],
         !.candidate = IF @ = id THEN "NONE" ELSE @,
         !.capacity = IF pub.candidate = id THEN "none" ELSE @]
    /\ flight' = DropPublication(flight)
    /\ UNCHANGED <<wire, history>>

Release(id, gen) ==
    /\ gen \in 1..pub.minted[id]
    /\ IF gen <= pub.released[id]
       THEN UNCHANGED <<pub, flight>>
       ELSE LET p == [pub EXCEPT
              !.released[id] = gen, !.highWater[id] = IF gen > @ THEN gen ELSE @,
              !.candidate = IF @ = id /\ pub.minted[id] = gen THEN "NONE" ELSE @,
              !.capacity = IF pub.candidate = id /\ pub.minted[id] = gen THEN "none" ELSE @]
            IN IF pub.slot.birth.id = id /\ pub.slot.birth.generation <= gen
               THEN RetireSlot(p)
               ELSE /\ pub' = p
                    /\ UNCHANGED flight
    /\ UNCHANGED <<wire, history>>

PruneTombstone(id) ==
    /\ pub.released[id] > 0
    /\ (TombstonePruneSafe({id}, PinnedTombstones(flight)) \/ Drift = "prune_pinned")
    /\ pub' = [pub EXCEPT !.released[id] = 0]
    /\ UNCHANGED <<wire, flight, history>>

StartRead(id, gen, epoch) ==
    LET birth == [id |-> id, generation |-> gen, epoch |-> epoch] IN
    /\ SlotAdmitted(pub, wire, birth)
    /\ pub.slot.phase \in {"refresh", "buffered"}
    /\ flight = NoFlight
    /\ flight' = [NoFlight EXCEPT
         !.birth = birth, !.consumers = 1, !.publication = TRUE, !.phase = "running"]
    /\ pub' = [pub EXCEPT !.slot.phase = "reading"]
    /\ UNCHANGED <<wire, history>>

RejectPublish(id, gen, epoch) ==
    /\ ~SlotAdmitted(pub, wire, [id |-> id, generation |-> gen, epoch |-> epoch])
    /\ UNCHANGED vars

JoinRead ==
    /\ flight.phase = "running"
    /\ flight.consumers < 3
    /\ flight.birth = NoBirth \/ SlotAdmitted(pub, wire, flight.birth)
    /\ flight' = [flight EXCEPT !.consumers = @ + 1]
    /\ UNCHANGED <<wire, pub, history>>

StartObserverRead ==
    /\ flight = NoFlight
    /\ flight' = [NoFlight EXCEPT !.phase = "running", !.consumers = 1]
    /\ UNCHANGED <<wire, pub, history>>

ReleaseObserver ==
    /\ flight.consumers > (IF flight.publication THEN 1 ELSE 0)
    /\ flight' = DropConsumer(flight)
    /\ UNCHANGED <<wire, pub, history>>

Invalidate ==
    /\ SlotAdmitted(pub, wire, pub.slot.birth)
    /\ IF flight.phase = "running" /\ flight.birth = pub.slot.birth
       THEN /\ flight' = [flight EXCEPT !.dirty = TRUE]
            /\ pub' = [pub EXCEPT !.slot = [RefreshSlot(@) EXCEPT !.phase = "reading"]]
       ELSE /\ pub' = [pub EXCEPT !.slot = RefreshSlot(@)]
            /\ UNCHANGED flight
    /\ UNCHANGED <<wire, history>>

FinishRead(result) ==
    /\ flight.phase = "running"
    /\ flight.birth # NoBirth
    /\ result \in ReadResults
    /\ flight' = DropPublication([flight EXCEPT !.phase = "terminal", !.result = result])
    /\ IF flight.publication /\ pub.slot.birth = flight.birth
       THEN pub' = [pub EXCEPT !.slot =
              IF ~flight.dirty /\ SlotAdmitted(pub, wire, flight.birth)
              THEN [@ EXCEPT !.snapshot = result, !.phase = "buffered"]
              ELSE RefreshSlot(@)]
       ELSE UNCHANGED pub
    /\ UNCHANGED <<wire, history>>

ReadTerminal(result) ==
    /\ flight.birth = NoBirth
    /\ flight.phase \in {"running", "aborted"}
    /\ result \in FlightResults \ {"aborted"}
    /\ flight' = [flight EXCEPT
         !.phase = "terminal", !.result = IF flight.aborted THEN "aborted" ELSE result]
    /\ UNCHANGED <<wire, pub, history>>

SettleAborted ==
    /\ flight.birth # NoBirth
    /\ flight.phase = "aborted"
    /\ flight' = [flight EXCEPT !.phase = "terminal", !.result = "aborted"]
    /\ UNCHANGED <<wire, pub, history>>

DrainRead ==
    /\ flight.phase = "terminal"
    /\ flight.consumers = 0
    /\ flight' = NoFlight
    /\ UNCHANGED <<wire, pub, history>>

Deliver(id, gen, epoch, result) ==
    /\ SlotAdmitted(pub, wire, [id |-> id, generation |-> gen, epoch |-> epoch])
    /\ result \in ReadResults
    /\ pub.slot.snapshot = result
    /\ pub' = [pub EXCEPT
         !.slot.reading = result, !.slot.snapshot = "none",
         !.slot.phase = IF flight.phase = "running" /\ flight.birth = pub.slot.birth
                        THEN "reading"
                        ELSE IF result = "value" THEN "ready" ELSE "refresh"]
    /\ UNCHANGED <<wire, flight, history>>

Receipt(epoch) ==
    /\ WireOpen(wire)
    /\ wire.source = epoch
    /\ UNCHANGED vars

HistoryStart(doc, gen) ==
    /\ doc \in Docs
    /\ gen \in HistoryRequests
    /\ gen = history.requested + 1
    /\ history' = [history EXCEPT
         !.requested = gen, !.document = doc, !.docs[gen] = doc, !.inFlight = @ \cup {gen}]
    /\ UNCHANGED <<wire, pub, flight>>

HistoryComplete(doc, gen, result) ==
    /\ gen \in history.inFlight
    /\ history.docs[gen] = doc
    /\ result \in HistoryResults
    /\ LET current == gen = history.requested /\ doc = history.document
           writes == current \/ (Drift = "stale_history" /\ history.applied > gen)
       IN history' = [history EXCEPT
            !.inFlight = @ \ {gen},
            !.accepted = IF current THEN gen ELSE @,
            !.applied = IF writes THEN gen ELSE @,
            !.appliedDoc = IF writes THEN doc ELSE @,
            !.result = IF writes THEN result ELSE @]
    /\ UNCHANGED <<wire, pub, flight>>

Wait == UNCHANGED vars
EvidenceNext ==
    \/ OpenCandidate
    \/ Fence
    \/ HidePage
    \/ ShowPage
    \/ StartObserverRead
    \/ JoinRead
    \/ ReleaseObserver
    \/ Invalidate
    \/ DrainRead
    \/ SettleAborted
    \/ \E result \in ReadResults : FinishRead(result) \/ ReadTerminal(result)
    \/ \E e \in Epochs :
        \/ OpenSource(e)
        \/ PostSubscriptions(e)
        \/ HostRetire(e)
        \/ SourceLost(e)
        \/ \E status \in {200, 409} : SubscriptionsResult(e, status)
        \/ QueueEvent(e)
        \/ DeliverGap(e)
        \/ DeliverEvent(e)
        \/ Receipt(e)
    \* The exhaustive model starts with one representative name.
    \/ \E id \in (IF \E seen \in Ids : pub.minted[seen] > 0 THEN Ids ELSE {"ID1"}),
          g \in Generations : Mint(id, g)
    \/ \E id \in Ids : PruneTombstone(id)
    \/ \E id \in Ids, g \in Generations :
        \/ WaitCapacity(id, g)
        \/ Release(id, g)
        \/ \E e \in Epochs :
            \/ ObserveSlot(id, g, e)
            \/ StartRead(id, g, e)
            \/ \E result \in ReadResults : Deliver(id, g, e, result)
\* History and transport do not read each other's state. Enumerate each
\* scenario without its independent interleavings. Trace replay can mix them.
Next ==
    \/ Wait
    \/ history = InitialHistory /\ EvidenceNext
    \/ /\ wire = InitialWire /\ pub = InitialPub /\ flight = NoFlight
       /\ \E doc \in Docs, g \in HistoryRequests :
             \/ HistoryStart(doc, g)
             \/ \E result \in HistoryResults : HistoryComplete(doc, g, result)

BirthType == [id : Ids \cup {"NONE"}, generation : Generations \cup {-1}, epoch : Epochs \cup {-1}]
TypeOK ==
    /\ wire \in [
        source : Epochs \cup {-1}, opening : Epochs \cup {-1}, observationEpoch : Epochs,
        hidden : BOOLEAN, retired : BOOLEAN, sync : Epochs \cup {-1},
        tail : [queued : BOOLEAN, dropped : 0..1, gap : BOOLEAN], candidateToken : STRING]
    /\ pub \in [
        minted : [Ids -> 0..MaxMints], released : [Ids -> 0..MaxMints],
        highWater : [Ids -> 0..MaxMints],
        candidate : Ids \cup {"NONE"}, capacity : {"none", "waiting", "woken"},
        slot : [birth : BirthType, phase : {"absent", "refresh", "reading", "buffered", "ready"},
                snapshot : ReadResults \cup {"none"}, reading : ReadResults \cup {"none"}]]
    /\ flight \in [birth : BirthType, consumers : 0..3, publication : BOOLEAN,
                    phase : {"idle", "running", "aborted", "terminal"},
                    dirty : BOOLEAN, aborted : BOOLEAN, result : FlightResults \cup {"none"}]
    /\ history \in [requested : 0..2, document : Docs \cup {"NONE"}, inFlight : SUBSET HistoryRequests,
                     docs : [HistoryRequests -> Docs \cup {"NONE"}],
                     applied : 0..2, appliedDoc : Docs \cup {"NONE"},
                     result : HistoryResults \cup {"none"}, accepted : 0..2]

BornUnderAdmission ==
    flight.birth # NoBirth =>
      /\ flight.birth.id \in Ids
      /\ flight.birth.generation <= pub.minted[flight.birth.id]
      /\ flight.birth.epoch <= wire.observationEpoch
      /\ flight.publication => flight.birth = pub.slot.birth

UnknownIsNotOld ==
    /\ pub.slot.reading = "unknown" => pub.slot.phase # "ready"
    /\ pub.slot.phase = "ready" =>
         pub.slot.reading = "value" /\ SlotAdmitted(pub, wire, pub.slot.birth)

PublicationSlotOwnedBySSE ==
    pub.slot # NoSlot =>
      /\ WireOpen(wire)
      /\ pub.slot.birth.epoch = wire.source
      /\ pub.slot.birth.id \in Ids
      /\ pub.slot.phase = "buffered" => pub.slot.snapshot \in ReadResults
      /\ pub.slot.snapshot \in ReadResults => pub.slot.phase \in {"reading", "buffered"}

GenerationMonotone ==
    /\ wire.source <= wire.observationEpoch
    /\ wire.opening # -1 => wire.opening <= wire.observationEpoch
    /\ pub.slot # NoSlot => pub.slot.birth.generation <= pub.minted[pub.slot.birth.id]

ReleaseMonotone ==
    /\ \A id \in Ids : pub.released[id] <= pub.highWater[id]
    /\ \A id \in Ids : pub.highWater[id] <= pub.minted[id]
    /\ pub.slot # NoSlot => pub.slot.birth.generation > pub.highWater[pub.slot.birth.id]

GapOnDrop ==
    /\ wire.tail.gap = (wire.tail.dropped > 0)
    /\ wire.tail.gap => wire.tail.queued

FlightAbortIffLastLease ==
    /\ RefcountAbortLaw(flight.consumers, flight.phase)
    /\ flight.phase = "running" => flight.consumers > 0 /\ ~flight.aborted
    /\ flight.phase = "aborted" => flight.aborted
    /\ flight.phase = "idle" => flight = NoFlight
    /\ (flight.phase = "terminal") = (flight.result \in FlightResults)
    /\ flight.publication => flight.consumers > 0

NoPinnedTombstonePruned ==
    \A id \in PinnedTombstones(flight) :
        pub.highWater[id] >= flight.birth.generation => pub.released[id] = pub.highWater[id]

NoStaleRefreshOverwrite ==
    /\ history.applied = history.accepted
    /\ history.applied \notin history.inFlight
    /\ (history.applied = 0) = (history.result = "none")
    /\ history.applied > 0 => history.appliedDoc = history.docs[history.applied]

EpochRatchets ==
    /\ BasisRatchets(MkBasis(0, wire.observationEpoch, 0),
                     MkBasis(0, wire'.observationEpoch, 0))
    /\ \A id \in Ids :
        /\ pub'.minted[id] >= pub.minted[id]
        /\ pub'.highWater[id] >= pub.highWater[id]

AdmissionAtBirth ==
    flight.phase = "idle" /\ flight'.phase = "running" /\ flight'.birth # NoBirth =>
      SlotAdmitted(pub, wire, flight'.birth)

UnknownSticky ==
    /\ pub.slot.reading = "unknown"
    /\ pub'.slot.birth = pub.slot.birth
    => pub'.slot.reading = "unknown" \/ Deliver(pub.slot.birth.id,
         pub.slot.birth.generation, pub.slot.birth.epoch, "value")

AbortOnlyOnLastRelease ==
    flight.phase = "running" /\ flight'.phase = "aborted" =>
      flight.consumers = 1 /\ flight'.consumers = 0

TerminalRetained ==
    flight'.phase # "idle" =>
      SettleOnceLaw(IF flight.phase = "terminal" THEN "settled" ELSE "open",
                    IF flight'.phase = "terminal" THEN "settled" ELSE flight'.phase,
                    flight.result, flight'.result)

ValueComesFromDelivery ==
    pub'.slot.reading = "value" /\ pub.slot.reading # "value" =>
      Deliver(pub.slot.birth.id, pub.slot.birth.generation, pub.slot.birth.epoch, "value")

CheckStep ==
    /\ Assert(EpochRatchets, "an epoch, generation, or tombstone decreased")
    /\ Assert(AdmissionAtBirth, "read started outside its admission")
    /\ Assert(UnknownSticky, "unknown was cleared without a valid Value")
    /\ Assert(AbortOnlyOnLastRelease, "flight aborted before its last lease released")
    /\ Assert(TerminalRetained, "a terminal flight lost or changed its verdict")
    /\ Assert(ValueComesFromDelivery, "Value appeared without matching SSE delivery")

=============================================================================
