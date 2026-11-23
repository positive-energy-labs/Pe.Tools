--------------------------- MODULE TransitionAdmission ---------------------------
\* Round 3. Cold2 fixes: per-entry `claimed` bit set at first admission and
\* never reset by Restart; Place fill lawful only while claimed = FALSE;
\* TraversalExact keyed on claimed-at-landing, not arrival. State audit:
\* slot stamps are one A-or-C-written-later bit per field; the in-flight set
\* is one pending epoch plus one stale epoch; roster/drawn epoch witnesses
\* are action properties; workKey is one bound-live bit; arrival is the cause
\* behaviour (a cold field with no supplied key is dropped, owner ruling);
\* HistoryFaithful compares exact bytes modulo an explicit rejection witness.
\* The equivalent wrong_key mutant is deleted per cold2.
\* Invariants keep the KernelAdmission names; this module is the TRANSITION shape.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS MaxEpoch, Drift
ASSUME MaxEpoch \in Nat /\ MaxEpoch >= 1
ASSUME Drift \in {"none", "stale_roster", "draw_raw", "sole_fallback",
                  "delete_on_retarget", "traversal_restore", "overwrite"}
\* Drift = injection points for mutants; "none" is the clean shape.
\* overwrite disables the keyed-retention machinery inside SaveAs.

Keys == {"A", "B", "C"}
NONE == "NONE"
Nat0 == 0..MaxEpoch
ModelOf(k) == IF k = "B" THEN "B" ELSE "A"
ValidP(v, k) == v # NONE /\ ModelOf(k) = v
ValidF(v, k) == v # NONE /\ ModelOf(k) = v
PVals == Keys \cup {"X", NONE}
PVValidFor(k) == IF ModelOf(k) = "A" THEN {"A", "X"} ELSE {"B"}
FVals == Keys \cup {NONE}
Causes == {"retarget", "traversal", "other"}

VARIABLES docs, hist, cursor, nextId, epoch, admKey, admEntry,
          roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus,
          place, workHome, workLive, pend, pLaterA, fLaterA
vars == <<docs, hist, cursor, nextId, epoch, admKey, admEntry,
          roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus,
          place, workHome, workLive, pend, pLaterA, fLaterA>>

Slot0 == [plan |-> NONE, focus |-> NONE]
Place0 == [k \in Keys |-> Slot0]
Entry(i, p, pl, f, s) == [id |-> i, pin |-> p, plan |-> pl, focus |-> f,
                          supplied |-> s, key |-> NONE, claimed |-> FALSE,
                          own |-> NONE, ownF |-> NONE]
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
FitP(v, ready, k) == IF ready /\ ~ValidP(v, k) THEN NONE ELSE v
FitF(v, ready, k) == IF ready /\ ~ValidF(v, k) THEN NONE ELSE v
AdmittedPlan == IF Bound /\ roster = "ready" /\ ValidP(Url.plan, admKey)
                THEN Url.plan ELSE NONE
AdmittedFocus == IF Bound /\ roster = "ready" /\ ValidF(Url.focus, admKey)
                 THEN Url.focus ELSE NONE
\* All parks go through one helper; delete_on_retarget disables every park.
Park(pl, k, v, fo) ==
  IF Drift = "delete_on_retarget" THEN pl
  ELSE [pl EXCEPT ![k].plan = IF v # NONE THEN v ELSE @,
                  ![k].focus = IF fo # NONE THEN fo ELSE @]
\* Stamp bits: TRUE if slot A was written after slot C for that field.
LaterP(k, v) == IF v = NONE THEN pLaterA ELSE IF k = "A" THEN TRUE
                ELSE IF k = "C" THEN FALSE ELSE pLaterA
LaterF(k, v) == IF v = NONE THEN fLaterA ELSE IF k = "A" THEN TRUE
                ELSE IF k = "C" THEN FALSE ELSE fLaterA
TypeEntry(e) == e.id \in 1..9 /\ e.pin \in Keys \cup {NONE} /\ e.plan \in PVals
  /\ e.focus \in FVals /\ e.supplied \in Keys \cup {NONE}
  /\ e.key \in Keys \cup {NONE} /\ e.claimed \in BOOLEAN
  /\ e.own \in PVals /\ e.ownF \in FVals

Init ==
  /\ docs = {"A"} /\ hist = <<Entry(1, NONE, NONE, NONE, NONE)>>
  /\ cursor = 1 /\ nextId = 2 /\ epoch = 0 /\ admKey = NONE /\ admEntry = 0
  /\ roster = "idle" /\ pendEpoch = -1 /\ staleEpoch = -1
  /\ drawnPlan = NONE /\ drawnFocus = NONE /\ place = Place0
  /\ workHome = NONE /\ workLive = FALSE
  /\ pend = [active |-> FALSE, cause |-> "other"]
  /\ pLaterA = FALSE /\ fLaterA = FALSE
\* Directed scope (rounds 1-2): one entry already carrying plan/focus A.
InitOneEntry ==
  /\ docs = {"A"} /\ hist = <<Entry(1, NONE, "A", "A", NONE)>>
  /\ cursor = 1 /\ nextId = 2 /\ epoch = 0 /\ admKey = NONE /\ admEntry = 0
  /\ roster = "idle" /\ pendEpoch = -1 /\ staleEpoch = -1
  /\ drawnPlan = NONE /\ drawnFocus = NONE /\ place = Place0
  /\ workHome = NONE /\ workLive = FALSE
  /\ pend = [active |-> TRUE, cause |-> "retarget"]
  /\ pLaterA = FALSE /\ fLaterA = FALSE
OneEntry == Len(hist) = 1
TwoEntries == Len(hist) <= 2

Navigate(newHist, newCursor, kind, cause) ==
  LET e2 == newHist[newCursor] IN
  /\ hist' = newHist /\ cursor' = newCursor /\ admKey' = NONE /\ admEntry' = 0
  /\ roster' = "idle" /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE
  /\ workLive' = FALSE /\ pend' = [active |-> TRUE, cause |-> cause]
  /\ UNCHANGED <<docs, epoch, workHome>>

SavedPlan(i, pl, v, fo) ==
  LET e == hist[i]
      home == IF e.supplied \in Keys THEN e.supplied ELSE e.key IN
  IF i <= Len(hist) /\ home \in Keys
  THEN Park(pl, home, IF v \in PVValidFor(home) THEN v ELSE NONE,
            IF ValidF(fo, home) THEN fo ELSE NONE)
  ELSE pl

Picker ==
  \E d \in docs :
    LET nmt(k) == IF k = d THEN NONE ELSE k
        move(e) == IF e.pin # NONE THEN e
                   ELSE [e EXCEPT !.plan = IF ValidP(e.plan, d) THEN e.plan ELSE NONE,
                                  !.focus = IF ValidF(e.focus, d) THEN e.focus ELSE NONE,
                                  !.own = IF ValidP(e.plan, d) THEN e.own ELSE NONE,
                                  !.ownF = IF ValidF(e.focus, d) THEN e.ownF ELSE NONE,
                                  !.supplied = nmt(e.supplied), !.pin = d]
        kept == Append(SubSeq(hist, 1, cursor - 1), move(Url)) IN
    /\ Navigate(kept, cursor, "picker", "retarget") /\ nextId' = nextId
    /\ place' = SavedPlan(cursor + 1,
                  SavedPlan(cursor + 2, place, IF cursor + 2 <= Len(hist) THEN hist[cursor + 2].plan ELSE NONE,
                            IF cursor + 2 <= Len(hist) THEN hist[cursor + 2].focus ELSE NONE),
                  IF cursor + 1 <= Len(hist) THEN hist[cursor + 1].plan ELSE NONE,
                  IF cursor + 1 <= Len(hist) THEN hist[cursor + 1].focus ELSE NONE)
    /\ pLaterA' = pLaterA /\ fLaterA' = fLaterA

Link == \* push a NEW entry with a freshly minted id
  \E p \in Keys \cup {NONE}, v \in PVals, f \in FVals :
    LET e == Entry(nextId, p, v, f, p) IN
    /\ Navigate(Append(SubSeq(hist, 1, cursor), e), cursor + 1, "link", "retarget")
    /\ nextId' = nextId + 1
    /\ place' = SavedPlan(cursor + 1,
                  SavedPlan(cursor + 2, place, IF cursor + 2 <= Len(hist) THEN hist[cursor + 2].plan ELSE NONE,
                            IF cursor + 2 <= Len(hist) THEN hist[cursor + 2].focus ELSE NONE),
                  IF cursor + 1 <= Len(hist) THEN hist[cursor + 1].plan ELSE NONE,
                  IF cursor + 1 <= Len(hist) THEN hist[cursor + 1].focus ELSE NONE)
    /\ pLaterA' = pLaterA /\ fLaterA' = fLaterA

Reload == /\ pend' = [active |-> TRUE, cause |-> "retarget"]
          /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry,
                roster, pendEpoch, staleEpoch, drawnPlan, drawnFocus, place,
                workHome, workLive,
                pLaterA, fLaterA>>
Back == cursor > 1
  /\ Navigate(hist, cursor - 1, "back", "traversal") /\ nextId' = nextId
  /\ place' = place /\ pLaterA' = pLaterA /\ fLaterA' = fLaterA
Forward == cursor < Len(hist)
  /\ Navigate(hist, cursor + 1, "forward", "traversal") /\ nextId' = nextId
  /\ place' = place /\ pLaterA' = pLaterA /\ fLaterA' = fLaterA

Topology(nd) ==
  /\ docs' = nd /\ admKey' = NONE /\ admEntry' = 0 /\ roster' = "idle"
  /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ workLive' = FALSE
  /\ pend' = [active |-> TRUE, cause |-> "retarget"]
  /\ UNCHANGED <<hist, cursor, nextId, epoch, place, workHome,
       pLaterA, fLaterA>>
CloseDoc == \E d \in docs : Topology(docs \ {d})
OpenDoc == \E d \in Keys \ docs :
  Topology(IF d = "C" /\ "A" \in docs /\ docs # {"A", "C"} THEN {"A", "C"}
           ELSE docs \cup {d})
Clone == "A" \in docs /\ "C" \notin docs /\ Topology({"A", "C"})
Restart == \* same DocumentKey(s), fresh Basis. Restart declares its own
           \* cause; it never resets any entry's claimed bit.
  /\ admKey' = NONE /\ admEntry' = 0 /\ roster' = "idle"
  /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ workLive' = FALSE
  /\ pend' = [active |-> TRUE, cause |-> "other"]
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, place, workHome,
       pLaterA, fLaterA>>

\* --- THE ONE TRANSITION (Transition shape) -----------------------------------
\* Partition by declaration. A first claim may seed from Place (screen
\* memory); the seeded bytes become the entry's own. A claimed entry may
\* restore on retarget only a value it itself held (entry provenance own /
\* ownF): Place keyed by DocumentKey alone cannot tell an entry's own parked
\* field from a stranger entry's, and gaining the stranger's breaks history
\* isolation (probe, round 3). Restart never resets claimed or own.
Commit ==
  /\ pend.active /\ admKey = NONE /\ epoch < MaxEpoch
  /\ LET k == Resolved IN
     LET fk == IF k \in Keys THEN k ELSE IF Url.pin \in Keys THEN Url.pin ELSE NONE
         hold == fk \in Keys /\ (Url.pin = fk \/ Url.pin = NONE)
                       /\ docs \subseteq {fk, "C"}
         old == IF Url.supplied \in Keys THEN Url.supplied ELSE Url.key
         firstClaim == ~Url.claimed
         retarget == Url.claimed /\ k \in Keys /\ k # old
                     /\ pend.cause = "retarget"
         fill == IF firstClaim \/ retarget THEN place[k] ELSE Slot0
         canResP == (firstClaim \/ fill.plan = Url.own) /\ (firstClaim \/ retarget) /\ k \in Keys
         canResF == (firstClaim \/ fill.focus = Url.ownF) /\ (firstClaim \/ retarget) /\ k \in Keys
         mutated == Drift = "traversal_restore" /\ pend.cause = "traversal" /\ k \in Keys
         fillPlan == IF mutated THEN place[k].plan ELSE fill.plan
         part == k \in Keys /\ old \in Keys /\ old # k
         newKey == IF Url.key \in Keys THEN Url.key ELSE IF part THEN old ELSE NONE
         keepPlan == ValidP(Url.plan, k) /\ Url.plan # "X"
         oldOwns == ValidP(Url.plan, old) \/ (Url.plan = "X" /\ old \in {"A", "C"})
         oldOwnsF == ValidF(Url.focus, old)
         nplan == IF part /\ ~keepPlan /\ (oldOwns \/ Url.plan = NONE) THEN IF canResP \/ mutated THEN fillPlan ELSE NONE
                  ELSE IF part THEN Url.plan
                  ELSE IF k = NONE THEN Url.plan
                  ELSE IF Url.plan # NONE THEN Url.plan
                  ELSE IF canResP \/ mutated THEN fillPlan
                  ELSE NONE
         nfocus == IF part /\ ~ValidF(Url.focus, k) /\ (oldOwnsF \/ Url.focus = NONE) THEN IF canResF \/ mutated THEN fill.focus ELSE NONE
                   ELSE IF part THEN Url.focus
                   ELSE IF k = NONE THEN Url.focus
                   ELSE IF Url.focus # NONE THEN Url.focus
                   ELSE IF canResF \/ mutated THEN fill.focus
                   ELSE NONE
         nsupp == IF part /\ old = Url.pin THEN Url.pin ELSE Url.supplied
         nown == IF nplan # NONE /\ k \in Keys /\ nplan \in PVValidFor(k) THEN nplan
                 ELSE IF Url.plan # NONE /\ k \in Keys /\ Url.plan \in PVValidFor(k)
                 THEN Url.plan ELSE Url.own
         nownF == IF nfocus # NONE /\ k \in Keys /\ ValidF(nfocus, k) THEN nfocus
                  ELSE IF Url.focus # NONE /\ k \in Keys /\ ValidF(Url.focus, k)
                  THEN Url.focus ELSE Url.ownF
         e2 == [Url EXCEPT !.plan = nplan, !.focus = nfocus,
                !.key = IF k \in Keys THEN k ELSE Url.key,
                !.supplied = nsupp, !.claimed = TRUE,
                !.own = nown, !.ownF = nownF] IN
     /\ hist' = [hist EXCEPT ![cursor] = e2]
     /\ place' = IF part THEN Park(place, old,
                   IF ValidP(Url.plan, old) \/ (Url.plan = "X" /\ old \in {"A", "C"})
                   THEN Url.plan ELSE NONE,
                   IF ValidF(Url.focus, old) THEN Url.focus ELSE NONE)
                 ELSE place
     /\ pLaterA' = IF part THEN LaterP(old, Url.plan) ELSE pLaterA
     /\ fLaterA' = IF part THEN LaterF(old, Url.focus) ELSE fLaterA
     /\ epoch' = epoch + 1
     /\ admKey' = k /\ admEntry' = Url.id
     /\ roster' = IF k \in Keys THEN "loading" ELSE "idle"
     /\ pendEpoch' = epoch + 1
     /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
     /\ pend' = [active |-> FALSE, cause |-> "other"]
     /\ UNCHANGED <<docs, cursor, nextId, drawnPlan, drawnFocus, workHome, workLive>>

RosterReady ==
  /\ roster = "loading" /\ Bound
  /\ ((Drift = "stale_roster" /\ staleEpoch \in Nat0 /\ staleEpoch # epoch)
      \/ pendEpoch = epoch)
  /\ LET stale == Drift = "stale_roster" /\ staleEpoch \in Nat0 /\ staleEpoch # epoch
         K == IF stale THEN "A" ELSE admKey
         \* Park home: supplied, else the entry's claimed key. A field with
         \* neither is cold and is dropped on rejection (owner ruling).
         pk == IF Url.supplied \in Keys THEN Url.supplied ELSE Url.key
         badP == Url.plan # NONE /\ ~ValidP(Url.plan, K) /\ pk \in Keys
                 /\ Url.plan \in PVValidFor(pk)
         badF == Url.focus # NONE /\ ~ValidF(Url.focus, K) /\ pk \in Keys
                 /\ ValidF(Url.focus, pk)
         e2 == [Url EXCEPT !.plan = IF ValidP(Url.plan, K) THEN Url.plan ELSE NONE,
                           !.focus = IF ValidF(Url.focus, K) THEN Url.focus ELSE NONE] IN
     /\ hist' = [hist EXCEPT ![cursor] = e2] /\ roster' = "ready"
     /\ place' = IF badP \/ badF THEN Park(place, pk,
                   IF badP THEN Url.plan ELSE NONE, IF badF THEN Url.focus ELSE NONE)
                 ELSE place
     /\ pLaterA' = IF badP THEN LaterP(pk, Url.plan) ELSE pLaterA
     /\ fLaterA' = IF badF THEN LaterF(pk, Url.focus) ELSE fLaterA
     /\ pendEpoch' = IF stale THEN pendEpoch ELSE -1
  /\ UNCHANGED <<docs, cursor, nextId, epoch, admKey, admEntry,
        staleEpoch, drawnPlan, drawnFocus, workHome, workLive, pend>>

Publish ==
  /\ drawnPlan' = IF Drift = "draw_raw" THEN Url.plan ELSE AdmittedPlan
  /\ drawnFocus' = IF Drift = "draw_raw" THEN Url.focus ELSE AdmittedFocus
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, place, workHome, workLive, pend,
       pLaterA, fLaterA>>

BindWork == Bound /\ roster = "ready"
  /\ workHome' = admKey /\ workLive' = TRUE
  /\ UNCHANGED <<docs, hist, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, drawnPlan, drawnFocus, place, pend,
       pLaterA, fLaterA>>

SaveAs == \* A -> C in place; fields and Work re-key in ONE step
  /\ docs = {"A"}
  /\ LET pa == place["A"] pc == place["C"]
         winP == IF Drift = "overwrite" THEN pa.plan
                  ELSE IF pa.plan = NONE THEN pc.plan ELSE IF pc.plan = NONE THEN pa.plan
                  ELSE IF pLaterA THEN pa.plan ELSE pc.plan
         winF == IF Drift = "overwrite" THEN pa.focus
                  ELSE IF pa.focus = NONE THEN pc.focus ELSE IF pc.focus = NONE THEN pa.focus
                  ELSE IF fLaterA THEN pa.focus ELSE pc.focus
         remap(x) == IF x = "A" THEN "C" ELSE x IN
     /\ docs' = {"C"}
     /\ hist' = [i \in 1..Len(hist) |->
                   [hist[i] EXCEPT !.pin = remap(hist[i].pin),
                     !.supplied = remap(hist[i].supplied),
                     !.key = remap(hist[i].key)]]
     /\ place' = [place EXCEPT !["C"] = [plan |-> winP, focus |-> winF], !["A"] = Slot0]
     /\ pLaterA' = FALSE /\ fLaterA' = FALSE
     /\ workHome' = remap(workHome) /\ workLive' = FALSE
     /\ admKey' = NONE /\ admEntry' = 0 /\ roster' = "idle"
     /\ pendEpoch' = -1 /\ staleEpoch' = IF Drift = "stale_roster" /\ pendEpoch \in Nat0 THEN pendEpoch ELSE staleEpoch
     /\ drawnPlan' = NONE /\ drawnFocus' = NONE
     /\ pend' = [active |-> TRUE, cause |-> "retarget"]
     /\ UNCHANGED <<cursor, nextId, epoch>>

Discard ==
  /\ hist' = [hist EXCEPT ![cursor].plan = NONE, ![cursor].focus = NONE,
                ![cursor].own = NONE, ![cursor].ownF = NONE]
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE
  /\ UNCHANGED <<docs, cursor, nextId, epoch, admKey, admEntry, roster,
       pendEpoch, staleEpoch, place, workHome,
       workLive, pend,
       pLaterA, fLaterA>>
Wait == UNCHANGED vars
Next == Picker \/ Link \/ Reload \/ Back \/ Forward \/ CloseDoc \/ OpenDoc
        \/ Clone \/ Restart \/ Commit \/ RosterReady \/ Publish \/ BindWork
        \/ SaveAs \/ Discard \/ Wait
Spec == Init /\ [][Next]_vars
SpecOne == InitOneEntry /\ [][Next]_vars
LiveSpec == InitOneEntry /\ [][Next]_vars /\ WF_vars(Commit)
            /\ WF_vars(RosterReady) /\ WF_vars(Publish)
\* Liveness across navigation: two-entry scope, fairness on the settle chain.
LiveNavSpec == Init /\ [][Next]_vars /\ WF_vars(Commit)
               /\ WF_vars(RosterReady) /\ WF_vars(Publish)
\* --- invariants (KernelAdmission names) ---------------------------------------
TypeOK == docs \subseteq Keys /\ Len(hist) \in 1..3 /\ cursor \in 1..Len(hist)
  /\ \A i \in 1..Len(hist) : TypeEntry(hist[i])
  /\ nextId \in 2..10 /\ epoch \in Nat0 /\ admKey \in Keys \cup {NONE}
  /\ admEntry \in 0..9 /\ roster \in {"idle", "loading", "ready"}
  /\ pendEpoch \in -1..MaxEpoch /\ staleEpoch \in -1..MaxEpoch
  /\ drawnPlan \in PVals /\ drawnFocus \in FVals
  /\ \A k \in Keys : place[k].plan \in PVals /\ place[k].focus \in FVals
  /\ workHome \in Keys \cup {NONE} /\ workLive \in BOOLEAN
  /\ pend.active \in BOOLEAN /\ pend.cause \in Causes
  /\ pLaterA \in BOOLEAN /\ fLaterA \in BOOLEAN
SoleResolves == (Url.pin = NONE /\ Cardinality(docs) = 1) => Resolved \in docs
PinAuthorityExact == (Bound /\ Url.pin # NONE) => admKey = Url.pin
NoForeignDraw ==
  (drawnPlan # NONE => Bound /\ roster = "ready" /\ ValidP(drawnPlan, admKey))
  /\ (drawnFocus # NONE => Bound /\ ValidF(drawnFocus, admKey))
DrawSound == (drawnPlan # NONE => drawnPlan = Url.plan /\ Bound /\ roster = "ready")
  /\ (drawnFocus # NONE => drawnFocus = Url.focus /\ Bound)
OneAdmission == (admKey = NONE => roster = "idle")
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
        /\ Url.claimed /\ ResolveTarget(FALSE) = Url.key)
       => Url'.plan \in {Url.plan, NONE} /\ Url'.focus \in {Url.focus, NONE} ]_vars

NoStaleStep ==
  [][ (roster = "loading" /\ roster' = "ready") => pendEpoch' = -1 ]_vars
DrawStepSound ==
  [][ drawnPlan' # NONE => (Bound' \/ Bound) /\ roster' = "ready"
      /\ drawnPlan' = Url'.plan ]_vars
ClaimedStep ==
  [][ \A i \in 1..Len(hist) :
        (i <= Len(hist') /\ hist[i].id = hist'[i].id /\ hist[i].claimed)
          => hist'[i].claimed ]_vars
\* SaveAs atomicity as a step check over pre/post state.
RekeyAtomicStep ==
  [][ (docs = {"A"} /\ docs' = {"C"})
        => workHome' = (IF workHome = "A" THEN "C" ELSE workHome)
           /\ Url'.pin = (IF Url.pin = "A" THEN "C" ELSE Url.pin)
           /\ (place["A"].plan # NONE => place'["C"].plan # NONE) ]_vars
SaveAsWorkConserved == RekeyAtomicStep
\* Liveness (one-entry forms keep round-2 names; navigation form is new).
LoadingSettles ==
  []((Bound /\ roster = "loading") ~> (roster = "ready" \/ ~Bound))
DrawSettles ==
  []((Bound /\ roster = "ready" /\ AdmittedPlan # NONE) ~>
       (drawnPlan # NONE \/ ~Bound \/ Url.plan = NONE))
\* Across navigation: a wanted field on the current entry eventually settles
\* even if traversal interleaves (antecedent re-checked each landing).
================================================================================
