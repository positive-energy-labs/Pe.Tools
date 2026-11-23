----------------------- MODULE KernelAdmission -----------------------
(************************************************************************)
(* M2 KernelAdmission -- Platonic generalization of Targeting.tla +     *)
(* RouteScopeGate (Sol census rows 1,13,14,15,28) + Activity retention  *)
(* (route-retention.tsx).                                               *)
(*                                                                      *)
(* PERFECTION encoded here (ideal, NOT current code):                   *)
(*  - The 5 token classes (ScopeToken, PageEpoch, AcceptanceToken,      *)
(*    InvocationToken, LeaseToken) collapse into ONE monotonic          *)
(*    Admission(epoch, target, subject, pinAuthority): variables        *)
(*    epoch/admTarget/admSubject, pin authority = Url.pin exact match.  *)
(*    The epoch is the shared KernelBasis tuple AdmBasis; in-flight     *)
(*    roster completions carry the epoch they were minted under         *)
(*    (rosterInFlight) and are accepted only under BasisAdmitted, so    *)
(*    an A->B->A stale completion is rejected (NoStaleCompletion).      *)
(*  - Forbids D13: the Draw is lagging STATE (drawnPlan/drawnFocus/      *)
(*    drawnEpoch) written only by Publish from the admitted projection. *)
(*    Navigation, Commit, Hide and Discard clear the Draw; nothing      *)
(*    defines it to be safe, so DrawSound is genuinely falsifiable     *)
(*    (mutant Drift = "draw_stale" publishes the raw requested URL).    *)
(*  - Forbids D13 SoleResolves failure: Resolve uses exact pin, else    *)
(*    the sole open lifetime. No stale "last"/machine-busy fallback     *)
(*    (mutant Drift = "sole_fallback" resolves a dead pin to the sole   *)
(*    open document and dies on PinAuthorityExact).                     *)
(*  - Forbids D13 NoLossWhileLoading / BackRestores / ForwardRestores   *)
(*    failures: Commit NEVER rewrites the history entry (no Bare        *)
(*    reset); valid fields are cleared ONLY by Picker, roster           *)
(*    rejection of INVALID fields, or explicit Discard (LossOnlyByLaw). *)
(*  - Forbids NoForeignPlan/NoForeignFocus: File(A2)=A validates plan/  *)
(*    focus VALUES, but pin authority is the EXACT openId: pin A is     *)
(*    never satisfied by reopen twin A2 (PinAuthorityExact).            *)
(*  - Forbids D12-adjacent stale restore: TabMemory restores focus      *)
(*    only, only for untagged link/reload, only when focus absent;      *)
(*    its plan is never used.                                           *)
(*  - Activity hidden is NOT disposed and NOT unmounted: hidden keeps   *)
(*    admission + history but publishes nothing (the Draw is cleared    *)
(*    by Hide). Rebind is gated on visibility: a hidden scope does NOT  *)
(*    react to navigation/topology; Reveal revalidates and drops a     *)
(*    target that died while hidden, and the Draw stays NONE until a   *)
(*    fresh Publish (RevealNeverDrawsStale).                            *)
(*  - Epoch strictly increases on every new admission, so A->B->A and   *)
(*    hide->reveal can never resurrect a retired scope (No-ABA).        *)
(************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC, KernelBasis, KernelObligation

CONSTANTS MaxEpoch, Drift

NONE == "NONE"
OpenIds == {"A", "A2", "B"}
Files == {"A", "B"}
File(o) == IF o = "A2" THEN "A" ELSE o
Vals == {NONE, "A", "B"}
Pins == {NONE, "A", "A2", "B"}
Entry(p, pl, f) == [pin |-> p, plan |-> pl, focus |-> f]
TabMem == Entry("A", "A", "A")
OneOf(S) == IF Cardinality(S) = 1 THEN CHOOSE d \in S : TRUE ELSE NONE

VARIABLES docs, hist, cursor, epoch, admTarget, admSubject, admissionPinnedA,
          roster, rosterInFlight, rosterEpoch,
          drawnPlan, drawnFocus, drawnEpoch,
          activity, placeFocus,
          wantedKind, wantedPin, wantedPlan, wantedFocus
vars == <<docs, hist, cursor, epoch, admTarget, admSubject, admissionPinnedA,
          roster, rosterInFlight, rosterEpoch,
          drawnPlan, drawnFocus, drawnEpoch,
          activity, placeFocus,
          wantedKind, wantedPin, wantedPlan, wantedFocus>>

\* Shared Basis law: the admission epoch as a KernelBasis tuple.
AdmBasis == MkBasis(0, epoch, 0)

Url == hist[cursor]
ResolveIn(ds, e) ==
  IF e.pin # NONE THEN (IF e.pin \in ds THEN e.pin ELSE NONE)
  ELSE OneOf(ds)
Resolved == ResolveIn(docs, Url)
Bound == admTarget # NONE /\ admTarget = Resolved
Valid(v, ref) == v = NONE \/ (ref # NONE /\ v = File(ref))
AdmittedPlan ==
  IF Bound /\ roster = "ready" /\ Valid(Url.plan, Resolved)
  THEN Url.plan ELSE NONE
AdmittedFocus ==
  IF Bound /\ Valid(placeFocus, Resolved) THEN placeFocus ELSE NONE
\* Draw compatibility aliases: the Draw is lagging state, never derived.
DrawPlan == drawnPlan
DrawFocus == drawnFocus

TypeOK ==
  /\ docs \subseteq OpenIds
  /\ Len(hist) \in 1..3 /\ cursor \in 1..Len(hist)
  /\ \A i \in 1..Len(hist) :
       hist[i].pin \in Pins /\ hist[i].plan \in Vals /\ hist[i].focus \in Vals
  /\ epoch \in 0..MaxEpoch
  /\ admTarget \in Pins /\ admSubject \in Vals /\ admissionPinnedA \in BOOLEAN
  /\ roster \in {"idle", "loading", "ready"}
  /\ rosterInFlight \subseteq (0..MaxEpoch) /\ rosterEpoch \in 0..MaxEpoch
  /\ drawnPlan \in Vals /\ drawnFocus \in Vals /\ drawnEpoch \in 0..MaxEpoch
  /\ activity \in {"visible", "hidden", "disposed"}
  /\ placeFocus \in Vals
  /\ wantedKind \in {"initial","picker","link","back","forward","reload","discard"}
  /\ wantedPin \in Pins /\ wantedPlan \in Vals /\ wantedFocus \in Vals

Init ==
  \E ds \in {{}, {"A"}, {"A", "B"}, {"A2"}} :
    \E e \in {Entry(NONE, NONE, NONE), Entry(NONE, "A", NONE),
              Entry("A", "A", "A"), Entry("A", "A", NONE)} :
      \E act \in {"visible", "hidden"} :
        /\ docs = ds /\ hist = <<e>> /\ cursor = 1
        /\ epoch = 0 /\ admTarget = NONE /\ admSubject = NONE /\ admissionPinnedA = FALSE
        /\ roster = "idle" /\ rosterInFlight = {} /\ rosterEpoch = 0
        /\ drawnPlan = NONE /\ drawnFocus = NONE /\ drawnEpoch = 0
        /\ activity = act /\ placeFocus = NONE
        /\ wantedKind = "initial"
        /\ wantedPin = e.pin /\ wantedPlan = e.plan /\ wantedFocus = e.focus

\* Rebind is gated on visibility (A2-3): a hidden Activity keeps its stale
\* admission untouched until Reveal revalidates; a visible scope unbinds
\* as soon as the (possibly new) resolution no longer matches admission.
Rebind(ds2, e2) ==
  IF activity # "visible"
     \/ (ResolveIn(ds2, e2) = admTarget /\ admTarget # NONE)
  THEN UNCHANGED <<admTarget, admSubject, roster, placeFocus>>
  ELSE /\ admTarget' = NONE /\ admSubject' = NONE
       /\ roster' = "idle" /\ placeFocus' = placeFocus

Navigate(e2, idx, stack, kind) ==
  /\ activity # "disposed"
  /\ hist' = stack /\ cursor' = idx
  /\ wantedKind' = kind
  /\ wantedPin' = e2.pin /\ wantedPlan' = e2.plan /\ wantedFocus' = e2.focus
  /\ Rebind(docs, e2)
  \* A new entry is a new render: the lagging Draw is cleared, never kept.
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch
  /\ UNCHANGED <<docs, epoch, activity, rosterInFlight, rosterEpoch>>

Push(e2, kind) ==
  /\ cursor < 3 /\ Len(hist) < 3
  /\ Navigate(e2, cursor + 1, Append(SubSeq(hist, 1, cursor), e2), kind)

\* Lawful loss: picker atomically resets document fields.
PickerPick(d) ==
  /\ d \in docs /\ d # Resolved
  /\ Push(Entry(d, NONE, NONE), "picker")
Picker == \E d \in docs : PickerPick(d)

DirectURLTo(e2) ==
  /\ e2 # Url /\ Push(e2, "link")
DirectURL ==
  \E d \in docs :
    \E e2 \in {Entry(d, NONE, NONE), Entry(d, File(d), NONE),
               Entry(d, "A", NONE), Entry(d, NONE, "A"),
               Entry(NONE, "A", NONE)} :
      DirectURLTo(e2)

Reload ==
  /\ activity # "disposed"
  /\ admTarget' = NONE /\ admSubject' = NONE /\ roster' = "idle"
  /\ placeFocus' = NONE
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch
  /\ wantedKind' = "reload"
  /\ wantedPin' = Url.pin /\ wantedPlan' = Url.plan /\ wantedFocus' = Url.focus
  /\ UNCHANGED <<docs, hist, cursor, epoch, activity,
                 rosterInFlight, rosterEpoch>>

Back ==
  /\ cursor > 1
  /\ Navigate(hist[cursor - 1], cursor - 1, hist, "back")

Forward ==
  /\ cursor < Len(hist)
  /\ Navigate(hist[cursor + 1], cursor + 1, hist, "forward")

Topology(ds2) ==
  /\ docs' = ds2
  /\ Rebind(ds2, Url)
  \* Losing the bound target visibly clears the Draw in the same step.
  /\ drawnPlan' = IF activity = "visible" /\ ResolveIn(ds2, Url) # admTarget
                  THEN NONE ELSE drawnPlan
  /\ drawnFocus' = IF activity = "visible" /\ ResolveIn(ds2, Url) # admTarget
                   THEN NONE ELSE drawnFocus
  /\ UNCHANGED <<hist, cursor, epoch, activity, drawnEpoch,
                 rosterInFlight, rosterEpoch,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

Close == /\ "A" \in docs /\ Topology(docs \ {"A"})
Reopen == /\ docs = {} /\ Topology({"A2"})
SoleAppears == /\ docs = {} /\ Topology({"B"})

Commit ==
  /\ activity # "disposed"
  /\ LET target == IF Drift = "sole_fallback" /\ Url.pin # NONE /\ Url.pin \notin docs
                   THEN OneOf(docs) ELSE Resolved
     IN /\ target # NONE /\ target # admTarget
        /\ admTarget' = target /\ admSubject' = File(target)
        /\ placeFocus' = IF Valid(Url.focus, target) THEN Url.focus ELSE NONE
  /\ epoch < MaxEpoch
  \* PERFECTION: history entry is NEVER rewritten here.
  /\ epoch' = epoch + 1 /\ roster' = "loading"
  \* The roster request minted here carries the NEW epoch in flight;
  \* completions minted under older epochs remain in flight (ABA bait).
  /\ rosterInFlight' = rosterInFlight \cup {epoch + 1}
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch + 1
  /\ UNCHANGED <<docs, hist, cursor, activity, rosterEpoch,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

\* A roster completion minted under epoch e lands. Ideal: accepted only
\* when its basis is still the live admission basis (No-ABA). The D13
\* mutant Drift = "stale_roster" accepts ANY in-flight completion.
RosterReadyEpoch(e) ==
  /\ Bound /\ roster = "loading" /\ e \in rosterInFlight
  /\ (Drift = "stale_roster" \/ BasisAdmitted(MkBasis(0, e, 0), AdmBasis))
  \* Lawful loss: ONLY invalid fields are rejected by the roster.
  /\ hist' = [hist EXCEPT
       ![cursor].plan = IF Valid(Url.plan, Resolved) THEN Url.plan ELSE NONE,
       ![cursor].focus = IF Valid(Url.focus, Resolved) THEN Url.focus ELSE NONE]
  /\ roster' = "ready" /\ rosterEpoch' = e
  /\ rosterInFlight' = rosterInFlight \ {e}
  /\ UNCHANGED <<docs, cursor, epoch, admTarget, admSubject, activity,
                 drawnPlan, drawnFocus, drawnEpoch, placeFocus,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>
RosterReady == \E e \in rosterInFlight : RosterReadyEpoch(e)

\* The React render step: publishes the admitted projection into the
\* lagging Draw. This is the ONLY writer of a non-NONE Draw.
Publish ==
  /\ activity = "visible"
  /\ drawnPlan' = AdmittedPlan /\ drawnFocus' = AdmittedFocus
  /\ drawnEpoch' = epoch
  /\ UNCHANGED <<docs, hist, cursor, epoch, admTarget, admSubject, roster,
                 rosterInFlight, rosterEpoch, activity, placeFocus,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

\* D13 mutant only (Drift = "draw_stale"): publish the raw requested URL /
\* place focus with no admission, roster, validity, or visibility check.
PublishStale ==
  /\ Drift = "draw_stale"
  /\ Url.plan # NONE
  /\ drawnPlan' = Url.plan /\ drawnFocus' = placeFocus
  /\ drawnEpoch' = epoch
  /\ UNCHANGED <<docs, hist, cursor, epoch, admTarget, admSubject, roster,
                 rosterInFlight, rosterEpoch, activity, placeFocus,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

RestoreTab ==
  /\ wantedKind \in {"link", "reload"}
  /\ Url.pin = TabMem.pin /\ Url.focus = NONE /\ TabMem.focus # NONE
  /\ hist' = [hist EXCEPT ![cursor].focus = TabMem.focus]
  /\ placeFocus' = IF Bound THEN TabMem.focus ELSE placeFocus
  /\ UNCHANGED <<docs, cursor, epoch, admTarget, admSubject, roster,
                 rosterInFlight, rosterEpoch, drawnPlan, drawnFocus,
                 drawnEpoch, activity,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

Hide ==
  /\ activity = "visible" /\ activity' = "hidden"
  \* Hidden publishes nothing: the Draw is cleared, admission is kept.
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch
  /\ UNCHANGED <<docs, hist, cursor, epoch, admTarget, admSubject, roster,
                 rosterInFlight, rosterEpoch, placeFocus,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

Reveal ==
  /\ activity = "hidden" /\ activity' = "visible"
  \* Reveal revalidates: a target that died (or was navigated away from)
  \* while hidden is dropped NOW; the Draw stays NONE until Publish.
  /\ IF admTarget # NONE /\ admTarget # Resolved
     THEN /\ admTarget' = NONE /\ admSubject' = NONE /\ roster' = "idle"
     ELSE UNCHANGED <<admTarget, admSubject, roster>>
  /\ UNCHANGED <<docs, hist, cursor, epoch, rosterInFlight, rosterEpoch,
                 drawnPlan, drawnFocus, drawnEpoch, placeFocus,
                 wantedKind, wantedPin, wantedPlan, wantedFocus>>

Dispose ==
  /\ activity # "disposed" /\ activity' = "disposed"
  /\ admTarget' = NONE /\ admSubject' = NONE /\ roster' = "idle"
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch
  /\ UNCHANGED <<docs, hist, cursor, epoch, rosterInFlight, rosterEpoch,
                 placeFocus, wantedKind, wantedPin, wantedPlan, wantedFocus>>

Discard ==
  /\ activity # "disposed"
  \* Lawful loss: explicit discard only.
  /\ hist' = [hist EXCEPT ![cursor].plan = NONE, ![cursor].focus = NONE]
  /\ placeFocus' = NONE /\ wantedKind' = "discard"
  /\ drawnPlan' = NONE /\ drawnFocus' = NONE /\ drawnEpoch' = epoch
  /\ wantedPlan' = NONE /\ wantedFocus' = NONE
  /\ UNCHANGED <<docs, cursor, epoch, admTarget, admSubject, roster,
                 rosterInFlight, rosterEpoch, activity, wantedPin>>

Wait == UNCHANGED vars

Next ==
  \/ Commit /\ admissionPinnedA' = (Url.pin = "A")
  \/ /\ Picker \/ DirectURL \/ Reload \/ Back \/ Forward \/ Close \/ Reopen
        \/ SoleAppears \/ RosterReady \/ Publish \/ PublishStale
        \/ RestoreTab \/ Hide \/ Reveal \/ Dispose \/ Discard \/ Wait
     /\ admissionPinnedA' = (admTarget' # NONE /\ admissionPinnedA)

Spec == Init /\ [][Next]_vars

\* ---------------- Invariants (perfection) ----------------
SoleResolves ==
  Url.pin = NONE /\ Cardinality(docs) = 1 => Resolved = OneOf(docs)

NoForeignAnything ==
  /\ Valid(drawnPlan, Resolved) /\ Valid(drawnFocus, Resolved)
  /\ Valid(AdmittedPlan, Resolved)
  /\ (Bound => admSubject = File(admTarget))
  /\ (drawnPlan # NONE => Bound /\ roster = "ready")
  /\ (drawnFocus # NONE => Bound)

DrawSound ==
  /\ (drawnPlan # NONE =>
        Bound /\ roster = "ready" /\ drawnPlan = Url.plan
        /\ drawnEpoch = epoch)
  /\ (drawnFocus # NONE =>
        Bound /\ Valid(drawnFocus, Resolved) /\ drawnEpoch = epoch)

RevealNeverDrawsStale ==
  activity = "visible" /\ (drawnPlan # NONE \/ drawnFocus # NONE) =>
    Bound /\ drawnEpoch = epoch

NoStaleCompletion ==
  roster = "ready" => BasisAdmitted(MkBasis(0, rosterEpoch, 0), AdmBasis)

OneAdmission ==
  /\ (admTarget = NONE <=> admSubject = NONE)
  /\ (admTarget = NONE => roster = "idle")
  /\ (Bound => epoch >= 1)

NoLossWhileLoading ==
  Bound /\ roster = "loading" /\ wantedKind \notin {"picker", "discard"} =>
    /\ ((wantedPlan # NONE /\ Valid(wantedPlan, Resolved)) => Url.plan = wantedPlan)
    /\ ((wantedFocus # NONE /\ Valid(wantedFocus, Resolved)) => Url.focus = wantedFocus)

EntryRestored ==
  /\ ((wantedPlan # NONE /\ Valid(wantedPlan, Resolved)) => Url.plan = wantedPlan)
  /\ ((wantedFocus # NONE /\ Valid(wantedFocus, Resolved)) =>
        Url.focus = wantedFocus)

HistoryFaithful ==
  wantedKind \in {"back", "forward"} =>
    /\ Url.pin = wantedPin /\ EntryRestored

LossOnlyByLaw ==
  \* State encoding: outside picker/discard, every valid wanted field
  \* that the roster has not lawfully rejected is still in the URL.
  wantedKind \notin {"picker", "discard"} =>
    /\ ((wantedPlan # NONE /\ Valid(wantedPlan, Resolved)) => Url.plan = wantedPlan)
    /\ ((wantedFocus # NONE /\ Valid(wantedFocus, Resolved)) => Url.focus = wantedFocus)

ScopeNonInterference ==
  /\ (drawnPlan # NONE => drawnPlan = File(admTarget))
  /\ (drawnFocus # NONE => drawnFocus = File(admTarget))
  /\ (Bound /\ Url.pin = "A" => admTarget # "A2")
  \* A hidden activity can retain an older admission across navigation.
  /\ (admissionPinnedA => admTarget # "A2")

PinAuthorityExact ==
  Bound /\ Url.pin # NONE => admTarget = Url.pin

HiddenNeverPublishesForeign ==
  activity # "visible" => drawnPlan = NONE /\ drawnFocus = NONE

================================================================
