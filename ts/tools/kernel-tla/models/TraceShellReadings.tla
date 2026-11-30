---- MODULE TraceShellReadings ----
EXTENDS KernelBasis, Sequences, FiniteSets, TLC

CONSTANTS Trace, InventoryPrefix, JsonNull, InitialWindow
\* `window` follows shell-state.ts applyingLineage from its shell-lineage events: "applying"
\* while a Save As store move is pending, "installing" after it commits and until the one shell
\* commit that installs it. InitialWindow is the window the capture was in at its first full
\* delivery, folded from the shell-lineage events before it.
VARIABLES cursor, host, seen, subscribers, valid, window
traceVars == <<cursor, host, seen, subscribers, valid, window>>

LOCAL INSTANCE ShellReadings WITH
    Mutant <- "none", MaxCommits <- 3, Cap <- 2,
    journal <- <<>>, frames <- <<>>, browser <- <<>>, act <- <<>>, nativeOpen <- 0,
    applying <- FALSE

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
InventoryIdentity(frame) ==
    LET outcome == frame.outcome
    IN IF outcome.kind = "success"
       THEN <<outcome.value.documents, outcome.value.saveAs>>
       ELSE <<>>
Roster(cut) ==
    LET identity == InventoryIdentity(cut.Inventory)
    IN IF identity = <<>> THEN <<>> ELSE identity[1]
Documents(cut) == {Roster(cut)[i].key : i \in 1..Len(Roster(cut))}
FieldMemory(cut) == cut.Places.outcome.value.fields
Clients == {Trace[i].subscriber : i \in {j \in 1..Len(Trace) : Trace[j].kind = "shell-delivery"}}
Display(ready, sequence, cut) == [ready |-> ready, sequence |-> sequence, cut |-> cut]
\* shell-lineage.ts moveFields: the source merges into an existing destination by per-field write
\* stamp with a revision bump, or moves whole, and the source is deleted. Stamps are not on the
\* wire, so each field carries the set of values the merge may have kept.
Candidates(memory) ==
    [key \in DOMAIN memory |->
        [revision |-> memory[key].revision,
         value |-> [f \in DOMAIN memory[key].value |-> {memory[key].value[f]}]]]
Union(a, b) ==
    [f \in DOMAIN a \cup DOMAIN b |->
        (IF f \in DOMAIN a THEN a[f] ELSE {}) \cup (IF f \in DOMAIN b THEN b[f] ELSE {})]
RECURSIVE MoveFields(_, _)
MoveFields(prior, events) ==
    IF Len(events) = 0 THEN prior
    ELSE LET event == Head(events)
             from == event.fromKey
             to == event.toKey
             moved == IF to \in DOMAIN prior
                      THEN [revision |-> prior[to].revision + 1,
                            value |-> Union(prior[to].value, prior[from].value)]
                      ELSE prior[from]
             after == IF event.kind = "save-as" /\ from # to /\ from \in DOMAIN prior
                      THEN [key \in (DOMAIN prior \ {from}) \cup {to} |->
                                IF key = to THEN moved ELSE prior[key]]
                      ELSE prior
         IN MoveFields(after, Tail(events))
FieldsFit(memory, candidates) ==
    /\ DOMAIN memory = DOMAIN candidates
    /\ \A key \in DOMAIN memory :
         /\ memory[key].revision = candidates[key].revision
         /\ DOMAIN memory[key].value = DOMAIN candidates[key].value
         /\ \A f \in DOMAIN memory[key].value : memory[key].value[f] \in candidates[key].value[f]

SameLifetime(a, b) ==
    /\ a.kind = "save-as" /\ b.kind = "save-as"
    /\ a.incarnationId = b.incarnationId
    /\ a.toFence.openId = b.fromFence.openId

LineageMatches(events, previous, cut) ==
    /\ (Len(events) > 0 =>
          FieldsFit(FieldMemory(cut), MoveFields(Candidates(FieldMemory(previous)), events)))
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
    /\ window = InitialWindow

BasisMap(raw) == [d \in DOMAIN raw |-> BasisOf(raw[d])]
InventoryIdentityChanged(old, new) ==
    \/ old.basis.inc # new.basis.inc
    \/ old.basis.epoch # new.basis.epoch
    \/ InventoryIdentity(old) # InventoryIdentity(new)
InventoryLow(i) ==
    LET history == InventoryPrefix \o [j \in 1..i |-> seen[j].Inventory]
        changed == {j \in 2..Len(history) : InventoryIdentityChanged(history[j - 1], history[j])}
        last == CHOOSE j \in changed \cup {1} : \A k \in changed : k <= j
    IN history[last].basis
ActReads(kind) ==
    CASE kind \in PlaceKinds -> {}
      [] kind = "select-thread" -> {"Threads"}
      [] kind = "see" -> {"Runs"}
      [] kind = "native" -> {"Inventory"}
      [] kind = "write-fields" -> {"Inventory", "Places"}
      [] OTHER -> {}
ReadRefusal(raw, kind, i) ==
    LET reads == BasisMap(raw)
        current == Vector(seen[i])
    IN IF DOMAIN reads # ActReads(kind) THEN "read-set"
       ELSE IF \E d \in ActReads(kind) :
              IF d = "Inventory"
              THEN ~ (BasisLeq(InventoryLow(i), reads[d]) /\ BasisLeq(reads[d], current[d]))
              ELSE reads[d] # current[d]
            THEN "stale-basis" ELSE ""
TargetRefusal(cut, key, fence) ==
    LET docs == Roster(cut)
        matches == {i \in 1..Len(docs) : docs[i].key = key}
    IN IF matches = {} THEN "closed" ELSE IF Cardinality(matches) > 1 THEN "ambiguous"
       ELSE IF Len(fence) > 0 /\ \E i \in matches : ToString(docs[i].fence) # ToString(fence[1])
            THEN "stale-fence" ELSE ""
RECURSIVE SeeRefusal(_, _, _)
SeeRefusal(items, rows, prior) ==
    IF Len(items) = 0 THEN ""
    ELSE LET item == Head(items)
         IN IF ~\E i \in 1..Len(rows) : rows[i].key = item.id /\ rows[i].revision = item.revision
            THEN "missing"
            ELSE IF /\ item.id \in DOMAIN prior
                    /\ prior[item.id] >= item.revision
                 THEN "stale-revision"
                 ELSE SeeRefusal(Tail(items), rows, (item.id :> item.revision) @@ prior)

Tabs(cut) == cut.Places.outcome.value.places
FirstIndex(indices) ==
    IF indices = {} THEN 0 ELSE CHOOSE j \in indices : \A k \in indices : j <= k
WithId(rows, id) == FirstIndex({j \in 1..Len(rows) : rows[j].id = id})
ExactPlace(a, b) == a.route = b.route /\ a.link = b.link
EnrollIndex(rows, input) ==
    LET index == WithId(rows, input.place.id)
    IN IF index # 0 \/ input.mode = "duplicate" THEN index
       ELSE FirstIndex({j \in 1..Len(rows) : ExactPlace(rows[j], input.place)})

PlaceRefusal(input, cut) ==
    LET rows == Tabs(cut)
    IN CASE input.kind = "enroll-place" ->
            LET j == EnrollIndex(rows, input)
            IN IF j # 0 THEN IF ExactPlace(rows[j], input.place) THEN "" ELSE "stale-basis"
               ELSE IF Len(rows) >= 12 THEN "place-limit" ELSE ""
         [] OTHER ->
            LET j == WithId(rows, input.prior.id)
            IN IF j = 0 THEN IF input.kind = "close-place" THEN "" ELSE "stale-basis"
               ELSE IF rows[j] = input.prior THEN ""
               ELSE IF input.kind = "retarget-place" /\ rows[j].route = input.prior.route /\
                       rows[j].link = input.link
                    THEN "" ELSE "stale-basis"

PlaceMatches(input, result, old, after) ==
    LET rows == Tabs(old)
    IN /\ FieldMemory(after) = FieldMemory(old)
       /\ CASE input.kind = "enroll-place" ->
                 LET j == EnrollIndex(rows, input)
                     saved == IF j = 0 THEN input.place ELSE rows[j]
                 IN /\ result.kind = "place-saved"
                    /\ result.place = saved
                    /\ Tabs(after) = IF j = 0 THEN Append(rows, saved) ELSE rows
            [] input.kind = "retarget-place" ->
                 LET j == WithId(rows, input.prior.id)
                     saved == result.place
                     projected == saved.link # input.link
                 IN /\ result.kind = "place-saved"
                    /\ j # 0
                    /\ saved.id = rows[j].id /\ saved.route = rows[j].route
                    \* URL-level Save As projection is checked in the host lineage tests.
                    /\ (projected => Len(old.Inventory.outcome.value.saveAs) > 0)
                    /\ IF saved.link = rows[j].link THEN saved = rows[j]
                       ELSE rows[j] = input.prior /\ saved.at = input.at
                    /\ Tabs(after) = [rows EXCEPT ![j] = saved]
            [] input.kind = "close-place" ->
                 LET j == WithId(rows, input.prior.id)
                     rest == SelectSeq(rows, LAMBDA row : row.id # input.prior.id)
                     next == IF j = 0 \/ Len(rest) = 0 THEN JsonNull
                             ELSE rest[IF j <= Len(rest) THEN j ELSE Len(rest)]
                 IN /\ result.kind = "place-closed"
                    /\ result.next = next
                    /\ Tabs(after) = rest

ActRefusal(input, cut) ==
    CASE input.kind = "write-fields" ->
           LET target == IF "park" \in DOMAIN input THEN "" ELSE TargetRefusal(cut, input.key, <<>>)
               stored == FieldMemory(cut)
               rev == IF input.key \in DOMAIN stored THEN stored[input.key].revision ELSE 0
           IN IF target # "" THEN target ELSE IF rev # input.expected THEN "stale-revision" ELSE ""
      [] input.kind = "select-thread" ->
           LET rows == cut.Threads.outcome.value.directory
           IN IF input.thread # JsonNull /\ ~\E i \in 1..Len(rows) : rows[i].id = input.thread
              THEN "missing" ELSE ""
      [] input.kind = "see" ->
           LET runs == cut.Runs.outcome.value
           IN SeeRefusal(input.items, runs.rows, runs[input.mark])
      [] input.kind \in PlaceKinds -> PlaceRefusal(input, cut)
      [] OTHER -> "read-set"
ActMatches(event, i) ==
    LET input == event.act
        old == seen[i]
        read == ReadRefusal(input.reads, input.kind, i)
        \* A pending lineage move refuses an otherwise current read.
        target == IF input.kind = "write-fields" THEN TargetRefusal(old, input.key, <<>>) ELSE ""
        pending == IF target # "" THEN target ELSE "stale-basis"
        reason == CASE read # "" -> read
                    [] window = "applying" -> pending
                    [] OTHER -> ActRefusal(input, old)
    IN IF event.result.kind = "refused"
       THEN reason # "" /\ event.result.reason = reason
       ELSE /\ reason = ""
            /\ (input.kind \notin PlaceKinds => event.result.kind = "committed")
            /\ \E j \in i..Len(seen) :
                LET after == seen[j]
                    fields == FieldMemory(after)
                IN /\ Vector(after) = BasisMap(event.result.bases)
                   /\ CASE input.kind = "write-fields" ->
                             /\ input.key \in DOMAIN fields
                             /\ fields[input.key].revision = input.expected + 1
                             /\ fields[input.key].value = input.fields
                        [] input.kind = "select-thread" -> after.Threads.outcome.value.selected = input.thread
                        [] input.kind \in PlaceKinds -> PlaceMatches(input, event.result, old, after)
                        [] input.kind = "see" ->
                             LET prior == old.Runs.outcome.value
                                 runs == after.Runs.outcome.value
                                 marks == [id \in {input.items[k].id : k \in 1..Len(input.items)} |->
                                     input.items[CHOOSE k \in 1..Len(input.items) : input.items[k].id = id].revision]
                                 other == IF input.mark = "seen" THEN "delivered" ELSE "seen"
                             IN /\ runs[input.mark] = marks @@ prior[input.mark]
                                /\ runs[other] = prior[other]
                        [] OTHER -> FALSE

DispatchMatches(event) ==
    LET target == event.fence.target
        read == ReadRefusal(event.fence.reads, "native", Len(seen))
        found == IF read # "" THEN read ELSE TargetRefusal(host, target.key, <<target.fence>>)
        reason == IF found = "" /\ window = "applying" THEN "stale-basis" ELSE found
    IN /\ BasisMap(event.bases) = Vector(host)
       /\ IF event.outcome.kind = "dispatched" THEN reason = ""
          ELSE /\ event.outcome.kind = "refused"
               /\ reason # ""
               /\ event.outcome.reason = reason

Moves(events) == \E i \in 1..Len(events) : events[i].kind = "save-as"
\* A window opens from none, and closes by committing (the next event installs) or aborting.
LineageWindow(event) ==
    IF event.applying THEN "applying"
    ELSE IF event.outcome.kind = "commit" THEN "installing" ELSE "none"
LineageValid(event) ==
    IF event.applying THEN window = "none"
    ELSE /\ window = "applying"
         /\ \/ event.outcome.kind = "commit"
            \/ event.outcome.kind = "abort" /\ event.outcome.reason \in {"move", "unpublished"}

TraceNext ==
    \/ cursor = Len(Trace) /\ UNCHANGED traceVars
    \/ /\ cursor < Len(Trace)
       /\ cursor' = cursor + 1
       /\ LET event == Trace[cursor + 1]
          IN /\ window' = CASE event.kind = "shell-lineage" -> LineageWindow(event)
                             [] window = "installing" -> "none"
                             [] OTHER -> window
             \* "installing" admits only the commit that installs the Save As.
             /\ CASE event.kind = "shell-lineage" ->
                   /\ UNCHANGED <<host, seen, subscribers>>
                   /\ valid' = LineageValid(event)
               [] event.kind = "shell-commit" ->
                   /\ host' = Merge(host, event.transfer)
                   /\ seen' = Append(seen, host')
                   /\ UNCHANGED subscribers
                   /\ valid' = (CutReady(host') /\ CommitFrames(event.transfer, host') /\
                        Vector(host') = BasisMap(event.bases) /\
                        (Moves(event.lineage) <=> window = "installing") /\
                        LineageMatches(event.lineage, host, host'))
               [] event.kind = "shell-delivery" ->
                   /\ UNCHANGED <<host, seen>>
                   /\ LET previous == subscribers[event.subscriber]
                          transfer == event.transfer
                          delta == transfer.kind = "delta"
                          cut == Merge(IF delta THEN previous.cut ELSE <<>>, transfer)
                      IN /\ subscribers' = [subscribers EXCEPT ![event.subscriber] =
                                  Display(TRUE, transfer.sequence, cut)]
                         /\ valid' = (/\ window # "installing"
                                      /\ (delta => previous.ready /\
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
                   /\ valid' = (window # "installing" /\
                                \E i \in 1..Len(seen) : Vector(seen[i]) = BasisMap(event.before)
                                                      /\ ActMatches(event, i))
               [] event.kind = "shell-dispatch" ->
                   /\ UNCHANGED <<host, seen, subscribers>>
                   /\ valid' = (window # "installing" /\ DispatchMatches(event))
               [] OTHER -> /\ UNCHANGED <<host, seen, subscribers>> /\ valid' = FALSE

\* A capture ends with every Save As window closed and installed: an open window is a stranded move.
TraceConforms == valid /\ (cursor = Len(Trace) => window = "none")
====
