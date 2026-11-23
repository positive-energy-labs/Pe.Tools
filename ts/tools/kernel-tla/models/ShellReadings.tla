------------------------ MODULE ShellReadings ------------------------
(************************************************************************)
(* F6: Cross-domain reading consistency between Pe.Host and browser.    *)
(*                                                                      *)
(* Models four separately published host domains over independent       *)
(* bounded FIFO channels:                                               *)
(*   - inv: open docs + active doc (root domain)                        *)
(*   - plc: Places (follow vs pin doc) -> resolves against inv (Case 1) *)
(*   - thr: Threads (live vs archived) (root domain)                    *)
(*   - att: Attention (held notices per thread) -> against thr (Case 3) *)
(*                                                                      *)
(* Each reading carries the host version vector from one snapshot.     *)
(* Delivery promotes the newest buffered closed cut. Churn.tla checks  *)
(* progress under a host that never quiesces.                           *)
(*                                                                      *)
(* Uses shared laws KernelBasis (Law 1) and KernelObligation (Law 2).   *)
(************************************************************************)
EXTENDS Integers, Naturals, Sequences, FiniteSets, TLC,
        KernelBasis, KernelObligation

CONSTANTS Mutant, MaxRev, MaxG, ChanCap

Domains == {"inv", "plc", "thr", "att"}
Places  == {"p1", "p2"}
Docs    == {"d1", "d2"}
Threads == {"t1", "t2"}

OtherDoc(d) == IF d = "d1" THEN "d2" ELSE "d1"

RevBasis(r) == MkBasis(1, 1, r)

ZeroVV == [d \in Domains |-> 0]

BoundDoc(plcRec, activeDoc) ==
    IF plcRec.mode = "follow" THEN activeDoc ELSE plcRec.pinDoc

VARIABLES
    \* Host truth
    g,          \* global host version 0..MaxG
    hRev,       \* [Domains -> 0..MaxRev]
    hActiveDoc, \* Docs
    hPlc,       \* [Places -> [mode: {"follow","pin"}, pinDoc: Docs]]
    hThr,       \* [Threads -> {"live","archived"}]
    hAtt,       \* [Threads -> {"none","held"}]
    hist,       \* Seq([Domains -> 0..MaxRev]), hist[k+1] = hRev at host version k

    \* Independent bounded FIFO channels, one per domain
    ch,         \* [Domains -> Seq(Msg)]

    \* Browser state
    bRecv,      \* [Domains -> Msg] latest received per domain (Law 1 ratchet)
    bPending,   \* undrawn readings per domain
    bDisp,      \* [Domains -> Msg] currently displayed per domain

    \* Browser act & host settlement (Law 2 settle-once on commit)
    actState,   \* "idle" | "pending" | "committed" | "refused"
    act         \* record of current/last act

vars == <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, ch, bRecv, bPending, bDisp, actState, act>>

------------------------------------------------------------------------
(* Helpers *)

HostBoundDoc(p) == BoundDoc(hPlc[p], hActiveDoc)
DispBoundDoc(p) == BoundDoc(bDisp["plc"].val[p], bDisp["inv"].val)

DispRevTuple == [d \in Domains |-> bDisp[d].rev]

MkMsg(rev, val, vv) ==
    [rev |-> rev, val |-> val, vv |-> vv]

CutReady(cut) ==
    \A d \in Domains : \A k \in Domains : cut[d].vv[k] <= cut[k].rev

AvailableCuts(pending) ==
    LET choices == [d \in Domains |-> pending[d] \cup {bDisp[d]}]
    IN { [inv |-> i, plc |-> p, thr |-> t, att |-> a] :
         i \in choices["inv"], p \in choices["plc"],
         t \in choices["thr"], a \in choices["att"] }

Dominates(cut, other) == \A d \in Domains : cut[d].rev >= other[d].rev

NewestClosedCut(pending) ==
    LET closed == {cut \in AvailableCuts(pending) : CutReady(cut)}
    IN CHOOSE cut \in closed : \A other \in closed : Dominates(cut, other)

DisplayStale == \E d \in Domains : bRecv[d].rev > bDisp[d].rev

EmptyAct ==
    [kind |-> "none", place |-> "p1", doc |-> "d1", thread |-> "t1",
     revs |-> ZeroVV, committedHostDoc |-> "d1"]

------------------------------------------------------------------------
(* Initial State *)

InitPlc == [p1 |-> [mode |-> "follow", pinDoc |-> "d1"],
            p2 |-> [mode |-> "pin",    pinDoc |-> "d2"]]

InitThr == [t1 |-> "live", t2 |-> "live"]
InitAtt == [t1 |-> "held", t2 |-> "none"]

InitMsg(d) ==
    CASE d = "inv" -> MkMsg(0, "d1", ZeroVV)
      [] d = "plc" -> MkMsg(0, InitPlc, ZeroVV)
      [] d = "thr" -> MkMsg(0, InitThr, ZeroVV)
      [] d = "att" -> MkMsg(0, InitAtt, ZeroVV)

Init ==
    /\ g = 0
    /\ hRev = ZeroVV
    /\ hActiveDoc = "d1"
    /\ hPlc = InitPlc
    /\ hThr = InitThr
    /\ hAtt = InitAtt
    /\ hist = << ZeroVV >>
    /\ ch = [d \in Domains |-> << >>]
    /\ bRecv = [d \in Domains |-> InitMsg(d)]
    /\ bPending = [d \in Domains |-> {}]
    /\ bDisp = [d \in Domains |-> InitMsg(d)]
    /\ actState = "idle"
    /\ act = EmptyAct

------------------------------------------------------------------------
(* Host Mutations — atomic on host, published on per-domain channels *)

\* Case 1 trigger: atomically pin Place p to current active doc AND
\* switch active doc to the other doc. Host binding for p stays unchanged!
HostPinAndSwitch(p) ==
    /\ g < MaxG
    /\ hPlc[p].mode = "follow"
    /\ hRev["inv"] < MaxRev /\ hRev["plc"] < MaxRev
    /\ Len(ch["inv"]) < ChanCap /\ Len(ch["plc"]) < ChanCap
    /\ LET newActive == OtherDoc(hActiveDoc)
           newPlc    == [hPlc EXCEPT ![p] = [mode |-> "pin", pinDoc |-> hActiveDoc]]
           newRev    == [hRev EXCEPT !["inv"] = hRev["inv"] + 1,
                                     !["plc"] = hRev["plc"] + 1]
       IN /\ g' = g + 1
          /\ hActiveDoc' = newActive
          /\ hPlc' = newPlc
          /\ hRev' = newRev
          /\ hist' = Append(hist, newRev)
          /\ ch' = [ch EXCEPT
                      !["inv"] = Append(ch["inv"], MkMsg(newRev["inv"], newActive, newRev)),
                      !["plc"] = Append(ch["plc"], MkMsg(newRev["plc"], newPlc, newRev))]
          /\ UNCHANGED <<hThr, hAtt, bRecv, bPending, bDisp, actState, act>>

\* Single-domain inventory change: switch active doc.
HostSwitchActive ==
    /\ g < MaxG
    /\ hRev["inv"] < MaxRev
    /\ Len(ch["inv"]) < ChanCap
    /\ LET newActive == OtherDoc(hActiveDoc)
           newRev    == [hRev EXCEPT !["inv"] = hRev["inv"] + 1]
       IN /\ g' = g + 1
          /\ hActiveDoc' = newActive
          /\ hRev' = newRev
          /\ hist' = Append(hist, newRev)
          /\ ch' = [ch EXCEPT
                      !["inv"] = Append(ch["inv"], MkMsg(newRev["inv"], newActive, newRev))]
          /\ UNCHANGED <<hPlc, hThr, hAtt, bRecv, bPending, bDisp, actState, act>>

\* Single-domain places change: toggle follow <-> pin current active doc.
HostChangePlace(p) ==
    /\ g < MaxG
    /\ hRev["plc"] < MaxRev
    /\ Len(ch["plc"]) < ChanCap
    /\ LET newEntry == IF hPlc[p].mode = "follow"
                       THEN [mode |-> "pin", pinDoc |-> hActiveDoc]
                       ELSE [mode |-> "follow", pinDoc |-> hActiveDoc]
           newPlc   == [hPlc EXCEPT ![p] = newEntry]
           newRev   == [hRev EXCEPT !["plc"] = hRev["plc"] + 1]
       IN /\ g' = g + 1
          /\ hPlc' = newPlc
          /\ hRev' = newRev
          /\ hist' = Append(hist, newRev)
          /\ ch' = [ch EXCEPT
                      !["plc"] = Append(ch["plc"], MkMsg(newRev["plc"], newPlc, newRev))]
          /\ UNCHANGED <<hActiveDoc, hThr, hAtt, bRecv, bPending, bDisp, actState, act>>

\* Case 3 trigger: atomically archive live thread t and clear any held notice.
HostArchiveThread(t) ==
    /\ g < MaxG
    /\ hThr[t] = "live"
    /\ hRev["thr"] < MaxRev
    /\ Len(ch["thr"]) < ChanCap
    /\ LET attChanges == (hAtt[t] = "held")
           newThr     == [hThr EXCEPT ![t] = "archived"]
           newAtt     == [hAtt EXCEPT ![t] = "none"]
           newRev     == IF attChanges
                         THEN [hRev EXCEPT !["thr"] = hRev["thr"] + 1,
                                           !["att"] = hRev["att"] + 1]
                         ELSE [hRev EXCEPT !["thr"] = hRev["thr"] + 1]
       IN /\ (attChanges => (hRev["att"] < MaxRev /\ Len(ch["att"]) < ChanCap))
          /\ g' = g + 1
          /\ hThr' = newThr
          /\ hAtt' = newAtt
          /\ hRev' = newRev
          /\ hist' = Append(hist, newRev)
          /\ ch' = IF attChanges
                   THEN [ch EXCEPT
                           !["thr"] = Append(ch["thr"], MkMsg(newRev["thr"], newThr, newRev)),
                           !["att"] = Append(ch["att"], MkMsg(newRev["att"], newAtt, newRev))]
                   ELSE [ch EXCEPT
                           !["thr"] = Append(ch["thr"], MkMsg(newRev["thr"], newThr, newRev))]
          /\ UNCHANGED <<hActiveDoc, hPlc, bRecv, bPending, bDisp, actState, act>>

\* Single-domain attention change: clear or raise a held notice on a live thread.
HostToggleHeld(t) ==
    /\ g < MaxG
    /\ hThr[t] = "live"
    /\ hRev["att"] < MaxRev
    /\ Len(ch["att"]) < ChanCap
    /\ LET newAtt == [hAtt EXCEPT ![t] = IF hAtt[t] = "held" THEN "none" ELSE "held"]
           newRev == [hRev EXCEPT !["att"] = hRev["att"] + 1]
       IN /\ g' = g + 1
          /\ hAtt' = newAtt
          /\ hRev' = newRev
          /\ hist' = Append(hist, newRev)
          /\ ch' = [ch EXCEPT
                      !["att"] = Append(ch["att"], MkMsg(newRev["att"], newAtt, newRev))]
          /\ UNCHANGED <<hActiveDoc, hPlc, hThr, bRecv, bPending, bDisp, actState, act>>

------------------------------------------------------------------------
(* Channel Delivery — independent FIFO per domain, Law 1 ratchet *)

Buffer(d, msg) ==
    IF BasisLt(RevBasis(bRecv[d].rev), RevBasis(msg.rev))
    THEN [bPending EXCEPT ![d] = @ \cup {msg}]
    ELSE bPending

Deliver(d) ==
    /\ Len(ch[d]) > 0
    /\ LET msg == Head(ch[d])
           accepted == BasisLt(RevBasis(bRecv[d].rev), RevBasis(msg.rev))
           pending == Buffer(d, msg)
           newRecv == IF accepted THEN [bRecv EXCEPT ![d] = msg] ELSE bRecv
           cut == CASE Mutant = "partial_cut" -> newRecv
                     [] Mutant = "latest_only" -> IF CutReady(newRecv) THEN newRecv ELSE bDisp
                     [] OTHER -> NewestClosedCut(pending)
       IN /\ ch' = [ch EXCEPT ![d] = Tail(ch[d])]
          /\ bRecv' = newRecv
          /\ bDisp' = cut
          /\ bPending' = [k \in Domains |-> {m \in pending[k] : m.rev > cut[k].rev}]
          /\ UNCHANGED <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, actState, act>>

------------------------------------------------------------------------
(* Browser Act Dispatch, Host Commit/Refuse, and Retry *)

DispatchPlaceAct(p) ==
    /\ actState = "idle"
    /\ actState' = "pending"
    /\ act' = [kind             |-> "place",
               place            |-> p,
               doc              |-> DispBoundDoc(p),
               thread           |-> "t1",
               revs             |-> DispRevTuple,
               committedHostDoc |-> "d1"]
    /\ UNCHANGED <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, ch, bRecv, bPending, bDisp>>

DispatchThreadAct(t) ==
    /\ actState = "idle"
    /\ bDisp["thr"].val[t] = "live"
    /\ bDisp["att"].val[t] = "held"
    /\ actState' = "pending"
    /\ act' = [kind             |-> "thread",
               place            |-> "p1",
               doc              |-> "d1",
               thread           |-> t,
               revs             |-> DispRevTuple,
               committedHostDoc |-> "d1"]
    /\ UNCHANGED <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, ch, bRecv, bPending, bDisp>>

HostActGuard ==
    IF Mutant = "single_rev" THEN
        \* Round 5 Case 6 bug: host checks ONLY the act's own domain revision.
        IF act.kind = "place"
        THEN BasisAdmitted(RevBasis(act.revs["plc"]), RevBasis(hRev["plc"]))
        ELSE BasisAdmitted(RevBasis(act.revs["thr"]), RevBasis(hRev["thr"]))
    ELSE
        \* Full cross-domain basis check (Law 1 BasisAdmitted on all read domains).
        IF act.kind = "place"
        THEN /\ BasisAdmitted(RevBasis(act.revs["inv"]), RevBasis(hRev["inv"]))
             /\ BasisAdmitted(RevBasis(act.revs["plc"]), RevBasis(hRev["plc"]))
        ELSE /\ BasisAdmitted(RevBasis(act.revs["thr"]), RevBasis(hRev["thr"]))
             /\ BasisAdmitted(RevBasis(act.revs["att"]), RevBasis(hRev["att"]))

HostHandleAct ==
    /\ actState = "pending"
    /\ IF HostActGuard
       THEN /\ actState' = "committed"
            /\ act' = [act EXCEPT !.committedHostDoc = HostBoundDoc(act.place)]
       ELSE /\ actState' = "refused"
            /\ UNCHANGED act
    /\ UNCHANGED <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, ch, bRecv, bPending, bDisp>>

BrowserRetryAct ==
    /\ actState = "refused"
    /\ actState' = "idle"
    /\ UNCHANGED <<g, hRev, hActiveDoc, hPlc, hThr, hAtt, hist, ch, bRecv, bPending, bDisp, act>>

------------------------------------------------------------------------
(* Next-State Relation & Specifications *)

HostStep ==
    \/ (\E p \in Places : HostPinAndSwitch(p) \/ HostChangePlace(p))
    \/ HostSwitchActive
    \/ (\E t \in Threads : HostArchiveThread(t) \/ HostToggleHeld(t))

BrowserStep ==
    \/ (\E d \in Domains : Deliver(d))
    \/ (\E p \in Places : DispatchPlaceAct(p))
    \/ (\E t \in Threads : DispatchThreadAct(t))
    \/ HostHandleAct
    \/ BrowserRetryAct

Wait == UNCHANGED vars

Next == HostStep \/ BrowserStep \/ Wait

Spec == Init /\ [][Next]_vars

\* Fairness for quiescence liveness: weak fairness on all channel deliveries,
\* retry, place-act dispatch (at least p1), and host act handling.
Fairness ==
    /\ \A d \in Domains : WF_vars(Deliver(d))
    /\ WF_vars(BrowserRetryAct)
    /\ WF_vars(DispatchPlaceAct("p1"))
    /\ WF_vars(HostHandleAct)

SpecLive == Spec /\ Fairness

------------------------------------------------------------------------
(* Type Invariant *)

PlcRecs == [mode: {"follow","pin"}, pinDoc: Docs]

TypeOK ==
    /\ g \in 0..MaxG
    /\ hRev \in [Domains -> 0..MaxRev]
    /\ hActiveDoc \in Docs
    /\ hPlc \in [Places -> PlcRecs]
    /\ hThr \in [Threads -> {"live","archived"}]
    /\ hAtt \in [Threads -> {"none","held"}]
    /\ Len(hist) = g + 1
    /\ \A d \in Domains : Len(ch[d]) <= ChanCap
    /\ actState \in {"idle", "pending", "committed", "refused"}

------------------------------------------------------------------------
(* Safety Invariants *)

DisplayExisted ==
    \E k \in 1..Len(hist) : hist[k] = DispRevTuple

DisplayClosed == CutReady(bDisp)

StaleExactlyWhenPending ==
    DisplayStale <=> (\E d \in Domains : bPending[d] # {})

\* 2a. NoTornActBasis: no act commits whose coupled basis combination
\*     never existed on the host.
NoTornActBasis ==
    actState = "committed" =>
      IF act.kind = "place"
      THEN \E k \in 1..Len(hist) :
             hist[k]["inv"] = act.revs["inv"] /\ hist[k]["plc"] = act.revs["plc"]
      ELSE \E k \in 1..Len(hist) :
             hist[k]["thr"] = act.revs["thr"] /\ hist[k]["att"] = act.revs["att"]

\* 2b. NoWrongDocCommit: no place act commits against a doc other than
\*     the one the host had bound for that Place at commit time.
NoWrongDocCommit ==
    (actState = "committed" /\ act.kind = "place") =>
      act.doc = act.committedHostDoc

HeldOnlyOnLiveThread ==
    \A t \in Threads :
        bDisp["att"].val[t] = "held" => bDisp["thr"].val[t] = "live"

------------------------------------------------------------------------
(* Action & Temporal Properties *)

\* Law 1 (KernelBasis): browser received revisions ratchet monotonically.
RatchetLaw ==
    [][\A d \in Domains :
        BasisRatchets(RevBasis(bRecv[d].rev), RevBasis(bRecv'[d].rev))]_vars

PromotesNewestAvailable ==
    [][\A d \in Domains : Deliver(d) =>
        \A cut \in AvailableCuts(Buffer(d, Head(ch[d]))) :
            CutReady(cut) => Dominates(bDisp', cut)]_vars

\* Law 2 (KernelObligation): once committed, an act settles once.
SettleOnce ==
    [][actState = "committed" => actState' = "committed" /\ act' = act]_vars

EventuallyRetryCommits ==
    [](actState = "refused" => <>(actState = "committed"))

\* The cold review replaced <> (which was already true at Init).
StrongConverge == <>[](DispRevTuple = hRev)

========================================================================
