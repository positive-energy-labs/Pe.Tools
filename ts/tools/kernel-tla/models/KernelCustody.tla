---------------------------- MODULE KernelCustody ----------------------------
(***************************************************************************)
(* M1 KernelCustody: the IDEAL incarnation / document-lifetime / custody / *)
(* bridge serial-slot kernel.  It unifies:                                 *)
(*   TS  ts/apps/host/src/bridge.ts (registration, socket close, epoch)    *)
(*       ts/packages/host-internal/src/dispatch.ts (line, slot, reconcile) *)
(*   C#  BridgeAgent.cs, BridgeRequestPump.cs, OpRunner.cs / Touched.cs    *)
(*                                                                         *)
(* This spec encodes PERFECTION, not current code.  It forbids:            *)
(*   D4  bridge.ts:353 epoch = previousConnection ? +1 : 0 resets after a  *)
(*       loss (connection=null at bridge.ts:271).  Every attachment is     *)
(*       logged in attachLog, an independent history the allocator never  *)
(*       reads; EpochNoABA (KernelBasis!NoBasisABA) requires it to be      *)
(*       strictly increasing.  Drift="epoch_reset" is the live D4 shape.   *)
(*   D6  a duplicate-id frame never answers.  Every received frame is      *)
(*       owed/buffered/answered/lost (KernelObligation!FrameAccounting-    *)
(*       Conserved), native commits are counted apart from frames, and the *)
(*       slot stays held while any frame of its request is unreceived or  *)
(*       still running natively (SlotHeldWhileNativeWork).                 *)
(* Drift (cfg CONSTANT) selects one explicit mutant; "none" is the ideal:  *)
(*   epoch_reset         Reconnect after Drop restarts the epoch (D4)      *)
(*   timeout_frees_slot  Unsettled settles unknown AND frees the slot      *)
(*   double_commit       a duplicate mutation frame commits again          *)
(* ponytail: one pid with two sequential incarnations, one mutation, one  *)
(* read, one file with a reopen twin.  Two live pids at once, FIFO order   *)
(* and late old-socket frames are not modeled (Sol R3 H1/H2).              *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC, KernelBasis, KernelObligation

CONSTANT Drift
ASSUME Drift \in {"none", "epoch_reset", "timeout_frees_slot", "double_commit"}

NONE == "NONE"
Inc  == {"P1", "P2"}          \* two incarnations of the same pid, P2 after P1 dies
Req  == {"w1", "r1"}          \* one mutation, one read (same requestId may be resent)
Docs == {"A", "A2"}           \* A2 is the reopen twin of A: same File, new lifetime
Provenance == {"controlled", "observed", "foreign"}
MaxEpoch == 2                 \* attachments per incarnation (Register + one re-attach)
MaxFrames == 2

Kind(r)   == IF r = "w1" THEN "mutation" ELSE "read"
Target(r) == "A"              \* both requests are bound to lifetime A, never to its twin
File(d)   == "f"

VARIABLES
  alive, started,            \* Revit process incarnations
  sess, custody, conn,       \* host bridge session per incarnation
  epoch, attachLog,          \* current attachment epoch; history of every epoch issued
  refused,                   \* incarnations refused at registration (foreign checkout)
  slot,                      \* serial native slot per incarnation
  phase, rinc, outcome, uncertain, frames,   \* host-side request
  recv, owed, buffered, answered, lost,      \* revit-side frame accounting
  commits, touched,                          \* revit-side native commits + Touched verdict
  doc, docInc, fresh                         \* document lifetimes and marks

vars == <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
          phase, rinc, outcome, uncertain, frames, recv, owed, buffered,
          answered, lost, commits, touched, doc, docInc, fresh>>

TypeOK ==
  /\ alive \in [Inc -> BOOLEAN] /\ started \in [Inc -> BOOLEAN]
  /\ sess \in [Inc -> {"none", "live", "ended"}]
  /\ custody \in [Inc -> {"none"} \cup Provenance]
  /\ conn \in [Inc -> BOOLEAN]
  /\ epoch \in [Inc -> 0..MaxEpoch]
  /\ \A i \in Inc : attachLog[i] \in Seq(1..MaxEpoch) /\ Len(attachLog[i]) <= MaxEpoch
  /\ refused \subseteq Inc
  /\ slot \in [Inc -> Req \cup {NONE}]
  /\ phase \in [Req -> {"idle", "queued", "dispatched", "settled"}]
  /\ rinc \in [Req -> Inc \cup {NONE}]
  /\ outcome \in [Req -> {"none", "ok", "failed", "unknown", "refused"}]
  /\ uncertain \in [Req -> BOOLEAN]
  /\ frames \in [Req -> 0..MaxFrames] /\ recv \in [Req -> 0..MaxFrames]
  /\ owed \in [Req -> 0..MaxFrames] /\ buffered \in [Req -> 0..MaxFrames]
  /\ answered \in [Req -> 0..MaxFrames] /\ lost \in [Req -> 0..MaxFrames]
  /\ commits \in [Req -> 0..MaxFrames]
  /\ touched \in [Req -> {"pending", "none", "authorized", "unauthorized"}]
  /\ doc \in [Docs -> {"none", "open", "closed"}]
  /\ docInc \in [Docs -> Inc \cup {NONE}]
  /\ fresh \in [Docs -> BOOLEAN]

Init ==
  /\ alive = [i \in Inc |-> FALSE] /\ started = [i \in Inc |-> FALSE]
  /\ sess = [i \in Inc |-> "none"] /\ custody = [i \in Inc |-> "none"]
  /\ conn = [i \in Inc |-> FALSE]
  /\ epoch = [i \in Inc |-> 0] /\ attachLog = [i \in Inc |-> <<>>]
  /\ refused = {}
  /\ slot = [i \in Inc |-> NONE]
  /\ phase = [r \in Req |-> "idle"] /\ rinc = [r \in Req |-> NONE]
  /\ outcome = [r \in Req |-> "none"] /\ uncertain = [r \in Req |-> FALSE]
  /\ frames = [r \in Req |-> 0] /\ recv = [r \in Req |-> 0]
  /\ owed = [r \in Req |-> 0] /\ buffered = [r \in Req |-> 0]
  /\ answered = [r \in Req |-> 0] /\ lost = [r \in Req |-> 0]
  /\ commits = [r \in Req |-> 0] /\ touched = [r \in Req |-> "pending"]
  /\ doc = [d \in Docs |-> "none"] /\ docInc = [d \in Docs |-> NONE]
  /\ fresh = [d \in Docs |-> FALSE]

reqVars == <<phase, rinc, outcome, uncertain, frames, recv, owed, buffered, answered,
             lost, commits, touched>>
docVars == <<doc, docInc, fresh>>

\* Settle every request dispatched on an ended incarnation as unknown and free its slot.
EndSessions(E) ==
  /\ phase' = [r \in Req |-> IF phase[r] = "dispatched" /\ rinc[r] \in E THEN "settled" ELSE phase[r]]
  /\ outcome' = [r \in Req |-> IF phase[r] = "dispatched" /\ rinc[r] \in E THEN "unknown" ELSE outcome[r]]
  /\ slot' = [i \in Inc |-> IF i \in E THEN NONE ELSE slot[i]]

\* The epoch allocator.  Ideal: a per-session counter that only grows.  The D4 mutant
\* derives it from the (null after a loss) connection, as bridge.ts:353 does.
Attach(i, afterLoss) ==
  LET e == IF Drift = "epoch_reset" /\ afterLoss THEN 1 ELSE epoch[i] + 1 IN
  /\ Len(attachLog[i]) < MaxEpoch
  /\ epoch' = [epoch EXCEPT ![i] = e]
  /\ attachLog' = [attachLog EXCEPT ![i] = Append(@, e)]

------------------------------------------------------------------------------
\* Revit process lifecycle (same pid; a successor starts only after death).
Start(i) ==
  /\ ~started[i]
  /\ \A j \in Inc : ~alive[j]
  /\ (i = "P2") => started["P1"]
  /\ alive' = [alive EXCEPT ![i] = TRUE] /\ started' = [started EXCEPT ![i] = TRUE]
  /\ UNCHANGED <<sess, custody, conn, epoch, attachLog, refused, slot, reqVars, docVars>>

\* Registration: foreign checkout is refused (lane custody, SDK ADR 0012).
RefuseForeign(i) ==
  /\ alive[i] /\ sess[i] = "none" /\ i \notin refused
  /\ refused' = refused \cup {i}
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, slot, reqVars, docVars>>

\* A new incarnation fences every older live session of the same pid.
Register(i, prov) ==
  /\ alive[i] /\ sess[i] = "none" /\ i \notin refused
  /\ prov \in {"controlled", "observed"}
  /\ LET E == {j \in Inc : j # i /\ sess[j] = "live"} IN
     /\ sess' = [j \in Inc |-> IF j = i THEN "live" ELSE IF j \in E THEN "ended" ELSE sess[j]]
     /\ EndSessions(E)
  /\ custody' = [custody EXCEPT ![i] = prov]
  /\ conn' = [conn EXCEPT ![i] = TRUE]
  /\ Attach(i, FALSE)
  /\ UNCHANGED <<alive, started, refused, rinc, uncertain, frames, recv, owed,
                 buffered, answered, lost, commits, touched, docVars>>

\* Socket drop: the session and the occupied slot survive; marks go blind.
Drop(i) ==
  /\ conn[i]
  /\ conn' = [conn EXCEPT ![i] = FALSE]
  /\ fresh' = [d \in Docs |-> IF docInc[d] = i THEN FALSE ELSE fresh[d]]
  /\ UNCHANGED <<alive, started, sess, custody, epoch, attachLog, refused, slot, reqVars,
                 doc, docInc>>

\* Same incarnation re-attaches after a loss.
Reconnect(i) ==
  /\ alive[i] /\ sess[i] = "live" /\ ~conn[i]
  /\ conn' = [conn EXCEPT ![i] = TRUE]
  /\ Attach(i, TRUE)
  /\ UNCHANGED <<alive, started, sess, custody, refused, slot, reqVars, docVars>>

\* Same incarnation re-registers on a new socket while the old one is still current.
Replace(i) ==
  /\ alive[i] /\ sess[i] = "live" /\ conn[i]
  /\ Attach(i, FALSE)
  /\ UNCHANGED <<alive, started, sess, custody, conn, refused, slot, reqVars, docVars>>

\* Process death: its lifetimes close, in-process evidence is lost.
Die(i) ==
  /\ alive[i]
  /\ alive' = [alive EXCEPT ![i] = FALSE]
  /\ conn' = [conn EXCEPT ![i] = FALSE]
  /\ doc' = [d \in Docs |-> IF docInc[d] = i /\ doc[d] = "open" THEN "closed" ELSE doc[d]]
  /\ fresh' = [d \in Docs |-> IF docInc[d] = i THEN FALSE ELSE fresh[d]]
  /\ lost' = [r \in Req |-> IF rinc[r] = i THEN lost[r] + owed[r] + buffered[r] ELSE lost[r]]
  /\ owed' = [r \in Req |-> IF rinc[r] = i THEN 0 ELSE owed[r]]
  /\ buffered' = [r \in Req |-> IF rinc[r] = i THEN 0 ELSE buffered[r]]
  /\ UNCHANGED <<started, sess, custody, epoch, attachLog, refused, slot, phase, rinc,
                 outcome, uncertain, frames, recv, answered, commits, touched, docInc>>

\* Death evidence (pid probe or session.ended) is the only non-reply slot release.
NoticeDeath(i) ==
  /\ sess[i] = "live" /\ ~alive[i]
  /\ sess' = [sess EXCEPT ![i] = "ended"]
  /\ EndSessions({i})
  /\ UNCHANGED <<alive, started, custody, conn, epoch, attachLog, refused, rinc,
                 uncertain, frames, recv, owed, buffered, answered, lost, commits,
                 touched, docVars>>

------------------------------------------------------------------------------
\* Document lifetimes and marks.
Open(d, i) ==
  /\ alive[i] /\ doc[d] = "none"
  /\ \A e \in Docs : File(e) = File(d) => doc[e] # "open"
  /\ (d = "A2") => doc["A"] = "closed"
  /\ doc' = [doc EXCEPT ![d] = "open"] /\ docInc' = [docInc EXCEPT ![d] = i]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 reqVars, fresh>>

Observe(d) ==
  /\ doc[d] = "open" /\ conn[docInc[d]] /\ ~fresh[d]
  /\ fresh' = [fresh EXCEPT ![d] = TRUE]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 reqVars, doc, docInc>>

\* Ideal: an edit invalidates the mark at once (real code: 750ms Idling debounce, D9).
Edit(d) ==
  /\ doc[d] = "open" /\ fresh[d]
  /\ fresh' = [fresh EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 reqVars, doc, docInc>>

Close(d) ==
  /\ doc[d] = "open"
  /\ doc' = [doc EXCEPT ![d] = "closed"] /\ fresh' = [fresh EXCEPT ![d] = FALSE]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 reqVars, docInc>>

------------------------------------------------------------------------------
\* Host request line.
Enqueue(r) ==
  /\ phase[r] = "idle"
  /\ phase' = [phase EXCEPT ![r] = "queued"]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 rinc, outcome, uncertain, frames, recv, owed, buffered, answered,
                 lost, commits, touched, docVars>>

\* Dispatch takes the free slot of a live, connected session holding the exact
\* target lifetime (never its twin) with a fresh mark.  Observed custody refuses a mutation.
Dispatch(r, i) ==
  /\ phase[r] = "queued" /\ sess[i] = "live" /\ conn[i] /\ slot[i] = NONE
  /\ doc[Target(r)] = "open" /\ docInc[Target(r)] = i /\ fresh[Target(r)]
  /\ IF Kind(r) = "mutation" /\ custody[i] # "controlled"
       THEN /\ phase' = [phase EXCEPT ![r] = "settled"]
            /\ outcome' = [outcome EXCEPT ![r] = "refused"]
            /\ UNCHANGED <<slot, rinc, frames>>
       ELSE /\ phase' = [phase EXCEPT ![r] = "dispatched"]
            /\ rinc' = [rinc EXCEPT ![r] = i]
            /\ slot' = [slot EXCEPT ![i] = r]
            /\ frames' = [frames EXCEPT ![r] = 1]
            /\ UNCHANGED outcome
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused,
                 uncertain, recv, owed, buffered, answered, lost, commits, touched, docVars>>

\* A queued request whose lifetime is gone is refused, never retargeted to the twin.
RefuseGone(r) ==
  /\ phase[r] = "queued"
  /\ \/ doc[Target(r)] = "closed"
     \/ \A i \in Inc : started[i] /\ ~alive[i]
  /\ phase' = [phase EXCEPT ![r] = "settled"]
  /\ outcome' = [outcome EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 rinc, uncertain, frames, recv, owed, buffered, answered, lost,
                 commits, touched, docVars>>

\* Same requestId sent again (e.g. after a reconnect).
Resend(r) ==
  /\ phase[r] = "dispatched" /\ conn[rinc[r]] /\ frames[r] < MaxFrames
  /\ frames' = [frames EXCEPT ![r] = frames[r] + 1]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 phase, rinc, outcome, uncertain, recv, owed, buffered, answered,
                 lost, commits, touched, docVars>>

\* Revit receives a frame and owes it an answer.  Forbids D6.
RevitRecv(r) ==
  /\ rinc[r] # NONE /\ alive[rinc[r]] /\ recv[r] < frames[r]
  /\ recv' = [recv EXCEPT ![r] = recv[r] + 1]
  /\ owed' = [owed EXCEPT ![r] = owed[r] + 1]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 phase, rinc, outcome, uncertain, frames, buffered, answered, lost,
                 commits, touched, docVars>>

\* A native run finishes.  A mutation commits its effect once: a duplicate frame JOINS
\* the one OpAttempt.  The first verdict's Touched is the one that settles.
RevitFinish(r, t) ==
  /\ owed[r] > 0
  /\ t \in (IF Kind(r) = "read" THEN {"none", "unauthorized"} ELSE {"authorized"})
  /\ owed' = [owed EXCEPT ![r] = owed[r] - 1]
  /\ buffered' = [buffered EXCEPT ![r] = buffered[r] + 1]
  /\ commits' = [commits EXCEPT ![r] =
                   IF Kind(r) = "mutation" /\ (touched[r] = "pending" \/ Drift = "double_commit")
                     THEN @ + 1 ELSE @]
  /\ touched' = [touched EXCEPT ![r] = IF touched[r] = "pending" THEN t ELSE touched[r]]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 phase, rinc, outcome, uncertain, frames, recv, answered, lost, docVars>>

\* AbandonedStillRunning / TimedOut: the caller learns "uncertain"; the slot stays held.
Unsettled(r) ==
  /\ phase[r] = "dispatched" /\ owed[r] > 0 /\ conn[rinc[r]] /\ ~uncertain[r]
  /\ uncertain' = [uncertain EXCEPT ![r] = TRUE]
  /\ IF Drift = "timeout_frees_slot"
       THEN /\ phase' = [phase EXCEPT ![r] = "settled"]
            /\ outcome' = [outcome EXCEPT ![r] = "unknown"]
            /\ slot' = [slot EXCEPT ![rinc[r]] = NONE]
       ELSE UNCHANGED <<phase, outcome, slot>>
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused,
                 rinc, frames, recv, owed, buffered, answered, lost, commits, touched,
                 docVars>>

Verdict(r) ==
  IF Kind(r) = "read" /\ touched[r] = "unauthorized" THEN "failed" ELSE "ok"

\* A buffered answer crosses a live socket.  The first one settles the caller; later
\* ones are acks.  The slot is NOT released here (see ReleaseSlot).
Deliver(r) ==
  /\ buffered[r] > 0 /\ conn[rinc[r]]
  /\ buffered' = [buffered EXCEPT ![r] = buffered[r] - 1]
  /\ answered' = [answered EXCEPT ![r] = answered[r] + 1]
  /\ IF phase[r] = "dispatched"
       THEN /\ phase' = [phase EXCEPT ![r] = "settled"]
            /\ outcome' = [outcome EXCEPT ![r] = Verdict(r)]
       ELSE UNCHANGED <<phase, outcome>>
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused, slot,
                 rinc, uncertain, frames, recv, owed, lost, commits, touched, docVars>>

\* The slot frees only once the caller is settled AND no frame of the request is
\* unreceived or still running natively.
ReleaseSlot(r) ==
  /\ rinc[r] # NONE /\ slot[rinc[r]] = r /\ phase[r] = "settled"
  /\ owed[r] = 0 /\ recv[r] = frames[r]
  /\ slot' = [slot EXCEPT ![rinc[r]] = NONE]
  /\ UNCHANGED <<alive, started, sess, custody, conn, epoch, attachLog, refused,
                 reqVars, docVars>>

Done ==
  /\ \A r \in Req : phase[r] = "settled"
  /\ \A i \in Inc : started[i] /\ ~alive[i] /\ sess[i] # "live"
  /\ UNCHANGED vars

Next ==
  \/ \E i \in Inc : \/ Start(i) \/ RefuseForeign(i) \/ Drop(i) \/ Reconnect(i)
                    \/ Replace(i) \/ Die(i) \/ NoticeDeath(i)
                    \/ \E p \in Provenance : Register(i, p)
  \* ponytail: marks only matter on the target lifetime; A2 exists to prove no retarget.
  \/ Observe("A") \/ Edit("A")
  \/ \E d \in Docs : \/ Close(d) \/ \E i \in Inc : Open(d, i)
  \/ \E r \in Req : \/ Enqueue(r) \/ RefuseGone(r) \/ Resend(r) \/ RevitRecv(r)
                    \/ Unsettled(r) \/ Deliver(r) \/ ReleaseSlot(r)
                    \/ \E i \in Inc : Dispatch(r, i)
                    \/ \E t \in {"none", "authorized", "unauthorized"} : RevitFinish(r, t)
  \/ Done

\* ponytail: safety only.  Progress (every owed frame is answered while the process lives)
\* needs fairness conditioned on survival and connectivity; add it as a separate PROPERTY cfg.
Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------------
\* Invariants.
NoForeignCustody == \A i \in Inc : custody[i] # "foreign" /\ (i \in refused => sess[i] = "none")

ObservedNeverMutates ==
  \A r \in Req : (Kind(r) = "mutation" /\ (phase[r] = "dispatched" \/ commits[r] > 0))
                   => custody[rinc[r]] = "controlled"

SerialNativeSlot ==
  \A i \in Inc : Cardinality({r \in Req : phase[r] = "dispatched" /\ rinc[r] = i}) <= 1

EpochBases(i) == [k \in 1..Len(attachLog[i]) |-> MkBasis(0, attachLog[i][k], 0)]

\* Every attachment of an incarnation is issued a strictly newer epoch (no ABA, KernelBasis).
EpochNoABA == \A i \in Inc : NoBasisABA(EpochBases(i))

\* The current epoch is the last one issued; an attached session has one.
EpochCurrent ==
  \A i \in Inc : IF attachLog[i] = <<>> THEN epoch[i] = 0
                 ELSE epoch[i] = attachLog[i][Len(attachLog[i])] /\ epoch[i] >= 1

IncarnationFence ==
  /\ Cardinality({i \in Inc : sess[i] = "live"}) <= 1
  /\ \A r \in Req : phase[r] = "dispatched" =>
        /\ sess[rinc[r]] = "live"
        /\ docInc[Target(r)] = rinc[r]

SlotHeldWhileUncertain ==
  /\ \A r \in Req : phase[r] = "dispatched" => slot[rinc[r]] = r
  /\ \A i \in Inc : slot[i] # NONE => phase[slot[i]] \in {"dispatched", "settled"}
                                      /\ rinc[slot[i]] = i

\* No other request can take a live session's slot while native work for r may still run.
SlotHeldWhileNativeWork ==
  \A r \in Req : (rinc[r] # NONE /\ sess[rinc[r]] = "live"
                  /\ (owed[r] > 0 \/ recv[r] < frames[r]))
                   => slot[rinc[r]] = r

DuplicateReadSafe ==
  \A r \in Req : FrameAccountingConserved(recv[r], owed[r], buffered[r], answered[r], lost[r])

DuplicateMutationNeverCommitsTwice == \A r \in Req : commits[r] <= 1

TouchedHonest ==
  \A r \in Req : /\ (outcome[r] \in {"ok", "failed"}) => touched[r] # "pending"
                 /\ (Kind(r) = "read" /\ outcome[r] = "ok") => touched[r] = "none"

BlindOnDetach ==
  \A d \in Docs : fresh[d] => doc[d] = "open" /\ conn[docInc[d]]

\* Action property (cfg PROPERTY): an epoch only ratchets forward (KernelBasis!BasisRatchets).
EpochNeverDecreases ==
  [][\A i \in Inc : BasisRatchets(MkBasis(0, epoch[i], 0), MkBasis(0, epoch'[i], 0))]_vars
=============================================================================
