------------------------------ MODULE Churn ------------------------------
(* Cold-reader liveness probe for F6 question 3: a host that never         *)
(* quiesces. Two coupled domains i (inventory), p (places), each on its    *)
(* own FIFO channel of depth Cap. Every reading carries rev + the full     *)
(* host version vector vv it was published under (Muse-(a) stamp =         *)
(* Neon-(b) vv). The browser keeps the latest reading per domain (recv).   *)
(*                                                                          *)
(* Policy "latest": promote/leave settling only when recv itself is a      *)
(*   closed cut (Muse-(a) Settling, Neon-(b) CutReady). "Show settling"    *)
(*   and "hold last closed cut" share this predicate, so they starve or    *)
(*   progress together; they differ only in what is drawn meanwhile.       *)
(* Policy "buffered": the browser also keeps the readings it received and  *)
(*   promotes the newest closed cut among them. With FIFO channels that cut *)
(*   is the host cut just before the oldest undelivered reading (GStar).    *)
(*                                                                          *)
(* Unbounded churn is made finite by shifting each domain's revs, and g,   *)
(* down by their own minimum (only same-domain revs are ever compared).    *)
(* HostChurns checks the cap never silences the host.                      *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Policy, MaxR, Cap
ASSUME Policy \in {"latest", "buffered"}

D == {"i", "p"}
VARIABLES h, hg, ch, recv, promoted   \* hg = global host version g (orders cuts)
vars == <<h, hg, ch, recv, promoted>>

Msg(r, v, g) == [rev |-> r, vv |-> v, g |-> g]
Min(S)    == CHOOSE m \in S : \A x \in S : m <= x

Init == /\ h = [d \in D |-> 0] /\ hg = 0
        /\ ch = [d \in D |-> <<>>]
        /\ recv = [d \in D |-> Msg(0, [k \in D |-> 0], 0)]
        /\ promoted = FALSE

Closed(r) == \A d, k \in D : r[d].vv[k] <= r[k].rev

\* Newest host cut whose every reading has been received (FIFO prefix).
GStar(c) == IF \A d \in D : c[d] = <<>> THEN hg
            ELSE Min({Head(c[d]).g : d \in {x \in D : c[x] # <<>>}}) - 1

\* Abstraction, sound for Closed: a stamp component already <= recv[k].rev
\* stays satisfied forever (recv ratchets), so raise it to recv[k].rev.
\* recv's own g is never read, so it is pinned to the floor.
Clamp(m, isRecv) == Msg(m.rev, [k \in D |-> IF m.vv[k] < recv[k].rev THEN recv[k].rev ELSE m.vv[k]],
                        IF isRecv THEN 0 ELSE m.g)
\* Revs of domain k are only ever compared with revs of domain k, and g only
\* with g, so each is shifted down by its own minimum (finite, behaviour-
\* preserving). After Clamp, min rev of k is recv[k].rev, so h[k] - min <= Cap.
KVals(k, hh, cc, rr) ==
  {hh[k], rr[k].rev} \cup {rr[d].vv[k] : d \in D}
  \cup UNION {{cc[d][j].vv[k] : j \in DOMAIN cc[d]} : d \in D}
  \cup {cc[k][j].rev : j \in DOMAIN cc[k]}
GVals(g1, cc) == {g1 - 1} \cup UNION {{cc[d][j].g - 1 : j \in DOMAIN cc[d]} : d \in D}

HostStep(S) ==
  LET h1  == [d \in D |-> IF d \in S THEN h[d] + 1 ELSE h[d]]
      g1  == hg + 1
      raw == [d \in D |-> IF d \in S THEN Append(ch[d], Msg(h1[d], h1, g1)) ELSE ch[d]]
      ch1 == [d \in D |-> [j \in DOMAIN raw[d] |-> Clamp(raw[d][j], FALSE)]]
      r1  == [d \in D |-> Clamp(recv[d], TRUE)]
      s   == [k \in D |-> Min(KVals(k, h1, ch1, r1))]
      sg  == Min(GVals(g1, ch1))
  IN /\ \A d \in S : Len(ch[d]) < Cap
     /\ promoted' = FALSE
     /\ h' = [d \in D |-> h1[d] - s[d]]
     /\ hg' = g1 - sg
     /\ ch' = [d \in D |-> [j \in DOMAIN ch1[d] |->
                 LET m == ch1[d][j] IN Msg(m.rev - s[d], [k \in D |-> m.vv[k] - s[k]], m.g - sg)]]
     /\ recv' = [d \in D |-> Msg(r1[d].rev - s[d], [k \in D |-> r1[d].vv[k] - s[k]], 0)]
     /\ \A d \in D : h'[d] <= MaxR
     /\ hg' <= 2 * MaxR

HostAny == \E S \in {{"i"}, {"p"}, {"i", "p"}} : HostStep(S)

DeliverFrame(d) == /\ ch[d] # <<>>
              /\ recv' = [recv EXCEPT ![d] = Head(ch[d])]
              /\ ch' = [ch EXCEPT ![d] = Tail(ch[d])]
              /\ UNCHANGED <<h, hg>>

Deliver(d) ==
    /\ DeliverFrame(d)
    /\ promoted' = IF Policy = "latest" THEN Closed(recv') ELSE GStar(ch') > GStar(ch)

Next == HostAny \/ \E d \in D : Deliver(d)
Spec == Init /\ [][Next]_vars /\ \A d \in D : WF_vars(Deliver(d)) /\ WF_vars(HostAny)

TypeOK == /\ \A d \in D : h[d] \in 0..MaxR /\ Len(ch[d]) <= Cap /\ hg \in 0..2*MaxR
          /\ \A d \in D : recv[d].rev \in 0..MaxR
          /\ promoted \in BOOLEAN

Promote == (\E d \in D : DeliverFrame(d)) /\ promoted'

PromotesAvailableCut ==
    [][(\E d \in D : DeliverFrame(d) /\ GStar(ch') > GStar(ch)) => promoted']_vars

PromotesForever == []<><<Promote>>_vars
HostChurns      == []<><<HostAny>>_vars
===========================================================================
