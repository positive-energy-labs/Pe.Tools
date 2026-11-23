---- MODULE TransitionMonitor ----
\* Round-4 monitor: the wanted* ghost family, rejection witnesses and the
\* carried-X obligation live here and run only in directed configs. The
\* two-entry full configs run the base spec with no ghosts. Ghost updates
\* are deterministic functions of each base step, transcribed from round 3.
EXTENDS TransitionAdmission
VARIABLES wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
          wantedClaimed, carriedX, rejP, rejF
ghosts == <<wantedKind, wantedKey, wantedPin, wantedPlan, wantedFocus,
            wantedClaimed, carriedX, rejP, rejF>>
mvars == <<vars, ghosts>>

MInit == wantedKind = "none" /\ wantedKey = NONE /\ wantedPin = NONE
  /\ wantedPlan = NONE /\ wantedFocus = NONE /\ wantedClaimed = FALSE
  /\ carriedX = FALSE /\ rejP = FALSE /\ rejF = FALSE
MInitOne == wantedKind = "none" /\ wantedKey = NONE /\ wantedPin = NONE
  /\ wantedPlan = "A" /\ wantedFocus = "A" /\ wantedClaimed = FALSE
  /\ carriedX = FALSE /\ rejP = FALSE /\ rejF = FALSE

NavGhost(kind) ==
  /\ wantedKind' = kind /\ wantedPin' = Url'.pin
  /\ wantedPlan' = IF Url'.plan # NONE THEN Url'.plan ELSE Url'.own
  /\ wantedFocus' = IF Url'.focus # NONE THEN Url'.focus ELSE Url'.ownF
  /\ wantedClaimed' = Url'.claimed
  /\ rejP' = FALSE /\ rejF' = FALSE
  /\ wantedKey' = (IF Url'.supplied \in Keys THEN Url'.supplied
                  ELSE IF kind \in {"back", "forward"} /\ Url'.key \in Keys
                  THEN Url'.key ELSE NONE)
Remap(x) == IF x = "A" THEN "C" ELSE x
Other == Reload \/ CloseDoc \/ OpenDoc \/ Clone \/ Restart \/ Publish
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
                   ELSE IF ~Url.claimed /\ kk \in Keys
                           /\ (Url.plan # NONE \/ Url.focus # NONE)
                   THEN kk
                   ELSE IF Url.claimed /\ Url.key \in Keys
                           /\ (Url.plan # NONE \/ Url.focus # NONE)
                   THEN Url.key
                   ELSE wantedKey)
  /\ wantedPlan' = IF ~Url.claimed THEN Url'.plan ELSE wantedPlan
  /\ wantedFocus' = IF ~Url.claimed THEN Url'.focus ELSE wantedFocus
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
  /\ wantedKey' = Remap(wantedKey) /\ wantedPin' = Remap(wantedPin)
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
  \/ Picker /\ NavGhost("picker") /\ carriedX' = FALSE
  \/ Link /\ NavGhost("link") /\ carriedX' = carriedX
  \/ Back /\ NavGhost("back") /\ carriedX' = carriedX
  \/ Forward /\ NavGhost("forward") /\ carriedX' = carriedX
  \/ Commit /\ CommitGhost
  \/ RosterReady /\ RosterGhost
  \/ SaveAs /\ SaveAsGhost
  \/ Discard /\ DiscardGhost
  \/ Other /\ SameGhosts

MSpec == Init /\ MInit /\ [][MNext]_mvars
MSpecOne == InitOneEntry /\ MInitOne /\ [][MNext]_mvars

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
LossOnlyByLaw == Recoverable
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
  (Bound /\ admKey = NONE /\ ValidP(wantedPlan, wantedKey)) => HeldP
ParkedHeld ==
  (wantedKey \in Keys /\ wantedKey # ResolveTarget(FALSE) /\ ValidP(wantedPlan, wantedKey)
    /\ ~(wantedKind \in {"picker", "discard"}))
    => (place[wantedKey].plan = wantedPlan \/ Url.plan = wantedPlan)
CarriedStep ==
  [][ carriedX' /\ ~carriedX
        => (Url'.plan = "X" \/ place'["A"].plan = "X" \/ place'["C"].plan = "X") ]_mvars
====
