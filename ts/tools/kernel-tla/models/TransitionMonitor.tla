---- MODULE TransitionMonitor ----
\* Admission witnesses stay here. Neither admissions nor parks read them.
EXTENDS TransitionAdmission
VARIABLES wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
          wantedClaimed, carriedX, rejP, rejF, rekeyedEntries
ghosts == <<wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
            wantedClaimed, carriedX, rejP, rejF, rekeyedEntries>>
mvars == <<vars, ghosts>>

WatchedHome(entry) ==
  IF entry.own.key \in Keys /\ entry.plan = entry.own.value
  THEN entry.own.key
  ELSE IF entry.ownF.key \in Keys /\ entry.focus = entry.ownF.value
  THEN entry.ownF.key
  ELSE IF Claimed(entry) THEN entry.key ELSE entry.supplied

MInit == wantedKind = "none" /\ wantedPin = Url.pin
  /\ wantedKey = WatchedHome(Url)
  /\ wantedPlan = Url.plan /\ wantedFocus = Url.focus /\ wantedClaimed = Claimed(Url)
  /\ carriedX = FALSE /\ rejP = FALSE /\ rejF = FALSE /\ rekeyedEntries = {}

NavGhost(kind, entry) ==
  /\ wantedKind' = kind /\ wantedPin' = entry.pin
  /\ wantedPlan' = entry.plan
  /\ wantedFocus' = entry.focus
  /\ wantedClaimed' = Claimed(entry)
  /\ rejP' = FALSE /\ rejF' = FALSE
  /\ wantedKey' = WatchedHome(entry)
Other == Reload \/ CloseDoc \/ OpenDoc \/ Fork \/ Restart \/ Publish
         \/ BindWork \/ Wait

SameGhosts ==
  /\ wantedKind' = wantedKind /\ wantedKey' = wantedKey
  /\ wantedPin' = wantedPin /\ wantedPlan' = wantedPlan
  /\ wantedFocus' = wantedFocus /\ wantedClaimed' = wantedClaimed
  /\ carriedX' = carriedX /\ rejP' = rejP /\ rejF' = rejF
CommitGhost ==
  LET kk == Resolved
      oo == IF Url.supplied \in Keys THEN Url.supplied ELSE Url.key IN
  /\ wantedKey' = (IF ~Claimed(Url) /\ kk \in Keys THEN kk
                   ELSE IF Url.plan # NONE \/ Url.focus # NONE THEN WatchedHome(Url)
                   ELSE wantedKey)
  /\ wantedPlan' = IF ~Claimed(Url) THEN Url'.plan ELSE wantedPlan
  /\ wantedFocus' = IF ~Claimed(Url) THEN Url'.focus ELSE wantedFocus
  /\ carriedX' = (IF kk \in Keys /\ oo \in Keys /\ oo # kk /\ Url.plan = "X"
                  THEN TRUE ELSE carriedX)
  /\ wantedKind' = wantedKind /\ wantedPin' = wantedPin
  /\ wantedClaimed' = wantedClaimed /\ rejP' = rejP /\ rejF' = rejF
RosterGhost ==
  /\ rejP' = (IF Url.plan # NONE /\ (admKey \in Keys) /\ ~ValidP(Url.plan, admKey)
              THEN TRUE ELSE rejP)
  /\ rejF' = (IF Url.focus # NONE /\ (admKey \in Keys) /\ ~ValidF(Url.focus, admKey)
              THEN TRUE ELSE rejF)
  /\ wantedKind' = wantedKind /\ wantedKey' = wantedKey
  /\ wantedPin' = wantedPin /\ wantedPlan' = wantedPlan
  /\ wantedFocus' = wantedFocus /\ wantedClaimed' = wantedClaimed
  /\ carriedX' = carriedX
SaveAsGhost ==
  /\ wantedKey' = Rekey(wantedKey) /\ wantedPin' = Rekey(wantedPin)
  /\ wantedKind' = IF wantedKind \in {"picker", "discard"} THEN wantedKind ELSE "saveas"
  /\ carriedX' = (IF Url.plan = "X" /\ (Url.supplied \in {"A", "C"} \/ Url.key \in {"A", "C"})
                  THEN TRUE ELSE carriedX)
  /\ wantedPlan' = wantedPlan /\ wantedFocus' = wantedFocus
  /\ wantedClaimed' = wantedClaimed /\ rejP' = rejP /\ rejF' = rejF
DiscardGhost ==
  /\ wantedKind' = "discard" /\ carriedX' = FALSE
  /\ wantedKey' = wantedKey /\ wantedPin' = wantedPin
  /\ wantedPlan' = wantedPlan /\ wantedFocus' = wantedFocus
  /\ wantedClaimed' = wantedClaimed /\ rejP' = rejP /\ rejF' = rejF

WithoutActive(entries) == {e \in entries : e.id # Url.id}
RetainedRekeys ==
  LET ids == {hist'[i].id : i \in 1..Len(hist')}
  IN {e \in rekeyedEntries : e.id \in ids}
RekeyExpectations ==
  LET inactive == {i \in 1..Len(hist) :
                     i # cursor /\ (hist[i].pin = "A" \/
                       (hist[i].pin = NONE /\ hist[i].key = "A"))}
  IN {[id |-> hist[i].id, pinned |-> hist[i].pin = "A",
       plan |-> hist[i].plan, focus |-> hist[i].focus] : i \in inactive}

MLocalNext ==
  \/ Picker /\ NavGhost("picker", Url') /\ carriedX' = FALSE
     /\ rekeyedEntries' = WithoutActive(RetainedRekeys)
  \/ Back /\ NavGhost("back", hist[cursor - 1]) /\ carriedX' = carriedX
     /\ UNCHANGED rekeyedEntries
  \/ Forward /\ NavGhost("forward", hist[cursor + 1]) /\ carriedX' = carriedX
     /\ UNCHANGED rekeyedEntries
  \/ SaveAs /\ SaveAsGhost
     /\ rekeyedEntries' = rekeyedEntries \cup RekeyExpectations
  \/ (\/ Commit /\ CommitGhost
      \/ Discard /\ DiscardGhost)
     /\ rekeyedEntries' = WithoutActive(rekeyedEntries)
  \/ (\/ RosterReady /\ RosterGhost
      \/ Other /\ SameGhosts)
     /\ UNCHANGED rekeyedEntries

MNext == \/ pushRequest = NoPush /\ UNCHANGED pushRequest /\ MLocalNext
         \/ RequestPush /\ SameGhosts /\ UNCHANGED rekeyedEntries
         \/ SettlePush /\ NavGhost("link", Url') /\ carriedX' = carriedX
            /\ rekeyedEntries' = RetainedRekeys
MSpec == InitNavigation /\ MInit /\ [][MNext]_mvars
MSpecOne == InitOneEntry /\ MInit /\ [][MLocalNext /\ UNCHANGED pushRequest]_mvars

HeldP == (Url.plan = wantedPlan) \/ (rejP /\ Url.plan = NONE)
         \/ (wantedKey \in Keys /\ place[wantedKey].plan = wantedPlan)
         \/ drawnPlan = wantedPlan
HeldF == (Url.focus = wantedFocus) \/ (rejF /\ Url.focus = NONE)
         \/ (wantedKey \in Keys /\ place[wantedKey].focus = wantedFocus)
         \/ drawnFocus = wantedFocus
Recoverable ==
  (~(wantedKind \in {"picker", "discard"}) /\ Bound
    /\ ValidP(wantedPlan, wantedKey) /\ wantedKey = admKey => HeldP)
  /\ (~(wantedKind \in {"picker", "discard"}) /\ Bound
    /\ ValidF(wantedFocus, wantedKey) /\ wantedKey = admKey => HeldF)
LossOnlyByLaw ==
  [][ (roster = "loading" /\ roster' = "ready") =>
       /\ (Url.plan # NONE /\ Url'.plan = NONE /\ PlanHome(Url) = NONE
           => \A k \in Keys : place'[k].plan = place[k].plan)
       /\ (Url.focus # NONE /\ Url'.focus = NONE /\ FocusHome(Url) = NONE
           => \A k \in Keys : place'[k].focus = place[k].focus) ]_mvars
LossStep ==
  [][ ((pend.active /\ ~pend'.active) \/ (roster = "loading" /\ roster' = "ready"))
       => LET pk == PlanHome(Url)
              fk == FocusHome(Url) IN
          /\ (pk \in Keys /\ Url.plan \in PVValidFor(pk) /\ Url'.plan # Url.plan
              => place'[pk].plan = Url.plan)
          /\ (ValidF(Url.focus, fk) /\ Url'.focus # Url.focus
              => place'[fk].focus = Url.focus) ]_mvars
NoLossWhileLoading ==
  (roster = "loading" /\ ~(wantedKind \in {"picker", "discard"}) /\ Bound
    /\ ValidP(wantedPlan, wantedKey) /\ wantedKey = admKey => HeldP)
HistoryExact ==
  (Url.plan = wantedPlan \/ (rejP /\ Url.plan = NONE)
    \/ (\E kk \in Keys : place[kk].plan = wantedPlan))
  /\ (Url.focus = wantedFocus \/ (rejF /\ Url.focus = NONE)
    \/ (\E kk \in Keys : place[kk].focus = wantedFocus))
HistoryFaithful ==
  wantedKind \in {"back", "forward"} =>
    Url.pin = wantedPin /\ (Bound => HistoryExact)
TraversalExact ==
  (wantedKind \in {"back", "forward"} /\ wantedClaimed) =>
    (Url.plan = wantedPlan \/ (rejP /\ Url.plan = NONE)
     \/ (\E kk \in Keys : place[kk].plan = wantedPlan))
    /\ (Url.focus = wantedFocus \/ (rejF /\ Url.focus = NONE)
     \/ (\E kk \in Keys : place[kk].focus = wantedFocus))
UnresolvedKeeps ==
  [][ (pend.active /\ ~pend'.active /\ Resolved = NONE)
       => Url' = Url /\ place' = place ]_mvars
\* Capture the admission edge of a traversal. Once a token has claimed,
\* neither a missing plan nor a missing focus may gain Place memory here.
ClaimStep == pend.active /\ ~pend'.active /\ Resolved \in Keys
TraversedNoGainClaimed ==
  [][ (ClaimStep /\ pend.cause = "traversal" /\ Claimed(Url))
       => Url'.plan \in {Url.plan, NONE} /\ Url'.focus \in {Url.focus, NONE} ]_mvars

\* Across every arrival, an unstamped token can add only a seed from its
\* resolved Place. Once stamped, only a matching field and key qualify.
FirstClaimSeed ==
  [][ (ClaimStep /\ ~Claimed(Url))
       => /\ Claimed(Url')
          /\ Url'.plan \in {Url.plan, NONE, place[Resolved].plan}
          /\ Url'.focus \in {Url.focus, NONE, place[Resolved].focus}
          /\ (Url.plan = NONE => Url'.plan = place[Resolved].plan)
          /\ (Url.focus = NONE => Url'.focus = place[Resolved].focus) ]_mvars
ClaimedLineageOnly ==
  [][ (ClaimStep /\ Claimed(Url) /\ pend.cause # "traversal")
       => /\ (Url'.plan \notin {Url.plan, NONE} =>
                Url.own = Provenance(Resolved, Url'.plan))
          /\ (Url'.focus \notin {Url.focus, NONE} =>
                Url.ownF = Provenance(Resolved, Url'.focus)) ]_mvars

RetargetKeepsOrigin ==
  [][ (ClaimStep /\ Claimed(Url)) =>
       LET k == Resolved IN
       /\ (PlanHome(Url) \in Keys /\ PlanHome(Url) # k /\
           Url.plan \in PVValidFor(PlanHome(Url)) /\ Url'.plan # NONE
           => Url.own = Provenance(k, Url'.plan))
       /\ (FocusHome(Url) # k /\ ValidF(Url.focus, FocusHome(Url)) /\ Url'.focus # NONE
           => Url.ownF = Provenance(k, Url'.focus)) ]_mvars

\* Derive the expected target and fields from the entry before Save As.
\* A first traversal claim must bind to C when C can answer that address.
HistoricalRekeyResolves ==
  [][ (pend.active /\ ~pend'.active /\ pend.cause = "traversal")
       => \A e \in rekeyedEntries :
            (e.id = Url.id /\ "C" \in docs /\ (e.pinned \/ docs = {"C"}))
            => /\ admKey' = "C" /\ admEntry' = Url.id
               /\ (ValidP(e.plan, "C") => Url'.plan = e.plan)
               /\ (ValidF(e.focus, "C") => Url'.focus = e.focus) ]_mvars

CarriedStep ==
  [][ carriedX' /\ ~carriedX
        => (Url'.plan = "X" \/ place'["A"].plan = "X" \/ place'["C"].plan = "X") ]_mvars
====
