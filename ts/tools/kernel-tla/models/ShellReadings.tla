---- MODULE ShellReadings ----
EXTENDS KernelBasis, Sequences, FiniteSets

CONSTANTS Mutant, MaxCommits, Cap

Domains == {"Machine", "Inventory", "Places", "Threads", "Work", "Runs"}
FromKey == "fromKey"
ToKey == "toKey"
DocumentKeys == {FromKey, ToKey}
RunIds == {"run"}
RunRevision == 1
EmptyMarks == [id \in RunIds |-> 0]
InitValues ==
    [Machine   |-> "success",
     Inventory |-> [roster |-> {FromKey}, lineage |-> "none", sample |-> FALSE, open |-> 0],
     \* One Place's document; "" is no Place. Its acts and fields are `PlaceStore.tla`'s.
     Places    |-> [tabs   |-> FromKey,
                    work   |-> [k \in DocumentKeys |-> IF k = FromKey THEN "old" ELSE ""]],
     Work |-> [revision |-> 0],
     Runs |-> [delivered |-> EmptyMarks, seen |-> EmptyMarks],
     Threads   |-> "unchanged"]

Snapshot(values, bases) == [values |-> values, bases |-> bases]
Frame(s, d) == [value |-> s.values[d], basis |-> s.bases[d], vector |-> s.bases]
InitSnapshot == Snapshot(InitValues, [d \in Domains |-> ZeroBasis])
InitCut == [d \in Domains |-> Frame(InitSnapshot, d)]
EmptyQueue == <<>>
Idle == [phase |-> "idle"]
Finished(result) == [phase |-> result]

\* The journal is the authority for the current postimage and for cut provenance.
\* The installed frames retain their mint snapshot even across later commits.
\* `applying` is shell-state.ts applyingLineage: a Save As store move is in flight.
VARIABLES journal, frames, browser, act, nativeOpen, applying
vars == <<journal, frames, browser, act, nativeOpen, applying>>
Host == journal[Len(journal)]
OpenKeys == Host.values.Inventory.roster
InventoryMoved(i) ==
    LET before == journal[i - 1]
        after == journal[i]
        oldBasis == before.bases.Inventory
        newBasis == after.bases.Inventory
    IN \/ before.values.Inventory.roster # after.values.Inventory.roster
       \/ before.values.Inventory.lineage # after.values.Inventory.lineage
       \/ before.values.Inventory.open # after.values.Inventory.open
       \/ oldBasis.inc # newBasis.inc
       \/ oldBasis.epoch # newBasis.epoch

InventoryFloor ==
    journal[CHOOSE i \in 1..Len(journal) :
        /\ (i = 1 \/ InventoryMoved(i))
        /\ ~\E j \in (i + 1)..Len(journal) : InventoryMoved(j)].bases.Inventory

Room == Len(journal) <= MaxCommits
Ready == browser.sync = "ready"

Init ==
    /\ journal = <<InitSnapshot>>
    /\ frames = InitCut
    /\ browser = [shown |-> InitCut, sync |-> "bootstrap", queue |-> EmptyQueue,
                  sequence |-> 0, capture |-> InitCut]
    /\ act = Idle
    /\ nativeOpen = 0
    /\ applying = FALSE

------------------------------------------------------------------------
(* Host commit boundary *)

Advance(b, reason) ==
    CASE reason = "incarnation" -> MkBasis(b.inc + 1, 0, 0)
      [] reason = "epoch"       -> MkBasis(b.inc, b.epoch + 1, 0)
      [] OTHER                  -> MkBasis(b.inc, b.epoch, b.rev + 1)

NeedSync(b, reason) ==
    [b EXCEPT !.sync = reason, !.queue = EmptyQueue]

Publish(cut, changed, reason) ==
    CASE ~Ready -> browser
      [] reason # "delta" -> NeedSync(browser, reason)
      [] Len(browser.queue) = Cap -> NeedSync(browser, "overflow")
      [] OTHER -> [browser EXCEPT !.queue =
          Append(@, [cut |-> cut, changed |-> changed, sequence |-> Len(journal)])]

Install(s, changed) ==
    [d \in Domains |->
        IF d \notin changed THEN frames[d]
        ELSE IF Mutant = "torn_stamp" /\ d = "Inventory" /\ Len(journal) > 1
             THEN [Frame(s, d) EXCEPT !.vector = [Host.bases EXCEPT ![d] = s.bases[d]]]
             ELSE Frame(s, d)]

Commit(values, reason) ==
    /\ Room
    /\ LET changed == {d \in Domains : reason # "delta" \/ values[d] # Host.values[d]}
           bases == [d \in Domains |-> IF d \in changed
                                      THEN Advance(Host.bases[d], reason)
                                      ELSE Host.bases[d]]
           post == Snapshot(values, bases)
           cut == Install(post, changed)
       IN /\ changed # {}
          /\ journal' = Append(journal, post)
          /\ frames' = cut
          /\ browser' = Publish(cut, changed, reason)

Update(values) == Commit(values, "delta")
NoCommit == UNCHANGED <<journal, frames, browser, nativeOpen, applying>>

\* update() and project() commit even while a Save As move is pending.
PollMachine ==
    Update([Host.values EXCEPT !.Machine = IF @ = "success" THEN "failure" ELSE "success"])

SampleInventory == Update([Host.values EXCEPT !.Inventory.sample = ~@])

\* A reopen reaches the published roster on the next Inventory commit.
PublishOpen ==
    /\ ~applying
    /\ Host.values.Inventory.open # nativeOpen
    /\ Update([Host.values EXCEPT !.Inventory.open = nativeOpen])

Unread(runs, id) == runs.seen[id] < RunRevision
Due(runs, id) == runs.delivered[id] < RunRevision /\ Unread(runs, id)

See(mark, id) ==
    /\ ~applying
    /\ Ready
    /\ browser.shown.Runs.basis = Host.bases.Runs
    /\ IF mark = "delivered" THEN Due(Host.values.Runs, id) ELSE Unread(Host.values.Runs, id)
    /\ LET next == [Host.values EXCEPT !.Runs[mark][id] = RunRevision]
       IN Update(IF Mutant = "delivery_marks_seen" /\ mark = "delivered"
                 THEN [next EXCEPT !.Runs.seen[id] = RunRevision]
                 ELSE next)

DeliveryKeepsUnread ==
    [] [Host'.values.Runs.delivered # Host.values.Runs.delivered =>
            Host'.values.Runs.seen = Host.values.Runs.seen]_vars

Rollover(reason) == ~applying /\ Commit(Host.values, reason)

------------------------------------------------------------------------
(* Document lineage *)

\* A Save As renames the Place's document column and moves Work; nothing is kept per document.
MoveSaveAs(values, from, to) ==
    [values EXCEPT !.Places.tabs = IF @ = from THEN to ELSE @,
                   !.Places.work[to] = values.Places.work[from],
                   !.Places.work[from] = ""]

\* ingest() with a Save As: the store move runs, then one commit publishes the move.
BeginLineage ==
    /\ ~applying /\ Room
    /\ Host.values.Inventory.lineage = "none"
    /\ applying' = TRUE
    /\ UNCHANGED <<journal, frames, browser, nativeOpen>>

\* The store move refuses or throws: nothing commits and Work stays where it was.
AbortLineage ==
    /\ applying
    /\ applying' = FALSE
    /\ UNCHANGED <<journal, frames, browser, nativeOpen>>

InstallLineage ==
    /\ applying
    /\ LET values == [Host.values EXCEPT !.Inventory.roster = {ToKey},
                                          !.Inventory.lineage = "save-as"]
       IN Update(IF Mutant = "split_lineage" THEN values ELSE MoveSaveAs(values, FromKey, ToKey))
    /\ applying' = FALSE

Detach ==
    /\ ~applying
    /\ Host.values.Inventory.lineage = "none"
    /\ Update([Host.values EXCEPT !.Inventory.roster = OpenKeys \cup {ToKey},
                                  !.Inventory.lineage = "detach"])

\* Another window opens or closes the Place: a second Places writer (`PlaceStore.tla` owns how).
OtherWindow ==
    /\ ~applying
    /\ Update([Host.values EXCEPT !.Places.tabs = IF @ = "" THEN CHOOSE k \in OpenKeys : TRUE
                                                 ELSE ""])

HostStep ==
    /\ \/ /\ \/ PollMachine \/ SampleInventory \/ PublishOpen \/ Detach
             \/ \E mark \in {"delivered", "seen"}, id \in RunIds : See(mark, id)
             \/ \E reason \in {"incarnation", "epoch"} : Rollover(reason)
             \/ OtherWindow
          /\ UNCHANGED applying
       \/ BeginLineage \/ AbortLineage \/ InstallLineage
    /\ UNCHANGED <<act, nativeOpen>>

------------------------------------------------------------------------
(* Ordered commit deliveries and full-cut recovery *)

Bases(cut) == [d \in Domains |-> cut[d].basis]
Values(cut) == [d \in Domains |-> cut[d].value]
CutReady(cut) ==
    \A d \in Domains :
        /\ cut[d].basis = cut[d].vector[d]
        /\ \A k \in Domains : BasisLeq(cut[d].vector[k], cut[k].basis)

CanDeliver == Ready /\ Len(browser.queue) > 0
Incoming == Head(browser.queue)

Receive ==
    LET supplied == IF Mutant = "partial_cut" /\ Cardinality(Incoming.changed) > 1
                    THEN {CHOOSE d \in Incoming.changed : TRUE}
                    ELSE Incoming.changed
        cut == [d \in Domains |-> IF d \in supplied THEN Incoming.cut[d] ELSE browser.shown[d]]
        valid == /\ Incoming.sequence = browser.sequence + 1
                 /\ CutReady(cut)
                 /\ \A d \in supplied :
                      /\ cut[d].basis = Advance(browser.shown[d].basis, "delta")
                      /\ cut[d].vector = Bases(cut)
    IN IF valid \/ (Mutant = "partial_cut" /\ Incoming.sequence = browser.sequence + 1)
       THEN [browser EXCEPT !.queue = Tail(@), !.shown = cut, !.sequence = Incoming.sequence]
       ELSE NeedSync(browser, "gap")

Deliver ==
    /\ CanDeliver
    /\ browser' = Receive
    /\ UNCHANGED <<journal, frames, act, nativeOpen, applying>>

LoseHead ==
    /\ CanDeliver
    /\ browser' = [browser EXCEPT !.queue = Tail(@)]
    /\ UNCHANGED <<journal, frames, act, nativeOpen, applying>>

\* A periodic host checkpoint also detects tail loss without a subsequent delta.
Probe ==
    /\ Ready
    /\ Mutant # "skip_checkpoint"
    /\ Len(browser.queue) = 0
    /\ Bases(browser.shown) # Host.bases
    /\ browser' = NeedSync(browser, "gap")
    /\ UNCHANGED <<journal, frames, act, nativeOpen, applying>>

BeginSync ==
    /\ ~Ready /\ browser.sync # "in-flight"
    /\ ~(Mutant = "stuck_resync" /\ browser.sync = "gap")
    /\ browser' = [browser EXCEPT !.sync = "in-flight", !.capture = frames]
    /\ UNCHANGED <<journal, frames, act, nativeOpen, applying>>

FinishSync ==
    /\ browser.sync = "in-flight"
    /\ browser' =
           IF Bases(browser.capture) # Host.bases
           THEN [browser EXCEPT !.capture = frames]
           ELSE [NeedSync(browser, "ready") EXCEPT !.shown = browser.capture,
                                                   !.sequence = Len(journal) - 1]
    /\ UNCHANGED <<journal, frames, act, nativeOpen, applying>>

------------------------------------------------------------------------
(* Act admission and dispatch *)

\* packages/agent-contracts/src/shell-state.ts shellActReads. A native send reads Inventory only.
Required(kind) ==
    CASE kind = "native" -> {"Inventory"}
      [] OTHER -> {"Inventory", "Places"}

\* Exact ambiguity and DocumentKey resolution belong to DocumentIdentityConsumer.
\* The live open (dispatch.ts beforeWrite) can lead the roster the shell has published.
LiveFence == [incarnation |-> Host.bases.Inventory.inc, openId |-> nativeOpen,
              keyEpoch |-> IF Host.values.Inventory.lineage = "save-as" THEN 1 ELSE 0]
PublishedFence == [LiveFence EXCEPT !.openId = Host.values.Inventory.open]

\* Revit reopens the document once, before or after a native send is captured.
Reopen ==
    /\ nativeOpen = 0
    /\ nativeOpen' = 1
    /\ UNCHANGED <<journal, frames, browser, act, applying>>

\* A browser act carries the reads it was shown.
Submit(kind, key, expected) ==
    /\ Ready
    /\ act.phase = "idle"
    /\ act' = [phase |-> "submitted", kind |-> kind, key |-> key, expected |-> expected,
               reads |-> [d \in Required(kind) |-> browser.shown[d].basis],
               fence |-> [openId |-> 0],
               observed |-> [d \in IF Mutant = "overcheck" THEN {"Machine"} ELSE {} |->
                                      browser.shown[d].basis]]
    /\ NoCommit

\* captureDispatch: a native send captures the host's own bases and the live fence.
Capture(key) ==
    /\ act.phase = "idle"
    /\ act' = [phase |-> "admitted", kind |-> "native", key |-> key, expected |-> 0,
               reads |-> [d \in Required("native") |-> Host.bases[d]],
               fence |-> LiveFence, observed |-> [d \in {} |-> d]]
    /\ NoCommit

Declared == DOMAIN act.reads
\* Check each identity move independently of the guard's last-move floor.
ExactReads ==
    /\ Declared = Required(act.kind)
    /\ "Places" \in Declared => act.reads.Places = Host.bases.Places
    /\ "Inventory" \in Declared =>
           /\ BasisLeq(act.reads.Inventory, Host.bases.Inventory)
           /\ \A i \in 2..Len(journal) :
                  InventoryMoved(i) => BasisLeq(journal[i].bases.Inventory, act.reads.Inventory)

CheckBasis(a, b) ==
    CASE Mutant = "ignore_epoch" -> a.inc = b.inc /\ a.rev = b.rev
      [] Mutant = "ignore_incarnation" -> a.epoch = b.epoch /\ a.rev = b.rev
      [] OTHER -> BasisAdmitted(a, b)

Guard ==
    /\ Declared = Required(act.kind)
    /\ \A d \in IF Mutant = "single_rev" THEN Declared \cap {"Inventory"} ELSE Declared :
           IF d = "Inventory" /\ Mutant \notin {"ignore_epoch", "ignore_incarnation"}
           THEN LET current == Host.bases.Inventory
                    floor == IF Mutant = "ignore_inventory_floor"
                             THEN MkBasis(current.inc, current.epoch, 0) ELSE InventoryFloor
                IN /\ BasisLeq(floor, act.reads[d])
                   /\ BasisLeq(act.reads[d], current)
           ELSE CheckBasis(act.reads[d], Host.bases[d])
    /\ \A d \in DOMAIN act.observed : act.observed[d] = Host.bases[d]

\* A pending Save As refuses every act (shell-state.ts apply).
Handle ==
    /\ act.phase = "submitted"
    /\ IF /\ ~applying \/ Mutant = "act_during_lineage"
          /\ act.key \in OpenKeys \/ Mutant = "ignore_closed"
          /\ Guard
       THEN /\ Update([Host.values EXCEPT !.Places.work[act.key] = "staged"])
            /\ act' = Finished("committed")
            /\ UNCHANGED <<nativeOpen, applying>>
       ELSE /\ act' = Finished("refused")
            /\ NoCommit

\* shell-state.ts dispatch checks the published fence; dispatch.ts beforeWrite the live one.
Dispatch ==
    /\ act.phase = "admitted"
    /\ act' = IF /\ act.key \in OpenKeys
                 /\ Mutant = "skip_dispatch_check" \/ Guard
                 /\ ~applying \/ Mutant = "dispatch_during_lineage"
                 /\ Mutant = "ignore_fence" \/ act.fence = PublishedFence
                 /\ Mutant = "skip_live_fence" \/ act.fence = LiveFence
              THEN Finished("dispatched") ELSE Finished("dispatch-refused")
    /\ NoCommit

Next ==
    \/ HostStep
    \/ Deliver \/ LoseHead
    \/ BeginSync \/ FinishSync \/ Probe \/ Reopen
    \/ \E k \in DocumentKeys : Capture(k)
    \/ \E k \in DocumentKeys : Submit("stage", k, 0)
    \/ Handle \/ Dispatch
    \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars
Drain == BeginSync \/ FinishSync \/ Probe \/ Deliver
SpecLive == Spec /\ WF_vars(Drain)

\* Old journal postimages are observational evidence. Retain them in the
\* unquotiented check, while this view preserves enabled transitions.
ViewCompact ==
    <<Host, Len(journal), InventoryFloor, frames,
      [browser EXCEPT !.sync = IF @ \in {"ready", "in-flight"} THEN @ ELSE "resync",
                      !.capture = IF browser.sync = "in-flight" THEN @ ELSE InitCut],
      nativeOpen, applying,
      IF act.phase \in {"committed", "refused", "dispatched", "dispatch-refused"}
      THEN Finished("done") ELSE act>>

------------------------------------------------------------------------
(* Each safety rule has a target mutant in its own configuration. *)

HostCommitStamped ==
    \A d \in Domains :
        LET installed == frames[d]
            birth == CHOOSE i \in 1..Len(journal) : journal[i].bases[d] = Host.bases[d] /\
                           (i = 1 \/ journal[i - 1].bases[d] # Host.bases[d])
        IN /\ installed.basis = Host.bases[d]
           /\ installed.value = journal[birth].values[d]
           /\ installed.vector = journal[birth].bases

DisplayClosed == CutReady(browser.shown)

\* Browser acts commit only on exact reads of an open key, never during a pending Save As.
ExactActAdmission ==
    [][(act.phase = "submitted" /\ act'.phase # "submitted") =>
       ((act'.phase = "committed") <=> (~applying /\ act.key \in OpenKeys /\ ExactReads))]_vars

\* A native send leaves only on exact host reads, the live open, and the published roster.
FenceAtDispatch ==
    [][(act.phase = "admitted" /\ act'.phase # "admitted") =>
        ((act'.phase = "dispatched") <=>
            (/\ ~applying /\ act.key \in OpenKeys /\ ExactReads
             /\ act.fence = LiveFence /\ act.fence = PublishedFence))]_vars

DisplayExisted ==
    Ready =>
        \E i \in 1..Len(journal) :
            /\ journal[i].bases = Bases(browser.shown)
            /\ journal[i].values = Values(browser.shown)

ResyncConverges == <>[](Ready /\ Bases(browser.shown) = Host.bases)

LineageAtomic ==
    [][(Host.values.Inventory.lineage = "none" /\ Host'.values.Inventory.lineage = "save-as") =>
        /\ Host'.values.Inventory.roster = {ToKey}
        /\ Host'.values.Places.tabs =
               IF Host.values.Places.tabs = FromKey THEN ToKey ELSE Host.values.Places.tabs
        /\ Host'.values.Places.work[ToKey] = Host.values.Places.work[FromKey]
        /\ Host'.values.Places.work[FromKey] = ""]_vars

====
