--------------------------- MODULE TransitionAdmission ---------------------------
\* The history sequence abstracts the browser's entry tokens in stack order
\* and the host's durable projection for each token. A saved browser address
\* can be stale. Back and Forward activate the projection by token.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS MaxEpoch, Drift
ASSUME MaxEpoch \in Nat /\ MaxEpoch >= 1
ASSUME Drift \in {"none", "stale_roster", "draw_raw", "sole_fallback",
                  "delete_on_retarget", "traversal_restore", "overwrite",
                  "truncation_order", "reseed_claimed", "dedup_push", "dedup_replace", "picker_drops_owned",
                  "skip_inactive_rekey", "copy_on_fork", "skip_first_seed",
                  "carry_across_keys", "stamp_unresolved", "adopt_cold_on_rejection"}
\* Drift = injection points for mutants; "none" is the clean shape.
\* overwrite disables the keyed-retention machinery inside SaveAs.

Keys == {"A", "B", "C"}
NONE == "NONE"
NoPush == <<>>
Nat0 == 0..MaxEpoch
ModelOf(k) == IF k = "B" THEN "B" ELSE "A"
ValidP(v, k) == k \in Keys /\ ModelOf(k) = v
ValidF(v, k) == k \in Keys /\ ModelOf(k) = v
PVals == Keys \cup {"X", NONE}
PVValidFor(k) == IF ModelOf(k) = "A" THEN {"A", "X"} ELSE {"B"}
FVals == Keys \cup {NONE}
Causes == {"retarget", "traversal", "other"}

VARIABLES docs, hist, cursor, nextId, epoch, admKey, admEntry,
          roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus,
          place, workHome, workLive, pend, pLaterA, pushRequest
vars == <<docs, hist, cursor, nextId, epoch, admKey, admEntry,
          roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus,
          place, workHome, workLive, pend, pLaterA, pushRequest>>

Provenance(k, value) == [key |-> k, value |-> value]
EmptyProvenance == Provenance(NONE, NONE)
Slot0 == [plan |-> NONE, focus |-> NONE]
Place0 == [k \in Keys |-> Slot0]
Entry(i, p, pl, f, s) == [id |-> i, pin |-> p, plan |-> pl, focus |-> f,
                          supplied |-> s, key |-> NONE,
                          own |-> EmptyProvenance, ownF |-> EmptyProvenance]
\* The key is the first-claim stamp. Unresolved admission does not assign one.
Claimed(e) == e.key \in Keys
Url == hist[cursor]
Bound == admKey # NONE /\ admEntry = Url.id
ResolveTarget(soleFallback) ==
  IF Url.pin \in docs THEN Url.pin
  ELSE IF Url.pin # NONE THEN
         IF soleFallback /\ Cardinality(docs) = 1
         THEN CHOOSE d \in docs : TRUE ELSE NONE
  ELSE IF Cardinality(docs) = 1 THEN CHOOSE d \in docs : TRUE
  ELSE NONE
Resolved == ResolveTarget(Drift = "sole_fallback")
AdmittedPlan == IF Bound /\ roster = "ready" /\ ValidP(Url.plan, admKey)
                THEN Url.plan ELSE NONE
AdmittedFocus == IF Bound /\ roster = "ready" /\ ValidF(Url.focus, admKey)
                 THEN Url.focus ELSE NONE
\* Park the bytes and their write order together. Focus can only be "A" or
\* absent in the two merge slots, so it needs no order bit.
Parked == <<place, pLaterA>>
Park(snapshot, k, v, fo) ==
  IF Drift = "delete_on_retarget" THEN snapshot
  ELSE <<[snapshot[1] EXCEPT ![k].plan = IF v # NONE THEN v ELSE @,
                            ![k].focus = IF fo # NONE THEN fo ELSE @],
         IF v # NONE /\ k \in {"A", "C"} THEN k = "A" ELSE snapshot[2]>>
FieldHome(e, field, provenance) ==
  IF provenance.value = field /\ provenance.key \in Keys THEN provenance.key
  ELSE e.supplied
PlanHome(e) == FieldHome(e, e.plan, e.own)
FocusHome(e) == FieldHome(e, e.focus, e.ownF)
ParkFields(snapshot, e, parkPlan, parkFocus) ==
  LET pk == PlanHome(e)
      fk == FocusHome(e)
      saved == IF parkPlan /\ pk \in Keys /\ e.plan \in PVValidFor(pk)
               THEN Park(snapshot, pk, e.plan, NONE) ELSE snapshot
  IN IF parkFocus /\ ValidF(e.focus, fk)
     THEN Park(saved, fk, NONE, e.focus) ELSE saved
TypeEntry(e) == e.id \in Nat /\ e.id > 0 /\ e.pin \in Keys \cup {NONE} /\ e.plan \in PVals
  /\ e.focus \in FVals /\ e.supplied \in Keys \cup {NONE}
  /\ e.key \in Keys \cup {NONE}
  /\ e.own \in [key : Keys \cup {NONE}, value : PVals]
  /\ e.ownF \in [key : Keys \cup {NONE}, value : FVals]

Init ==
  /\ docs = {"A"} /\ hist = <<Entry(1, NONE, NONE, NONE, NONE)>>
  /\ cursor = 1 /\ nextId = 2 /\ epoch = 0 /\ admKey = NONE /\ admEntry = 0
  /\ roster = "idle" /\ pendEpoch = -1 /\ staleEpoch = -1
  /\ drawnPlan = NONE /\ drawnFocus = NONE /\ place = Place0
  /\ workHome = NONE /\ workLive = FALSE
  /\ pend = [active |-> FALSE, cause |-> "other"]
  /\ pLaterA = FALSE /\ pushRequest = NoPush
\* Directed scope (rounds 1-2): one entry already carrying plan/focus A.
InitOneEntry ==
  /\ docs = {"A"} /\ hist = <<Entry(1, NONE, "A", "A", NONE)>>
  /\ cursor = 1 /\ nextId = 2 /\ epoch = 0 /\ admKey = NONE /\ admEntry = 0
  /\ roster = "idle" /\ pendEpoch = -1 /\ staleEpoch = -1
  /\ drawnPlan = NONE /\ drawnFocus = NONE /\ place = Place0
  /\ workHome = NONE /\ workLive = FALSE
  /\ pend = [active |-> TRUE, cause |-> "retarget"]
  /\ pLaterA = FALSE /\ pushRequest = NoPush
OneEntry == Len(hist) = 1
\* Bound the stack and number of minted tokens by state, independent of TLC's
\* exploration order. The navigation configs also sample address and open inputs.
TwoEntries == Len(hist) <= 2 /\ nextId <= 4

\* Start from a cold entry or a history with A and C both parked. The parked
\* C write is newer until Back followed by a push or picker parks entry 2.
\* Both an unstamped and a claimed first entry are possible.
InitNavigation ==
  \/ Init
  \/ \E claimed \in BOOLEAN :
       /\ docs = {"A"}
       /\ hist = <<[Entry(1, "A", NONE, NONE, "A") EXCEPT
                       !.key = IF claimed THEN "A" ELSE NONE],
                    [Entry(2, "A", "A", "A", "A") EXCEPT
                       !.key = "A",
                       !.own = Provenance("A", "A"), !.ownF = Provenance("A", "A")]>>
       /\ cursor = 2 /\ nextId = 3 /\ epoch = 0
       /\ admKey = NONE /\ admEntry = 0 /\ roster = "idle"
       /\ pendEpoch = -1 /\ staleEpoch = -1
       /\ drawnPlan = NONE /\ drawnFocus = NONE
       /\ place = [Place0 EXCEPT !["A"] = [plan |-> "A", focus |-> "A"], !["C"].plan = "X"]
       /\ workHome = "A" /\ workLive = FALSE
       /\ pend = [active |-> TRUE, cause |-> "retarget"] /\ pLaterA = FALSE
       /\ pushRequest = NoPush

Navigate(newHist, newCursor, cause) ==
  /\ hist' = newHist /\ cursor' = newCursor /\ admKey' = NONE /\ admEntry' = 0
  /\ roster' = "idle" /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE
  /\ workLive' = FALSE /\ pend' = [active |-> TRUE, cause |-> cause]
  /\ UNCHANGED <<docs, epoch, workHome>>

RECURSIVE ParkForward(_, _)
ParkForward(i, snapshot) ==
  IF i <= cursor THEN snapshot
  ELSE ParkForward(i - 1, ParkFields(snapshot, hist[i], TRUE, TRUE))

TruncateForward ==
  LET saved == ParkForward(Len(hist), Parked) IN
  /\ place' = saved[1]
  /\ pLaterA' = IF Drift = "truncation_order" THEN pLaterA ELSE saved[2]

Picker ==
  \E d \in docs :
    LET move == IF Drift = "picker_drops_owned" /\ d # Url.pin /\ d # Url.key /\ Claimed(Url)
                THEN [Url EXCEPT !.pin = d, !.plan = NONE, !.focus = NONE]
                ELSE [Url EXCEPT !.pin = d]
        kept == Append(SubSeq(hist, 1, cursor - 1), move) IN
    /\ Navigate(kept, cursor, "retarget") /\ nextId' = nextId
    /\ TruncateForward

Address(e) == <<e.pin, e.plan, e.focus>>
AddressDomain == (Keys \cup {NONE}) \X PVals \X FVals
PushAddresses == AddressDomain
NavigationAddresses ==
  IF nextId = 2 THEN {Address(Url), <<NONE, "X", NONE>>} ELSE {Address(Url)}
OpenableKeys == Keys
NavigationKeys == {"A", "C"}

\* The caller submits an address before the router can deduplicate it. Taking
\* the request off the queue is observable even if the stack is unchanged.
RequestPush ==
  /\ pushRequest = NoPush
  /\ pushRequest' \in PushAddresses
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
                 pendEpoch, staleEpoch, drawnPlan, drawnFocus,
                 place, workHome, workLive, pend, pLaterA>>
SettlePush ==
  /\ pushRequest # NoPush
  /\ pushRequest' = NoPush
  /\ LET address == pushRequest
         sameAddress == address = Address(Url)
         e == Entry(nextId, address[1], address[2], address[3], address[1]) IN
     \/ /\ Drift = "dedup_push" /\ sameAddress
        /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
                       pendEpoch, staleEpoch, drawnPlan, drawnFocus,
                       place, workHome, workLive, pend, pLaterA>>
     \/ /\ Drift = "dedup_replace" /\ sameAddress
        /\ LET replacement == [Url EXCEPT !.supplied = address[1],
                                              !.own = EmptyProvenance,
                                              !.ownF = EmptyProvenance]
           IN Navigate([hist EXCEPT ![cursor] = replacement], cursor, "retarget")
        /\ UNCHANGED <<nextId, place, pLaterA>>
     \/ /\ ~(Drift \in {"dedup_push", "dedup_replace"} /\ sameAddress)
        /\ Navigate(Append(SubSeq(hist, 1, cursor), e), cursor + 1, "retarget")
        /\ nextId' = nextId + 1
        /\ TruncateForward

Reload == /\ pend' = [active |-> TRUE, cause |-> "retarget"]
          /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry,
                roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus, place,
                workHome, workLive,
                pLaterA>>
Back == cursor > 1
  /\ Navigate(hist, cursor - 1, "traversal") /\ nextId' = nextId
  /\ place' = place /\ pLaterA' = pLaterA
Forward == cursor < Len(hist)
  /\ Navigate(hist, cursor + 1, "traversal") /\ nextId' = nextId
  /\ place' = place /\ pLaterA' = pLaterA

ResetAdmission(nd) ==
  /\ docs' = nd /\ admKey' = NONE /\ admEntry' = 0 /\ roster' = "idle"
  /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ workLive' = FALSE
  /\ pend' = [active |-> TRUE, cause |-> "retarget"]
Topology(nd) == ResetAdmission(nd) /\ UNCHANGED <<hist, cursor, nextId, epoch>>
KeepStored == UNCHANGED <<place, pLaterA, workHome>>
CloseDoc == \E d \in docs : Topology(docs \ {d}) /\ KeepStored
OpenDoc == \E d \in OpenableKeys \ docs : Topology(docs \cup {d}) /\ KeepStored

\* C represents a fresh destination key in this action. Clone and detach
\* both start a new lifetime. Closing A afterwards is a separate topology step.
FreshC ==
  /\ place["C"] = Slot0 /\ workHome # "C"
  /\ \A i \in 1..Len(hist) :
       "C" \notin {hist[i].pin, hist[i].supplied, hist[i].key,
                    hist[i].own.key, hist[i].ownF.key}
Fork ==
  /\ "A" \in docs /\ "C" \notin docs /\ FreshC
  /\ Topology(docs \cup {"C"})
  /\ IF Drift = "copy_on_fork"
     THEN /\ place' = [place EXCEPT !["C"] = place["A"]]
          /\ workHome' = IF workHome = "A" THEN "C" ELSE workHome
          /\ UNCHANGED pLaterA
     ELSE KeepStored

Restart == \* same DocumentKey(s), fresh Basis. Restart declares its own
           \* cause; it never resets any entry's claimed bit.
  /\ admKey' = NONE /\ admEntry' = 0 /\ roster' = "idle"
  /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ workLive' = FALSE
  /\ pend' = [active |-> TRUE, cause |-> "other"]
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, place, workHome,
       pLaterA>>

\* A fresh token can arrive without an admission stamp. Resolving a key
\* stamps the first claim, with one opportunity to seed missing fields.
\* After that, a retarget may restore only the entry's own parked field at
\* its recorded key. Traversal preserves the claimed entry's address.
Commit ==
  /\ pend.active /\ admKey = NONE /\ epoch < MaxEpoch
  /\ LET k == Resolved IN
     LET firstClaim == ~Claimed(Url) /\ k \in Keys
         retarget == Claimed(Url) /\ k \in Keys /\ k # Url.key
                     /\ pend.cause = "retarget"
         reseed == Drift = "reseed_claimed" /\ Claimed(Url) /\ k \in Keys
                   /\ pend.cause # "traversal"
         traversed == Drift = "traversal_restore" /\ Claimed(Url) /\ k \in Keys
                      /\ pend.cause = "traversal"
         seed == firstClaim /\ Drift # "skip_first_seed"
         fill == IF seed \/ retarget \/ reseed \/ traversed THEN place[k] ELSE Slot0
         canResP == firstClaim \/ (retarget /\ Url.own = Provenance(k, fill.plan))
                    \/ reseed \/ traversed
         canResF == firstClaim \/ (retarget /\ Url.ownF = Provenance(k, fill.focus))
                    \/ reseed \/ traversed
         pk == PlanHome(Url)
         fk == FocusHome(Url)
         partP == k \in Keys /\ pk \in Keys /\ k # pk /\ Url.plan \in PVValidFor(pk)
         partF == k \in Keys /\ k # fk /\ ValidF(Url.focus, fk)
         \* Model membership alone does not transfer a field to a new lifetime.
         carryP == Drift = "carry_across_keys" /\ ValidP(Url.plan, k)
         carryF == Drift = "carry_across_keys" /\ ValidF(Url.focus, k)
         nplan == IF (partP /\ ~carryP) \/ Url.plan = NONE
                  THEN IF canResP THEN fill.plan ELSE NONE ELSE Url.plan
         nfocus == IF (partF /\ ~carryF) \/ Url.focus = NONE
                   THEN IF canResF THEN fill.focus ELSE NONE ELSE Url.focus
         nown == IF ValidP(nplan, k) THEN Provenance(k, nplan) ELSE Url.own
         nownF == IF ValidF(nfocus, k) THEN Provenance(k, nfocus) ELSE Url.ownF
         e2 == [Url EXCEPT !.plan = nplan, !.focus = nfocus,
                 !.key = IF k \in Keys THEN k
                         ELSE IF Drift = "stamp_unresolved" /\ ~Claimed(Url) THEN "A"
                         ELSE Url.key,
                 !.own = nown, !.ownF = nownF]
         parked == ParkFields(Parked, Url, partP, partF) IN
     /\ hist' = [hist EXCEPT ![cursor] = e2]
     /\ place' = parked[1] /\ pLaterA' = parked[2]
     /\ epoch' = epoch + 1
     /\ admKey' = k /\ admEntry' = IF k \in Keys THEN Url.id ELSE 0
     /\ roster' = IF k \in Keys THEN "loading" ELSE "idle"
     /\ pendEpoch' = IF k \in Keys THEN epoch + 1 ELSE -1
     /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
     /\ pend' = [active |-> FALSE, cause |-> "other"]
     /\ UNCHANGED <<docs, cursor, nextId, drawnPlan, drawnFocus, workHome, workLive, pushRequest>>

RosterReady ==
  /\ roster = "loading" /\ Bound
  /\ ((Drift = "stale_roster" /\ staleEpoch \in Nat0 /\ staleEpoch # epoch)
      \/ pendEpoch = epoch)
  /\ LET stale == Drift = "stale_roster" /\ staleEpoch \in Nat0 /\ staleEpoch # epoch
         K == IF stale THEN "A" ELSE admKey
         \* An address without supplied provenance or a matching previous
         \* claim drops rejected bytes. Admission alone does not give them a home.
         badP == ~ValidP(Url.plan, K)
         badF == ~ValidF(Url.focus, K)
         e2 == [Url EXCEPT !.plan = IF badP THEN NONE ELSE Url.plan,
                           !.focus = IF badF THEN NONE ELSE Url.focus]
         nominal == ParkFields(Parked, Url, badP, badF)
         parked == IF Drift = "adopt_cold_on_rejection" /\ badP
                     /\ PlanHome(Url) = NONE /\ Url.plan \in PVValidFor(Url.key)
                   THEN Park(nominal, Url.key, Url.plan, NONE)
                   ELSE nominal IN
     /\ hist' = [hist EXCEPT ![cursor] = e2] /\ roster' = "ready"
     /\ place' = parked[1] /\ pLaterA' = parked[2]
     /\ pendEpoch' = IF stale THEN pendEpoch ELSE -1
  /\ UNCHANGED <<docs, cursor, nextId, epoch, admKey, admEntry,
        staleEpoch, drawnPlan, drawnFocus, workHome, workLive, pend, pushRequest>>

Publish ==
  /\ drawnPlan' = IF Drift = "draw_raw" THEN Url.plan ELSE AdmittedPlan
  /\ drawnFocus' = IF Drift = "draw_raw" THEN Url.focus ELSE AdmittedFocus
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, place, workHome, workLive, pend,
       pLaterA, pushRequest>>

BindWork == Bound /\ roster = "ready"
  /\ workHome' = admKey /\ workLive' = TRUE
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, drawnPlan, drawnFocus, place, pend,
       pLaterA>>

Rekey(x) == IF x = "A" THEN "C" ELSE x
RekeyEntry(e) ==
  [e EXCEPT !.pin = Rekey(e.pin), !.supplied = Rekey(e.supplied), !.key = Rekey(e.key),
            !.own.key = Rekey(e.own.key), !.ownF.key = Rekey(e.ownF.key)]

\* Publish the new key, canonical entry projections, Place and Work together.
SaveAs ==
  /\ docs = {"A"}
  /\ LET pa == place["A"] pc == place["C"]
         winP == IF Drift = "overwrite" THEN pa.plan
                  ELSE IF pa.plan = NONE THEN pc.plan ELSE IF pc.plan = NONE THEN pa.plan
                  ELSE IF pLaterA THEN pa.plan ELSE pc.plan
         winF == IF pc.focus = NONE THEN pa.focus ELSE pc.focus IN
     /\ ResetAdmission({"C"}) /\ UNCHANGED <<cursor, nextId, epoch>>
     /\ hist' = [i \in 1..Len(hist) |->
                    IF Drift = "skip_inactive_rekey" /\ i # cursor THEN hist[i]
                    ELSE RekeyEntry(hist[i])]
     /\ place' = [place EXCEPT !["C"] = [plan |-> winP, focus |-> winF], !["A"] = Slot0]
     /\ pLaterA' = FALSE /\ workHome' = Rekey(workHome)

Discard ==
  /\ hist' = [hist EXCEPT ![cursor].plan = NONE, ![cursor].focus = NONE,
                ![cursor].own = EmptyProvenance, ![cursor].ownF = EmptyProvenance]
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE
  /\ UNCHANGED <<docs, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, place, workHome,
       workLive, pend,
       pLaterA>>
Wait == UNCHANGED vars
LocalNext == Picker \/ Reload \/ Back \/ Forward \/ CloseDoc \/ OpenDoc
             \/ Fork \/ Restart \/ Commit \/ RosterReady \/ Publish \/ BindWork
             \/ SaveAs \/ Discard \/ Wait
Next == \/ pushRequest = NoPush /\ UNCHANGED pushRequest /\ LocalNext
        \/ RequestPush
        \/ SettlePush
NextOne == LocalNext /\ UNCHANGED pushRequest
Spec == InitNavigation /\ [][Next]_vars
SpecOne == InitOneEntry /\ [][NextOne]_vars
LiveSpec == InitOneEntry /\ [][NextOne]_vars /\ WF_vars(Commit)
            /\ WF_vars(RosterReady) /\ WF_vars(Publish)
\* --- invariants (KernelAdmission names) ---------------------------------------
TypeOK == docs \subseteq Keys /\ Len(hist) \in 1..3 /\ cursor \in 1..Len(hist)
  /\ \A i \in 1..Len(hist) :
       /\ TypeEntry(hist[i]) /\ hist[i].id < nextId
       /\ \A j \in (i+1)..Len(hist) : hist[j].id # hist[i].id
  /\ nextId \in Nat /\ nextId >= 2 /\ epoch \in Nat0 /\ admKey \in Keys \cup {NONE}
  /\ admEntry \in Nat /\ roster \in {"idle", "loading", "ready"}
  /\ pendEpoch \in -1..MaxEpoch /\ staleEpoch \in -1..MaxEpoch
  /\ drawnPlan \in PVals /\ drawnFocus \in FVals
  /\ \A k \in Keys : place[k].plan \in PVals /\ place[k].focus \in FVals
  /\ workHome \in Keys \cup {NONE} /\ workLive \in BOOLEAN
  /\ pend.active \in BOOLEAN /\ pend.cause \in Causes
  /\ pLaterA \in BOOLEAN /\ (pushRequest = NoPush \/ pushRequest \in AddressDomain)
SoleResolves == (Url.pin = NONE /\ Cardinality(docs) = 1) => Resolved \in docs
PinAuthorityExact == (Bound /\ Url.pin # NONE) => admKey = Url.pin
NoForeignDraw ==
  (drawnPlan # NONE => Bound /\ roster = "ready" /\ ValidP(drawnPlan, admKey))
  /\ (drawnFocus # NONE => Bound /\ ValidF(drawnFocus, admKey))
DrawSound == (drawnPlan # NONE => drawnPlan = Url.plan /\ Bound /\ roster = "ready")
  /\ (drawnFocus # NONE => drawnFocus = Url.focus /\ Bound)
OneAdmission == (admKey = NONE => roster = "idle" /\ admEntry = 0 /\ pendEpoch = -1)
  /\ (admKey # NONE => admEntry = Url.id)
  /\ ((drawnPlan # NONE \/ drawnFocus # NONE) => Bound)
KeyedRetention ==
  /\ (place["A"].plan # NONE => place["A"].plan \in {"A", "X"})
  /\ (place["B"].plan # NONE => place["B"].plan = "B")
  /\ (place["C"].plan # NONE => place["C"].plan \in {"A", "X"})
WorkSound == workLive => (Bound /\ workHome = admKey /\ roster = "ready")
WorkNotOrphaned ==
  workHome \in Keys => (workHome \in docs \/ ~workLive)
\* An already claimed history entry cannot gain another entry's parked bytes.
TraversalNoGain ==
  [][ (pend.active /\ ~pend'.active /\ pend.cause = "traversal"
        /\ Claimed(Url) /\ admKey' = Url.key)
       => Url'.plan \in {Url.plan, NONE} /\ Url'.focus \in {Url.focus, NONE} ]_vars

NoStaleStep ==
  [][ (roster = "loading" /\ roster' = "ready") => pendEpoch' = -1 ]_vars
DrawStepSound ==
  [][ drawnPlan' # NONE => (Bound' \/ Bound) /\ roster' = "ready"
      /\ drawnPlan' = Url'.plan ]_vars
ClaimedStep ==
  [][ \A i \in 1..Len(hist) :
        (i <= Len(hist') /\ hist[i].id = hist'[i].id /\ Claimed(hist[i]))
          => Claimed(hist'[i]) ]_vars
ExplicitPushCreatesEntry ==
  [][ (pushRequest # NoPush /\ pushRequest' = NoPush)
       => /\ cursor' = cursor + 1 /\ Len(hist') = cursor'
          /\ Url'.id = nextId /\ nextId' = nextId + 1
          /\ Address(Url') = pushRequest
          /\ \A i \in 1..cursor : hist'[i] = hist[i] ]_vars

PickerPreservesFields ==
  [][ (Url'.id = Url.id /\ Url'.pin # Url.pin /\ docs' = docs)
       => /\ Url'.plan = Url.plan /\ Url'.focus = Url.focus
          /\ Url'.own = Url.own /\ Url'.ownF = Url.ownF ]_vars

\* Of the dropped entries that can write an A/C plan, the nearest is parked
\* last. Check its order independently of the fold and the Save As merge.
TruncationParksInOrder ==
  [][ LET dropped == {i \in (cursor+1)..Len(hist) :
                       i > Len(hist') \/ hist[i].id # hist'[i].id}
          writers == {i \in dropped : PlanHome(hist[i]) \in {"A", "C"}
                        /\ hist[i].plan \in PVValidFor(PlanHome(hist[i]))}
      IN writers # {} =>
           LET i == CHOOSE j \in writers : \A k \in writers : j <= k
               k == PlanHome(hist[i])
           IN pLaterA' = (k = "A") /\ place'[k].plan = hist[i].plan ]_vars

EntryKeys(e) == <<e.pin, e.supplied, e.key, e.own.key, e.ownF.key>>
EntryFields(e) == <<e.id, e.plan, e.focus, e.own.value, e.ownF.value>>
EntryRekeyed(before, after) ==
  /\ EntryFields(after) = EntryFields(before)
  /\ \A i \in 1..Len(EntryKeys(before)) :
       EntryKeys(after)[i] = Rekey(EntryKeys(before)[i])

SaveAsWorkConserved == workHome' = Rekey(workHome)
RekeyAtomicStep ==
  [][ (docs = {"A"} /\ docs' = {"C"})
       => /\ SaveAsWorkConserved /\ place'["A"] = Slot0
          /\ Len(hist') = Len(hist) /\ cursor' = cursor
          /\ \A i \in 1..Len(hist) : EntryRekeyed(hist[i], hist'[i])
          /\ (place["A"].plan # NONE =>
               place'["C"].plan = (IF place["C"].plan = NONE \/ pLaterA
                                   THEN place["A"].plan ELSE place["C"].plan))
          /\ (place["A"].focus # NONE => place'["C"].focus = place["A"].focus) ]_vars

ForkStartsEmpty ==
  [][ ("A" \in docs /\ "C" \notin docs /\ docs' = docs \cup {"C"} /\ FreshC)
       => place'["C"] = Slot0 /\ place'["A"] = place["A"]
          /\ workHome' = workHome /\ hist' = hist ]_vars

\* Liveness in the exhaustive one-entry graph.
LoadingSettles ==
  []((Bound /\ roster = "loading") ~> (roster = "ready" \/ ~Bound))
DrawSettles ==
  []((Bound /\ roster = "ready" /\ AdmittedPlan # NONE) ~>
       (drawnPlan # NONE \/ ~Bound \/ Url.plan = NONE))
================================================================================
