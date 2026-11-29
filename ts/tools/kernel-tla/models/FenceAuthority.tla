---- MODULE FenceAuthority ----
\* @audience dev-internal
\* ADR 0060 admission and attempt ordering on one receiving Revit API thread.
\* Scope: one request id, two keys, a primary open plus one local sibling per
\* incarnation, one restart, and up to two follow-up callbacks. The attempt
\* record survives process death. A restart can leave an unknown outcome.
EXTENDS Naturals, FiniteSets

CONSTANT Drift

Keys == {"A", "B"}
Fences == (1..2) \X (1..3) \X (0..1)
Rows == [key: Keys, fence: Fences]
RequestIds == {1}
NoFence == <<0, 0, 0>>
Row(key, fence) == [key |-> key, fence |-> fence]
Idle == [state |-> "idle", key |-> "", fence |-> NoFence]

\* Model digest equality as tuple equality, with two canonical payloads.
Digest(key, payload) == <<"mutate", key, payload>>
Digests == {Digest(k, p) : k \in Keys, p \in {"original", "changed"}}
NoDigest == <<"", "", "">>
Message(stage, digest, fence) == [stage |-> stage, digest |-> digest, fence |-> fence]
NoMessage == Message("empty", NoDigest, NoFence)
ReceivedMessage == Message("received", NoDigest, NoFence)
Answer(kind, value) == [kind |-> kind, value |-> value]
NoReply == Answer("none", "")
Attempt(state, digest, answer, starts, callbacks) ==
  [state |-> state, digest |-> digest, answer |-> answer,
   starts |-> starts, callbacks |-> callbacks]
NoAttempt == Attempt("empty", NoDigest, "", 0, 0)

VARIABLES primary, sibling, second, hostOpen,
          act, sent, fleetAmbiguitySeen, message, reply, attempt
world == <<primary, sibling, second, hostOpen>>
request == <<act, sent, fleetAmbiguitySeen, message, reply, attempt>>
vars == <<world, request>>
InFlight == message.stage \in {"first", "retry"}

\* primary keeps its last id while closed. The sibling reserves openId 3.
LocalOpen ==
  (IF primary.live THEN {Row(primary.key, primary.fence)} ELSE {}) \cup
  (IF sibling \in Keys THEN {Row(sibling, <<primary.fence[1], 3, 0>>)} ELSE {})

\* The second process has its own incarnation (3). Its open survives socket
\* loss. Only a published row on a connected socket participates in routing.
SecondLive ==
  IF second \in {"unpublished", "visible", "offline-open"}
  THEN {Row("A", <<3, 1, 0>>)} ELSE {}
FleetSnapshot == hostOpen \cup (IF second = "visible" THEN SecondLive ELSE {})
Matches(roster, key) == {r \in roster : r.key = key}
Unique(roster, key) == Cardinality(Matches(roster, key)) = 1
Exact(roster, key, fence) == Unique(roster, key) /\ Row(key, fence) \in roster
Refusal(roster, key, fence) ==
  IF Matches(roster, key) = {} THEN "not-found"
  ELSE IF ~Unique(roster, key) THEN "ambiguous"
  ELSE IF Row(key, fence) \notin roster THEN "stale-fence"
  ELSE ""
CheckAtRevit(key, fence) == Refusal(LocalOpen, key, fence)

Init ==
  /\ primary = [key |-> "A", fence |-> <<1, 1, 0>>, live |-> TRUE]
  /\ sibling = "unused"
  /\ second = "connected-empty"
  /\ hostOpen = LocalOpen
  /\ act = Idle
  /\ sent = FALSE
  /\ fleetAmbiguitySeen = FALSE
  /\ message = NoMessage
  /\ reply = NoReply
  /\ attempt = NoAttempt

Prepare ==
  /\ act = Idle
  /\ \E row \in LocalOpen \cap hostOpen :
       act' = [state |-> "prepared", key |-> row.key, fence |-> row.fence]
  /\ UNCHANGED <<world, sent, fleetAmbiguitySeen, message, reply, attempt>>

\* Prepare saw this row in the snapshot. A later snapshot missing it proves
\* it has ended because a native fence is never reused. Host refusal makes
\* the coarse claim "fence-refused"; the receiving process owns the reason.
HostCanRefuse ==
  \/ Row(act.key, act.fence) \notin hostOpen
  \/ (Drift = "HostEarlyRefusesLaggingAmbiguity" /\ ~Unique(hostOpen, act.key))
VisibleFleetDuplicate ==
  /\ second = "visible"
  /\ Matches(SecondLive, act.key) # {}
  /\ Cardinality(Matches(FleetSnapshot, act.key)) > 1

FenceToSend ==
  IF Drift = "HostRebindsFenceOnRetry" /\ sent /\ Unique(hostOpen, act.key)
  THEN (CHOOSE row \in Matches(hostOpen, act.key) : TRUE).fence
  ELSE act.fence

HostSend ==
  /\ act.state \in {"prepared", "admitted"}
  /\ ~InFlight /\ reply = NoReply
  /\ UNCHANGED <<world, attempt>>
  /\ IF ~sent /\ VisibleFleetDuplicate /\ Drift # "IgnoreVisibleFleetDuplicate"
     \* Fleet ambiguity defers a new send. The receiving Revit can still
     \* resolve locally, and a resend needs access to its attempt.
     THEN /\ ~fleetAmbiguitySeen
          /\ fleetAmbiguitySeen' = TRUE
          /\ UNCHANGED <<act, sent, message, reply>>
     ELSE IF HostCanRefuse /\ (~sent \/ Drift = "HostEarlyRefusalPreemptsReplay")
          THEN /\ reply' = Answer("host", "fence-refused")
               /\ act' = IF sent THEN act ELSE [act EXCEPT !.state = "refused"]
               /\ UNCHANGED <<sent, fleetAmbiguitySeen, message>>
          ELSE /\ \E payload \in (IF sent THEN {"original", "changed"} ELSE {"original"}) :
                    message' = Message(IF sent THEN "retry" ELSE "first",
                                       Digest(act.key, payload), FenceToSend)
               /\ sent' = TRUE
               /\ UNCHANGED <<act, fleetAmbiguitySeen, reply>>

LoseRequest ==
  /\ InFlight
  /\ message' = NoMessage
  /\ UNCHANGED <<world, act, sent, fleetAmbiguitySeen, reply, attempt>>

\* The experiment resends after transport loss or an attempt's lost reply.
\* A terminal refusal before any attempt ends this request slot.
LoseReply ==
  /\ reply # NoReply /\ attempt # NoAttempt
  /\ reply' = NoReply
  /\ UNCHANGED <<world, act, sent, fleetAmbiguitySeen, message, attempt>>

\* OpAttempt.cs:267-282: a committed attempt replays only in the same incarnation
\* and live openId (which in-place Save As preserves while moving keyEpoch).
\* Once that opening closes or the process restarts, a committed attempt answers
\* "ended"; a refused attempt never ran and replays its stored refusal anywhere.
OpeningStillHere(fence) ==
  \E r \in LocalOpen : r.fence[1] = fence[1] /\ r.fence[2] = fence[2]

ReplyToExistingAttempt ==
  IF message.digest # attempt.digest /\
     ~(Drift = "ReplayIgnoresDigest" /\ attempt.state = "settled")
  THEN Answer("lookup", "digest-mismatch")
  ELSE CASE attempt.state = "settled" ->
              IF attempt.answer = "applied" /\ ~OpeningStillHere(act.fence) /\
                 Drift # "ReplayAfterOpeningEnded"
              THEN Answer("lookup", "ended")
              ELSE Answer("replay", attempt.answer)
         [] attempt.state = "pending" -> Answer("lookup", "await")
         [] OTHER -> Answer("lookup", "unknown")

\* Mutations change the decision at the native gate. The checks below read
\* the actual roster and the captured fence independently of this operator.
NativeRefusal(key, fence) ==
  LET local == Matches(LocalOpen, key) IN
  IF local = {} THEN "not-found"
  ELSE IF Drift = "TrustHostCheck" THEN Refusal(hostOpen, key, fence)
  ELSE IF Cardinality(local) > 1 /\ Drift # "FirstMatchNotUnique" THEN "ambiguous"
  ELSE LET row == CHOOSE r \in local : \A other \in local : r.fence[2] <= other.fence[2]
       IN IF Drift = "SkipFence" \/
             (/\ row.fence[1] = fence[1]
              /\ (row.fence[2] = fence[2] \/ Drift = "IgnoreOpenId")
              /\ (row.fence[3] = fence[3] \/ Drift = "IgnoreKeyEpoch"))
          THEN ""
          ELSE "stale-fence"

Decline(reason) ==
  /\ reply' = Answer("native-refusal", reason)
  /\ act' = IF act.state = "prepared" THEN [act EXCEPT !.state = "refused"] ELSE act
  /\ attempt' = IF Drift = "BeginAttemptBeforeValidate" /\ attempt = NoAttempt
                THEN Attempt("pending", message.digest, "", 1, 0)
                ELSE attempt

BeginOrRefuse ==
  LET reason == NativeRefusal(act.key, message.fence) IN
  IF reason # "" THEN Decline(reason)
  ELSE /\ attempt.starts < 2
       /\ attempt' = Attempt("pending", message.digest, "", attempt.starts + 1, 0)
       /\ act' = [act EXCEPT !.state = "admitted"]
       /\ reply' = NoReply

Receive ==
  /\ InFlight /\ reply = NoReply
  /\ IF attempt = NoAttempt THEN BeginOrRefuse
     ELSE IF Drift = "ValidateBeforeReplay" /\ CheckAtRevit(act.key, message.fence) # ""
          THEN Decline(CheckAtRevit(act.key, message.fence))
          ELSE IF Drift = "RerunPendingOrUnknown" /\ message.digest = attempt.digest /\
                  attempt.state \in {"pending", "unknown"}
               THEN BeginOrRefuse
               ELSE /\ reply' = ReplyToExistingAttempt
                    /\ UNCHANGED <<act, attempt>>
  /\ message' = ReceivedMessage
  /\ UNCHANGED <<world, sent, fleetAmbiguitySeen>>

\* Each follow-up is a separate Revit turn. The original key/fence must still
\* resolve before each native turn. Recording the durable terminal is a separate
\* step after the final native turn, exposing the crash-before-terminal window.
Callback ==
  /\ act.state = "admitted" /\ attempt.state = "pending"
  /\ IF attempt.callbacks = 2
     THEN /\ attempt' = [attempt EXCEPT !.state = "settled", !.answer = "applied"]
          /\ reply' = IF ~InFlight /\ reply = NoReply
                      THEN Answer("settled", "applied") ELSE reply
     ELSE LET reason == IF Drift = "SkipCallbackFenceRecheck" THEN ""
                        ELSE NativeRefusal(act.key, act.fence)
          IN IF reason = ""
             THEN /\ attempt' = [attempt EXCEPT !.callbacks = @ + 1]
                  /\ UNCHANGED reply
             ELSE LET value == IF reason = "not-found" THEN "stale-fence" ELSE reason
                  IN /\ attempt' = [attempt EXCEPT !.state = "settled", !.answer = value]
                     /\ reply' = IF ~InFlight /\ reply = NoReply
                                 THEN Answer("settled", value) ELSE reply
  /\ UNCHANGED <<world, act, sent, fleetAmbiguitySeen, message>>

SaveAs ==
  /\ primary.live /\ primary.fence[3] = 0
  /\ \E key \in Keys :
       primary' = [primary EXCEPT !.key = key, !.fence[3] = 1]
  /\ UNCHANGED <<sibling, second, hostOpen, request>>

Close ==
  /\ primary.live
  /\ primary' = [primary EXCEPT !.live = FALSE]
  /\ UNCHANGED <<sibling, second, hostOpen, request>>

Reopen ==
  /\ ~primary.live /\ primary.fence[2] < 2
  /\ primary' = [primary EXCEPT !.live = TRUE, !.fence[2] = @ + 1, !.fence[3] = 0]
  /\ UNCHANGED <<sibling, second, hostOpen, request>>

OpenSibling ==
  /\ primary.live /\ sibling = "unused"
  /\ sibling' = primary.key
  /\ UNCHANGED <<primary, second, hostOpen, request>>

CloseSibling ==
  /\ sibling \in Keys
  /\ sibling' = "closed"
  /\ UNCHANGED <<primary, second, hostOpen, request>>

Crash ==
  /\ primary.fence[1] = 1
  /\ primary' = [primary EXCEPT !.live = FALSE, !.fence[1] = 2]
  /\ sibling' = "unused"
  /\ attempt' = IF attempt.state = "pending" THEN [attempt EXCEPT !.state = "unknown"] ELSE attempt
  /\ message' = NoMessage /\ reply' = NoReply
  /\ UNCHANGED <<second, hostOpen, act, sent, fleetAmbiguitySeen>>

SyncRoster ==
  /\ hostOpen # LocalOpen
  /\ hostOpen' = LocalOpen
  /\ UNCHANGED <<primary, sibling, second, request>>

SecondOpen ==
  /\ second \in {"connected-empty", "offline-empty"}
  /\ second' = IF second = "connected-empty" THEN "unpublished" ELSE "offline-open"
  /\ UNCHANGED <<primary, sibling, hostOpen, request>>

PublishSecond ==
  /\ second = "unpublished"
  /\ second' = "visible"
  /\ UNCHANGED <<primary, sibling, hostOpen, request>>

DropSecondSocket ==
  /\ second \in {"connected-empty", "unpublished", "visible"}
  /\ second' = IF second = "connected-empty" THEN "offline-empty" ELSE "offline-open"
  /\ UNCHANGED <<primary, sibling, hostOpen, request>>

ReconnectSecond ==
  /\ second \in {"offline-empty", "offline-open"}
  /\ second' = IF second = "offline-empty" THEN "connected-empty" ELSE "unpublished"
  /\ UNCHANGED <<primary, sibling, hostOpen, request>>

Next ==
  \/ Prepare \/ HostSend \/ LoseRequest \/ LoseReply \/ Receive \/ Callback
  \/ SaveAs \/ Close \/ Reopen \/ OpenSibling \/ CloseSibling \/ Crash \/ SyncRoster
  \/ SecondOpen \/ PublishSecond \/ DropSecondSocket \/ ReconnectSecond

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ primary \in [key: Keys, fence: (1..2) \X (1..2) \X (0..1), live: BOOLEAN]
  /\ sibling \in Keys \cup {"unused", "closed"}
  /\ second \in {"connected-empty", "unpublished", "visible", "offline-empty", "offline-open"}
  /\ hostOpen \subseteq Rows
  /\ act = Idle \/ act \in [state: {"prepared", "admitted", "refused"}, key: Keys, fence: Fences]
  /\ sent \in BOOLEAN /\ fleetAmbiguitySeen \in BOOLEAN
  /\ message \in {NoMessage, ReceivedMessage} \/
     message \in [stage: {"first", "retry"}, digest: Digests, fence: Fences]
  /\ reply = NoReply \/ reply \in [kind: {"host", "lookup", "replay", "native-refusal", "settled"},
                                   value: {"applied", "fence-refused", "digest-mismatch", "await",
                                           "unknown", "ended", "ambiguous", "not-found", "stale-fence"}]
  /\ attempt = NoAttempt \/
     /\ attempt \in [state: {"pending", "settled", "unknown"}, digest: Digests,
                     answer: {"", "applied", "ambiguous", "stale-fence"}, starts: 1..2, callbacks: 0..2]
     /\ (attempt.answer # "") = (attempt.state = "settled")
  /\ message # NoMessage => sent

\* Safety properties on transitions retain the old roster and stored answer.
\* A receipt distinguishes native intake from transport loss or crash,
\* even if intake emits no reply.
ReplayStep ==
  (InFlight /\ message' = ReceivedMessage /\ attempt # NoAttempt)
  => /\ UNCHANGED <<act, attempt>>
     /\ IF message.digest # attempt.digest
        THEN reply' = Answer("lookup", "digest-mismatch")
        ELSE /\ attempt.state = "settled" =>
                  IF attempt.answer = "applied" /\ ~OpeningStillHere(act.fence)
                  THEN reply' = Answer("lookup", "ended")
                  ELSE reply' = Answer("replay", attempt.answer)
             /\ attempt.state = "pending" => reply' = Answer("lookup", "await")
             /\ attempt.state = "unknown" => reply' = Answer("lookup", "unknown")

ReplaySoundness == [][ReplayStep]_vars

EffectStep ==
  LET admitted == act.state # "admitted" /\ act'.state = "admitted"
      ranCallback == attempt.state = "pending" /\ attempt'.callbacks > attempt.callbacks
  IN /\ admitted => Exact(LocalOpen, act.key, message.fence)
     /\ (admitted \/ ranCallback) => Exact(LocalOpen, act.key, act.fence)

NoEffectOnStaleOrAmbiguousFence == [][EffectStep]_vars

AttemptStep ==
  (attempt = NoAttempt /\ attempt' # NoAttempt) => Exact(LocalOpen, act.key, message.fence)

NoAttemptBegunBeforeValidation == [][AttemptStep]_vars

HostRefusalStep ==
  (reply = NoReply /\ reply'.kind = "host")
  => /\ attempt = NoAttempt
     /\ CheckAtRevit(act.key, act.fence) # ""

HostEarlyRefusalSound == [][HostRefusalStep]_vars

FleetDeferStep ==
  (~sent /\ VisibleFleetDuplicate) => message' = message

VisibleFleetDuplicateDeferred == [][FleetDeferStep]_vars
====
