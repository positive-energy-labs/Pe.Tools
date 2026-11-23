---- MODULE ShellReadings ----
EXTENDS KernelBasis, Sequences, FiniteSets

CONSTANTS Mutant, MaxCommits, Cap

Domains == {"Machine", "Inventory", "Places", "Attention", "Threads"}
FromKey == "fromKey"
ToKey == "toKey"
MiddleKey == "middleKey"
DocumentKeys == IF Mutant \in {"cold_chain", "skip_first_hop"}
                THEN {FromKey, MiddleKey, ToKey} ELSE {FromKey, ToKey}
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
VARIABLES journal, frames, browser, act, nativeOpen
vars == <<journal, frames, browser, act, nativeOpen>>
Host == journal[Len(journal)]
OpenKeys == Host.values.Inventory.roster
Room == Len(journal) <= MaxCommits
InitialWatermark == InitSnapshot.bases
Ready == browser.sync = "ready"

Init ==
    /\ journal = <<InitSnapshot>>
    /\ frames = InitCut
    /\ browser = [shown |-> InitCut, sync |-> "bootstrap", queues |-> EmptyQueues,
                  pending |-> EmptyBuffer, delivered |-> InitialWatermark, capture |-> InitCut,
                  secondaryDisposition |-> "open"]
    /\ act = Idle
    /\ nativeOpen = 0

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
          /\ browser' = [Publish(cut, changed, reason) EXCEPT
                            !.secondaryDisposition = values.Attention.disposition]

Update(values) == Commit(values, "delta")
NoCommit == UNCHANGED <<journal, frames, browser, nativeOpen>>

PollMachine ==
    Update([Host.values EXCEPT !.Machine = IF @ = "success" THEN "failure" ELSE "success"])

ArchiveThread ==
    /\ ~Host.values.Threads.archived
    /\ Update([Host.values EXCEPT !.Threads.archived = TRUE,
                    !.Attention.held = (Mutant = "stale_projection")])

SetAside ==
    /\ Ready
    /\ Host.values.Attention.held
    /\ browser.shown.Attention.basis = Host.bases.Attention
    /\ Host.values.Attention.disposition = "open"
    /\ IF Mutant = "local_disposition"
       THEN /\ browser.secondaryDisposition = "open"
            /\ browser' = [browser EXCEPT !.secondaryDisposition = "set-aside"]
            /\ UNCHANGED <<journal, frames>>
       ELSE Update([Host.values EXCEPT !.Attention.disposition = "set-aside"])

Rollover(reason) == Commit(Host.values, reason)

------------------------------------------------------------------------
(* Document lineage and field memory *)

MoveSaveAs(values, from, to) ==
    [values EXCEPT !.Places.tabs = IF from \in @ THEN (@ \ {from}) \cup {to} ELSE @,
                   !.Places.fields[to] =
                       IF @ = EmptyField \/ Mutant = "clobber_fields"
                       THEN values.Places.fields[from] ELSE @,
                   !.Places.fields[from] =
                       IF values.Places.fields[to] = EmptyField THEN EmptyField ELSE @,
                   !.Places.work[to] = values.Places.work[from],
                   !.Places.work[from] = "",
                   !.Threads.target = IF @ = from THEN to ELSE @]

IngestLineage(kind) ==
    /\ Host.values.Inventory.lineage = "none"
    /\ LET roster == IF kind = "save-as" THEN {ToKey} ELSE OpenKeys \cup {ToKey}
           values == [Host.values EXCEPT !.Inventory = [roster |-> roster, lineage |-> kind]]
       IN Update(IF kind = "save-as" /\ Mutant # "split_lineage"
                 THEN MoveSaveAs(values, FromKey, ToKey) ELSE values)

\* The cold observer receives the roster at ToKey and two historical hops in its first cut.
\* Its separate scope keeps the transport/state-space checks at their original size.
IngestColdChain ==
    /\ Host.values.Inventory.lineage = "none"
    /\ LET values == [Host.values EXCEPT
                         !.Inventory = [roster |-> {ToKey}, lineage |-> "cold-chain"]]
           first == IF Mutant = "skip_first_hop" THEN values
                    ELSE MoveSaveAs(values, FromKey, MiddleKey)
       IN Update(MoveSaveAs(first, MiddleKey, ToKey))
    /\ UNCHANGED <<act, nativeOpen>>

ColdChainNext == IngestColdChain \/ UNCHANGED vars
ColdChainSpec == Init /\ [][ColdChainNext]_vars

\* A second writer advances a live field, or parks fields as its document closes.
EditFields(key) ==
    /\ Host.values.Inventory.lineage = "none"
    /\ Host.values.Places.fields[key].text # "second"
    /\ Update([Host.values EXCEPT !.Places.fields[key] = [rev |-> @.rev + 1, text |-> "second"]])

HostStep ==
    /\ \/ PollMachine \/ ArchiveThread \/ SetAside
       \/ \E reason \in {"incarnation", "epoch"} : Rollover(reason)
       \/ \E kind \in {"save-as", "detach"} : IngestLineage(kind)
       \/ \E key \in DocumentKeys : EditFields(key)
    /\ UNCHANGED <<act, nativeOpen>>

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
    ELSE LET pending == IF Mutant = "drop_pending"
                        THEN [browser.pending EXCEPT ![d] = {Incoming(d)}]
                        ELSE AddFrame(d)
         IN IF Cardinality(pending[d]) > Cap THEN NeedSync(browser, "overflow")
            ELSE LET cut == SelectCut(pending)
                 IN [browser EXCEPT !.queues[d] = Tail(@), !.shown = cut,
                      !.delivered[d] = Incoming(d).basis,
                      !.pending = [k \in Domains |->
                          {f \in pending[k] : BasisLt(cut[k].basis, f.basis)}]]

Deliver(d) ==
    /\ CanDeliver(d)
    /\ browser' = Receive(d)
    /\ UNCHANGED <<journal, frames, act, nativeOpen>>

LoseHead(d) ==
    /\ Ready
    /\ Len(browser.queues[d]) > 0
    /\ browser' = [browser EXCEPT !.queues[d] = Tail(@)]
    /\ UNCHANGED <<journal, frames, act, nativeOpen>>

\* A periodic host checkpoint also detects tail loss without a subsequent delta.
Probe ==
    /\ Ready
    /\ Mutant # "skip_checkpoint"
    /\ \A d \in Domains : Len(browser.queues[d]) = 0
    /\ Bases(browser.shown) # Host.bases
    /\ browser' = NeedSync(browser, "gap")
    /\ UNCHANGED <<journal, frames, act, nativeOpen>>

BeginSync ==
    /\ ~Ready /\ browser.sync # "in-flight"
    /\ ~(Mutant = "stuck_resync" /\ browser.sync = "gap")
    /\ browser' = [browser EXCEPT !.sync = "in-flight", !.capture = frames]
    /\ UNCHANGED <<journal, frames, act, nativeOpen>>

FinishSync ==
    /\ browser.sync = "in-flight"
    /\ LET captured == browser.capture
           cut == CASE Mutant = "fabricated_resync" ->
                          [captured EXCEPT !.Machine.value = "fabricated"]
                    [] OTHER -> captured
       IN browser' =
           IF Mutant # "stale_resync" /\ Bases(captured) # Host.bases
           THEN [browser EXCEPT !.capture = frames]
           ELSE [NeedSync(browser, "ready") EXCEPT !.shown = cut, !.delivered = Bases(cut)]
    /\ UNCHANGED <<journal, frames, act, nativeOpen>>

------------------------------------------------------------------------
(* Act admission and dispatch *)

ReadDomains == {"Inventory", "Places"}
Declarations ==
    \* Exercise every omission and each otherwise valid declaration with one extra domain.
    (SUBSET ReadDomains) \cup {ReadDomains \cup {d} : d \in Domains \ ReadDomains}

\* Exact ambiguity and DocumentKey resolution belong to DocumentIdentityConsumer.
\* Reopen may reach the native boundary before its next Inventory publication.
NativeFence == [incarnation |-> Host.bases.Inventory.inc, openId |-> nativeOpen,
                keyEpoch |-> IF Host.values.Inventory.lineage = "save-as" THEN 1 ELSE 0]

Reopen ==
    /\ nativeOpen = 0
    /\ act.phase = "admitted"
    /\ nativeOpen' = 1
    /\ UNCHANGED <<journal, frames, browser, act>>

Submit(kind, declared, key, expected) ==
    /\ Ready
    /\ act.phase = "idle"
    /\ act' = [phase |-> "submitted", kind |-> kind, key |-> key, expected |-> expected,
               reads |-> [d \in declared |-> browser.shown[d].basis],
               fence |-> IF kind = "native" THEN NativeFence ELSE [openId |-> 0],
               observed |-> [d \in IF Mutant = "overcheck" /\ kind # "field" THEN {"Machine"} ELSE {} |->
                                      browser.shown[d].basis]]
    /\ NoCommit

Declared == DOMAIN act.reads
ExactReads ==
    /\ Declared = ReadDomains
    /\ \A d \in ReadDomains : act.reads[d] = Host.bases[d]

CheckBasis(a, b) ==
    CASE Mutant = "ignore_epoch" -> a.inc = b.inc /\ a.rev = b.rev
      [] Mutant = "ignore_incarnation" -> a.epoch = b.epoch /\ a.rev = b.rev
      [] OTHER -> BasisAdmitted(a, b)

Guard ==
    /\ \/ Declared = ReadDomains
       \/ Mutant = "allow_missing_read" /\ Declared \subseteq ReadDomains
       \/ Mutant = "allow_extra_read" /\ ReadDomains \subseteq Declared
    /\ \A d \in IF Mutant = "single_rev" THEN {"Inventory"}
                ELSE Declared \cap ReadDomains :
           IF act.kind = "field" THEN act.reads[d] = Host.bases[d]
           ELSE CheckBasis(act.reads[d], Host.bases[d])
    /\ \A d \in DOMAIN act.observed : act.observed[d] = Host.bases[d]

Handle ==
    /\ act.phase = "submitted"
    /\ IF (act.key \in OpenKeys \/ (Mutant = "ignore_closed" /\ act.kind # "field")) /\ Guard /\
          (act.kind # "field" \/ Mutant = "blind_cas" \/
             act.expected = Host.values.Places.fields[act.key].rev)
       THEN CASE act.kind = "native" ->
                   /\ act' = [act EXCEPT !.phase = "admitted"]
                   /\ NoCommit
              [] act.kind = "stage" ->
                   /\ Update([Host.values EXCEPT !.Places.work[act.key] = "staged"])
                   /\ act' = Finished("committed")
                   /\ UNCHANGED nativeOpen
              [] OTHER ->
                   /\ Update([Host.values EXCEPT !.Places.fields[act.key] =
                       [rev |-> @.rev + 1, text |-> "edited"]])
                   /\ act' = Finished("committed")
                   /\ UNCHANGED nativeOpen
       ELSE /\ act' = Finished("refused")
            /\ NoCommit

Dispatch ==
    /\ act.phase = "admitted"
    /\ act' = IF act.key \in OpenKeys /\ (Mutant = "skip_dispatch_check" \/ Guard) /\
                 (Mutant = "ignore_fence" \/ act.fence = NativeFence)
              THEN Finished("dispatched") ELSE Finished("dispatch-refused")
    /\ NoCommit

Next ==
    \/ HostStep
    \/ (\E d \in Domains : Deliver(d) \/ LoseHead(d))
    \/ BeginSync \/ FinishSync \/ Probe \/ Reopen
    \/ (\E declared \in Declarations, k \in DocumentKeys : Submit("native", declared, k, 0))
    \/ (\E k \in DocumentKeys : Submit("stage", ReadDomains, k, 0))
    \/ (\E k \in DocumentKeys :
          \E expected \in {0, browser.shown.Places.value.fields[k].rev} :
              Submit("field", ReadDomains, k, expected))
    \/ Handle \/ Dispatch
    \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars
Drain == BeginSync \/ FinishSync \/ Probe \/ (\E d \in Domains : Deliver(d))
SpecLive == Spec /\ WF_vars(Drain)

\* Old journal postimages are observational evidence. Retain them in the
\* unquotiented check, while this view preserves enabled transitions.
ViewCompact ==
    <<Host, Len(journal), frames,
      [browser EXCEPT !.sync = IF @ \in {"ready", "in-flight"} THEN @ ELSE "resync",
                      !.capture = IF browser.sync = "in-flight" THEN @ ELSE InitCut],
      nativeOpen,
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

PromotesNewestAvailable ==
    Ready => \A i \in 1..Len(journal) :
        (\A d \in Domains : BasisLeq(journal[i].bases[d], browser.delivered[d])) =>
            \A d \in Domains : BasisLeq(journal[i].bases[d], browser.shown[d].basis)

ExactActAdmission ==
    [][(act.phase = "submitted" /\ act.kind # "field" /\ act'.phase # "submitted") =>
       ((act'.phase \in {"admitted", "committed"}) <=>
        (act.key \in OpenKeys /\ ExactReads))]_vars

FenceAtDispatch ==
    [][(act.phase = "admitted" /\ act'.phase # "admitted") =>
        ((act'.phase = "dispatched") <=>
            (act.key \in OpenKeys /\ ExactReads /\ act.fence = NativeFence))]_vars

DisplayExisted ==
    Ready =>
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

ResyncConverges == <>[](Ready /\ Bases(browser.shown) = Host.bases)

ProjectionConsistent ==
    Host.values.Threads.archived => ~Host.values.Attention.held

LineageAtomic ==
    [][(Host.values.Inventory.lineage = "none" /\ Host'.values.Inventory.lineage = "save-as") =>
        /\ Host'.values.Inventory.roster = {ToKey}
        /\ Host'.values.Places.tabs = (Host.values.Places.tabs \ {FromKey}) \cup {ToKey}
        /\ IF Host.values.Places.fields[ToKey] = EmptyField
           THEN /\ Host'.values.Places.fields[ToKey] = Host.values.Places.fields[FromKey]
                /\ Host'.values.Places.fields[FromKey] = EmptyField
           ELSE Host'.values.Places.fields = Host.values.Places.fields
        /\ Host'.values.Places.work[ToKey] = Host.values.Places.work[FromKey]
        /\ Host'.values.Places.work[FromKey] = ""
        /\ Host'.values.Threads.target = ToKey]_vars

ColdLineageAtomic ==
    [][(Host.values.Inventory.lineage = "none" /\ Host'.values.Inventory.lineage = "cold-chain") =>
        /\ Host'.values.Inventory.roster = {ToKey}
        /\ Host'.values.Places.tabs = {ToKey}
        /\ Host'.values.Places.fields[ToKey] = Host.values.Places.fields[FromKey]
        /\ Host'.values.Places.work[ToKey] = Host.values.Places.work[FromKey]
        /\ Host'.values.Threads.target = ToKey
        /\ \A previous \in {FromKey, MiddleKey} :
               /\ Host'.values.Places.fields[previous] = EmptyField
               /\ Host'.values.Places.work[previous] = ""]_vars

FieldCAS ==
    [][(act.phase = "submitted" /\ act.kind = "field" /\ act'.phase # "submitted") =>
       LET before == Host.values.Places.fields[act.key]
           after == Host'.values.Places.fields[act.key]
           valid == ExactReads /\ act.key \in OpenKeys /\ act.expected = before.rev
       IN /\ ((act'.phase = "committed") <=> valid)
          /\ IF valid
             THEN /\ after.rev = before.rev + 1
                  /\ Host'.values.Places.tabs = Host.values.Places.tabs
                  /\ \A other \in DocumentKeys \ {act.key} :
                         Host'.values.Places.fields[other] = Host.values.Places.fields[other]
             ELSE journal' = journal]_vars

HostOwnsDisposition ==
    browser.secondaryDisposition = Host.values.Attention.disposition

====
