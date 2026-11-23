---- MODULE ShellReadings ----
EXTENDS KernelBasis, Sequences, FiniteSets

CONSTANTS Mutant, MaxCommits, Cap

Domains == {"Machine", "Inventory", "Places", "Attention", "Threads"}
FromKey == "fromKey"
ToKey == "toKey"
DocumentKeys == {FromKey, ToKey}
EmptyField == [rev |-> 0, text |-> ""]
InitValues ==
    [Machine   |-> "success",
     Inventory |-> [roster |-> {FromKey}, lineage |-> "none"],
     Places    |-> [tabs   |-> {FromKey},
                    fields |-> [k \in DocumentKeys |-> IF k = FromKey
                                 THEN [rev |-> 1, text |-> "parked"] ELSE EmptyField],
                    work   |-> [k \in DocumentKeys |-> IF k = FromKey THEN "old" ELSE ""]],
     Attention |-> [held |-> TRUE, disposition |-> "open"],
     Threads   |-> [target |-> FromKey, archived |-> FALSE]]

Snapshot(values, bases) == [values |-> values, bases |-> bases]
Frame(s, d) == [value |-> s.values[d], basis |-> s.bases[d], vector |-> s.bases]
InitSnapshot == Snapshot(InitValues, [d \in Domains |-> ZeroBasis])
InitCut == [d \in Domains |-> Frame(InitSnapshot, d)]
EmptyQueues == [d \in Domains |-> <<>>]
EmptyBuffer == [d \in Domains |-> {}]
Idle == [phase |-> "idle"]
Finished(result) == [phase |-> result]

\* The journal is the authority for the current postimage and for cut provenance.
\* The installed frames retain their mint snapshot even across later commits.
VARIABLES journal, frames, browser, act
vars == <<journal, frames, browser, act>>
Host == journal[Len(journal)]
OpenKeys == Host.values.Inventory.roster
Room == Len(journal) <= MaxCommits
Ready == browser.sync = "ready"

Init ==
    /\ journal = <<InitSnapshot>>
    /\ frames = InitCut
    /\ browser = [shown |-> InitCut, sync |-> "bootstrap", queues |-> EmptyQueues,
                  pending |-> EmptyBuffer, localDisposition |-> ""]
    /\ act = Idle

------------------------------------------------------------------------
(* Host commit boundary *)

Advance(b, reason) ==
    CASE reason = "incarnation" -> MkBasis(b.inc + 1, 0, 0)
      [] reason = "epoch"       -> MkBasis(b.inc, b.epoch + 1, 0)
      [] OTHER                  -> MkBasis(b.inc, b.epoch, b.rev + 1)

NeedSync(b, reason) ==
    [b EXCEPT !.sync = reason, !.queues = EmptyQueues, !.pending = EmptyBuffer]

Publish(cut, changed, reason) ==
    CASE ~Ready -> browser
      [] reason # "delta" -> NeedSync(browser, reason)
      [] \E d \in changed : Len(browser.queues[d]) = Cap ->
          NeedSync(browser, "overflow")
      [] OTHER ->
          [browser EXCEPT !.queues = [d \in Domains |->
              IF d \in changed THEN Append(@[d], cut[d]) ELSE @[d]]]

Install(s, changed) ==
    [d \in Domains |->
        IF d \notin changed THEN frames[d]
        ELSE IF Mutant = "torn_stamp" /\ d = "Inventory"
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
NoCommit == UNCHANGED <<journal, frames, browser>>

PollMachine ==
    Update([Host.values EXCEPT !.Machine = IF @ = "success" THEN "failure" ELSE "success"])

ArchiveThread ==
    /\ ~Host.values.Threads.archived
    /\ Update([Host.values EXCEPT !.Threads.archived = TRUE, !.Attention.held = FALSE])

SetAside ==
    /\ Host.values.Attention.held
    /\ Host.values.Attention.disposition = "open"
    /\ Update([Host.values EXCEPT !.Attention.disposition = "set-aside"])

Rollover(reason) == Commit(Host.values, reason)

------------------------------------------------------------------------
(* Document lineage and field memory *)

MoveSaveAs(values) ==
    [values EXCEPT !.Places.tabs = (@ \ {FromKey}) \cup {ToKey},
                   !.Places.fields[ToKey] = values.Places.fields[FromKey],
                   !.Places.fields[FromKey] = EmptyField,
                   !.Places.work[ToKey] = values.Places.work[FromKey],
                   !.Places.work[FromKey] = "",
                   !.Threads.target = ToKey]

IngestLineage(kind) ==
    /\ Host.values.Inventory.lineage = "none"
    /\ LET roster == IF kind = "save-as" THEN {ToKey} ELSE OpenKeys \cup {ToKey}
           values == [Host.values EXCEPT !.Inventory = [roster |-> roster, lineage |-> kind]]
       IN Update(IF kind = "save-as" /\ Mutant # "split_lineage"
                 THEN MoveSaveAs(values) ELSE values)

LineageWindow ==
    Host.values.Inventory.lineage = "save-as" /\ Host.values.Threads.target = FromKey

DeliverLineage ==
    /\ Mutant = "split_lineage"
    /\ LineageWindow
    /\ Update(MoveSaveAs(Host.values))

WriteField(key, expected) ==
    /\ Room
    /\ key \in OpenKeys
    /\ LET field == Host.values.Places.fields[key]
       IN IF expected = field.rev \/ Mutant = "blind_cas"
          THEN Update([Host.values EXCEPT !.Places.fields[key] =
                       [rev |-> field.rev + 1, text |-> "edited"]])
          ELSE NoCommit
    /\ UNCHANGED act

HostStep ==
    /\ \/ PollMachine \/ ArchiveThread \/ SetAside
       \/ \E reason \in {"incarnation", "epoch"} : Rollover(reason)
       \/ \E kind \in {"save-as", "detach", "clone"} : IngestLineage(kind)
       \/ DeliverLineage
    /\ UNCHANGED act

------------------------------------------------------------------------
(* Independent FIFO deliveries and full-cut recovery *)

Bases(cut) == [d \in Domains |-> cut[d].basis]
Values(cut) == [d \in Domains |-> cut[d].value]
CutReady(cut) ==
    \A d \in Domains :
        /\ cut[d].basis = cut[d].vector[d]
        /\ \A k \in Domains : BasisLeq(cut[d].vector[k], cut[k].basis)

Dominates(cut, other) == \A d \in Domains : BasisLeq(other[d].basis, cut[d].basis)

Choices(pending) == [d \in Domains |-> pending[d] \cup {browser.shown[d]}]
AvailableCuts(choices) ==
    {[Machine |-> m, Inventory |-> i, Places |-> p, Attention |-> a, Threads |-> t] :
        m \in choices["Machine"], i \in choices["Inventory"], p \in choices["Places"],
        a \in choices["Attention"], t \in choices["Threads"]}

Newest(candidates) ==
    CHOOSE f \in candidates : \A other \in candidates : BasisLeq(other.basis, f.basis)

SelectCut(pending) ==
    LET choices == Choices(pending)
        closed == {cut \in AvailableCuts(choices) :
                     CutReady(cut) /\
                     (Mutant = "equal_vectors" => \A d \in Domains : cut[d].vector = Bases(cut))}
        latest == [d \in Domains |-> Newest(choices[d])]
    IN CASE Mutant = "partial_cut" -> latest
         [] Mutant = "latest_only" -> IF CutReady(latest) THEN latest ELSE browser.shown
         [] closed = {} -> browser.shown
         [] OTHER -> CHOOSE cut \in closed : \A other \in closed : Dominates(cut, other)

CanDeliver(d) == Ready /\ Len(browser.queues[d]) > 0
Incoming(d) == Head(browser.queues[d])
AddFrame(d) == [browser.pending EXCEPT ![d] = @ \cup {Incoming(d)}]

Gap(d) ==
    LET prev == Newest(Choices(browser.pending)[d]).basis
        next == Incoming(d).basis
    IN next # Advance(prev, "delta")

Receive(d) ==
    IF Gap(d) THEN NeedSync(browser, "gap")
    ELSE LET pending == AddFrame(d)
         IN IF Cardinality(pending[d]) > Cap THEN NeedSync(browser, "overflow")
            ELSE LET cut == SelectCut(pending)
                 IN [browser EXCEPT !.queues[d] = Tail(@), !.shown = cut,
                      !.pending = [k \in Domains |->
                          {f \in pending[k] : BasisLt(cut[k].basis, f.basis)}]]

Deliver(d) ==
    /\ CanDeliver(d)
    /\ browser' = Receive(d)
    /\ UNCHANGED <<journal, frames, act>>

LoseHead(d) ==
    \* One missing sequence number with a later frame to let the receiver detect it.
    /\ Ready
    /\ Len(browser.queues[d]) > 1
    /\ browser' = [browser EXCEPT !.queues[d] = Tail(@)]
    /\ UNCHANGED <<journal, frames, act>>

Resync ==
    /\ ~Ready
    /\ ~(Mutant = "stuck_resync" /\ browser.sync = "gap")
    /\ LET cut == CASE Mutant = "mixed_resync" ->
                          [frames EXCEPT !.Inventory = browser.shown.Inventory]
                     [] Mutant = "stale_resync" -> browser.shown
                     [] OTHER -> frames
       IN browser' = [NeedSync(browser, "ready") EXCEPT !.shown = cut]
    /\ UNCHANGED <<journal, frames, act>>

LocalSetAside ==
    /\ Mutant = "local_disposition"
    /\ Ready
    /\ browser.localDisposition = ""
    /\ browser.shown.Attention.value.disposition = "open"
    /\ browser' = [browser EXCEPT !.localDisposition = "set-aside"]
    /\ UNCHANGED <<journal, frames, act>>

------------------------------------------------------------------------
(* Act admission and dispatch *)

ReadDomains == {"Inventory", "Places"}
Declarations ==
    \* Exercise every omission and each otherwise valid declaration with one extra domain.
    (SUBSET ReadDomains) \cup {ReadDomains \cup {d} : d \in Domains \ ReadDomains}

Submit(kind, declared, key) ==
    /\ Ready
    /\ act.phase = "idle"
    /\ key \in browser.shown.Inventory.value.roster
    /\ act' = [phase |-> "submitted", kind |-> kind, key |-> key,
               reads |-> [d \in declared |-> browser.shown[d].basis],
               machineFence |-> IF Mutant = "overcheck" THEN browser.shown.Machine.basis
                                ELSE ZeroBasis]
    /\ NoCommit

Declared == DOMAIN act.reads
ExactReads ==
    /\ Declared = ReadDomains
    /\ \A d \in ReadDomains : act.reads[d] = Host.bases[d]

Guard ==
    /\ \/ Declared = ReadDomains
       \/ Mutant = "allow_missing_read" /\ Declared \subseteq ReadDomains
       \/ Mutant = "allow_extra_read" /\ ReadDomains \subseteq Declared
    /\ \A d \in IF Mutant = "single_rev" THEN {"Inventory"}
                ELSE Declared \cap ReadDomains :
           BasisAdmitted(act.reads[d], Host.bases[d])
    /\ (Mutant # "overcheck" \/ act.machineFence = Host.bases.Machine)

Handle ==
    /\ act.phase = "submitted"
    /\ (act.kind = "native" \/ Room)
    /\ IF act.key \in OpenKeys /\ Guard
       THEN IF act.kind = "native"
            THEN /\ act' = [act EXCEPT !.phase = "admitted"]
                 /\ NoCommit
            ELSE /\ \/ Update([Host.values EXCEPT !.Places.work[act.key] = "staged"])
                    \/ Host.values.Places.work[act.key] = "staged" /\ NoCommit
                 /\ act' = Finished("committed")
       ELSE /\ act' = Finished("refused")
            /\ NoCommit

Dispatch ==
    /\ act.phase = "admitted"
    \* The terminal dispatched outcome stands for the native hand-off.
    /\ act' = IF Mutant = "skip_dispatch_check" \/ (act.key \in OpenKeys /\ Guard)
              THEN Finished("dispatched") ELSE Finished("dispatch-refused")
    /\ NoCommit

Next ==
    \/ HostStep
    \/ (\E d \in Domains : Deliver(d) \/ LoseHead(d))
    \/ Resync \/ LocalSetAside
    \/ (\E k \in OpenKeys, r \in 0..(MaxCommits + 1) : WriteField(k, r))
    \/ (\E kind \in {"native", "stage"}, declared \in Declarations, k \in DocumentKeys :
           Submit(kind, declared, k))
    \/ Handle \/ Dispatch
    \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars
SpecLive == Spec /\ WF_vars(Resync)

------------------------------------------------------------------------
(* Each safety rule has a target mutant in its own configuration. *)

HostCommitStamped ==
    [][journal' # journal =>
       \A d \in Domains :
           IF Host'.bases[d] # Host.bases[d]
           THEN /\ frames'[d].value = Host'.values[d]
                /\ frames'[d].basis = Host'.bases[d]
                /\ frames'[d].vector = Host'.bases
           ELSE frames'[d] = frames[d]]_vars

DisplayClosed == CutReady(browser.shown)

PromotesNewestAvailable ==
    [][\A d \in Domains : (CanDeliver(d) /\ Deliver(d) /\ Ready') =>
        \A cut \in AvailableCuts(Choices(AddFrame(d))) :
            CutReady(cut) => Dominates(browser.shown', cut)]_vars

ExactActAdmission ==
    [][(act.phase = "submitted" /\ act'.phase # "submitted") =>
       ((act'.phase \in {"admitted", "committed"}) <=>
        (act.key \in OpenKeys /\ ExactReads))]_vars

FenceAtDispatch ==
    [][(act.phase = "admitted" /\ act'.phase # "admitted") =>
        ((act'.phase = "dispatched") <=> (act.key \in OpenKeys /\ ExactReads))]_vars

DisplayExisted ==
    browser.sync # "bootstrap" =>
        \E i \in 1..Len(journal) :
            /\ journal[i].bases = Bases(browser.shown)
            /\ journal[i].values = Values(browser.shown)

ResyncFresh ==
    [][(~Ready /\ Ready') =>
        /\ browser.shown' = frames
        /\ Bases(browser.shown') = Host.bases
        /\ Values(browser.shown') = Host.values
        /\ browser.queues' = EmptyQueues
        /\ browser.pending' = EmptyBuffer]_vars

ResyncConverges == (~Ready) ~> Ready

LineageAtomic ==
    [][(Host.values.Inventory.lineage = "none" /\ Host'.values.Inventory.lineage = "save-as") =>
        /\ Host'.values.Inventory.roster = {ToKey}
        /\ Host'.values.Places.tabs = (Host.values.Places.tabs \ {FromKey}) \cup {ToKey}
        /\ Host'.values.Places.fields[ToKey] = Host.values.Places.fields[FromKey]
        /\ Host'.values.Places.fields[FromKey] = EmptyField
        /\ Host'.values.Places.work[ToKey] = Host.values.Places.work[FromKey]
        /\ Host'.values.Places.work[FromKey] = ""
        /\ Host'.values.Threads.target = ToKey]_vars

NoEarlyLineageAdmission ==
    [][(LineageWindow /\ act.phase = "submitted" /\ act.key = ToKey) =>
        act'.phase \notin {"committed", "admitted"}]_vars

LineageDoesNotClobber ==
    [][(LineageWindow /\ Host'.values.Threads.target = ToKey /\
        Host.values.Places.work[ToKey] # "") =>
        Host'.values.Places.work[ToKey] = Host.values.Places.work[ToKey]]_vars

FieldCAS ==
    [][\A k \in OpenKeys, r \in 0..(MaxCommits + 1) :
        WriteField(k, r) =>
            LET before == Host.values.Places.fields[k]
                after == Host'.values.Places.fields[k]
            IN IF r = before.rev
               THEN /\ after.rev = before.rev + 1
                    /\ Host'.values.Places.tabs = Host.values.Places.tabs
                    /\ \A other \in DocumentKeys \ {k} :
                           Host'.values.Places.fields[other] = Host.values.Places.fields[other]
               ELSE journal' = journal]_vars

EffectiveDisposition ==
    IF browser.localDisposition = "" THEN browser.shown.Attention.value.disposition
    ELSE browser.localDisposition

HostOwnsDisposition == EffectiveDisposition = browser.shown.Attention.value.disposition

====
