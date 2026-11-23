---- MODULE TransitionMonitor ----
\* Admission witnesses stay here. Neither admissions nor parks read them.
EXTENDS TransitionAdmission
VARIABLES wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
          wantedClaimed, carriedX, rejP, rejF
ghosts == <<wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
            wantedClaimed, carriedX, rejP, rejF>>
mvars == <<vars, ghosts>>

MInit == wantedKind = "none" /\ wantedKey = NONE /\ wantedPin = NONE
  /\ wantedPlan = Url.plan /\ wantedFocus = Url.focus /\ wantedClaimed = FALSE
  /\ carriedX = FALSE /\ rejP = FALSE /\ rejF = FALSE

NavGhost(kind, entry) ==
  /\ wantedKind' = kind /\ wantedPin' = entry.pin
  /\ wantedPlan' = IF entry.plan # NONE THEN entry.plan ELSE entry.own.value
  /\ wantedFocus' = IF entry.focus # NONE THEN entry.focus ELSE entry.ownF.value
  /\ wantedClaimed' = Claimed(entry)
  /\ rejP' = FALSE /\ rejF' = FALSE
  /\ wantedKey' = (IF entry.supplied \in Keys THEN entry.supplied
                  ELSE IF kind \in {"back", "forward"} /\ entry.key \in Keys
                  THEN entry.key ELSE NONE)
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
  /\ wantedKey' = (IF Url.supplied \in Keys THEN Url.supplied
                   ELSE IF ~Claimed(Url) /\ kk \in Keys
                           /\ (Url.plan # NONE \/ Url.focus # NONE)
                   THEN kk
                   ELSE IF Claimed(Url) /\ Url.key \in Keys
                           /\ (Url.plan # NONE \/ Url.focus # NONE)
                   THEN Url.key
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

MNext ==
  \/ Picker /\ NavGhost("picker", Url') /\ carriedX' = FALSE
  \/ Link /\ NavGhost("link", Url') /\ carriedX' = carriedX
  \/ Back /\ NavGhost("back", hist[cursor - 1]) /\ carriedX' = carriedX
  \/ Forward /\ NavGhost("forward", hist[cursor + 1]) /\ carriedX' = carriedX
  \/ Commit /\ CommitGhost
  \/ RosterReady /\ RosterGhost
  \/ SaveAs /\ SaveAsGhost
  \/ Discard /\ DiscardGhost
  \/ Other /\ SameGhosts

MSpec == InitNavigation /\ MInit /\ [][MNext]_mvars
MSpecOne == InitOneEntry /\ MInit /\ [][MNext]_mvars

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
  [][ (cursor' = cursor /\ Url'.id = Url.id
        /\ Url.plan # NONE /\ Url'.plan = NONE /\ Url.supplied \in Keys
        /\ Url.plan \in PVValidFor(Url.supplied)
        /\ ~(wantedKind' \in {"picker", "discard"}))
       => place'[Url.supplied].plan = Url.plan ]_mvars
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
ParkedHeld ==
  (wantedKey \in Keys /\ wantedKey # ResolveTarget(FALSE) /\ ValidP(wantedPlan, wantedKey)
    /\ ~(wantedKind \in {"picker", "discard"}))
    => (place[wantedKey].plan = wantedPlan \/ Url.plan = wantedPlan)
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

CarriedStep ==
  [][ carriedX' /\ ~carriedX
        => (Url'.plan = "X" \/ place'["A"].plan = "X" \/ place'["C"].plan = "X") ]_mvars
====
