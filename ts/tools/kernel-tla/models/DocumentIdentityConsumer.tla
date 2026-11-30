---- MODULE DocumentIdentityConsumer ----
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS Keys, OpenIds, LineageIds, Drift
ASSUME Keys # {} /\ OpenIds # {} /\ LineageIds # {}
       /\ Keys \cap OpenIds = {} /\ Keys \cap LineageIds = {}
       /\ OpenIds \cap LineageIds = {}
VARIABLES roster, sdkRoster, sessions, issued, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome, observation

stateVars == <<roster, sdkRoster, sessions, issued, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome>>
vars == <<stateVars, observation>>
\* Emitted action identity is independent of the guard or postimage a mutant corrupts.
Observed(kind, key) == observation' = <<kind, key>>
\* The observations do not affect the next input. Action properties check their emitted values.
ViewObs == <<roster, sdkRoster, sessions, issued, domains, mentions,
             lineageLog, seenLineageIds, applications, held>>
Symmetry ==
  {[value \in Keys \cup OpenIds \cup LineageIds |->
      IF value \in Keys THEN k[value] ELSE IF value \in OpenIds THEN o[value] ELSE l[value]] :
    k \in Permutations(Keys), o \in Permutations(OpenIds), l \in Permutations(LineageIds)}
\* Two concurrent sessions and one fresh incarnation for a restart.
Incarnations == 1..3
AnySession == 0
SessionChoices == Incarnations \cup {AnySession}
LiveSessions == {s \in Incarnations : sessions[s] = "open"}
Epochs == 0..Cardinality(LineageIds)
Kinds == {"save-as", "detach", "clone"}
Results == {"applied", "found", "document-closed", "ambiguous", "stale-fence"}
Fences == Incarnations \X OpenIds \X Epochs
NoTarget == <<>>
SeqSet(xs) == {xs[i] : i \in DOMAIN xs}
Blank == [k \in Keys |-> 0]
DomainNames == {"work", "parked", "tabs"}
EmptyDomains == [name \in DomainNames |-> Blank]
Rows == [key : Keys, incarnationId : Incarnations, keyEpoch : Epochs]
EventType == [lineageId : LineageIds, seq : 1..Cardinality(LineageIds),
              incarnationId : Incarnations, kind : Kinds,
              fromKey : Keys, toKey : Keys, fromFence : Fences, toFence : Fences]
Row(key, inc, epoch) == [key |-> key, incarnationId |-> inc, keyEpoch |-> epoch]
Fence(id, row) == <<row.incarnationId, id, row.keyEpoch>>
MatchingIds(key, cut) == {id \in DOMAIN cut : cut[id].key = key}
SessionIds(session, cut) == {id \in DOMAIN cut : cut[id].incarnationId = session}
TargetIds(key, session, cut) ==
  IF session = AnySession THEN MatchingIds(key, cut)
  ELSE MatchingIds(key, cut) \cap SessionIds(session, cut)
IsEmpty(key) == \A d \in DomainNames : domains[d][key] = 0
Drop(map, id) == [i \in DOMAIN map \ {id} |-> map[i]]
Put(map, id, value) == [i \in DOMAIN map \cup {id} |-> IF i = id THEN value ELSE map[i]]
Before(x, y) == x.seq < y.seq

Init ==
  /\ roster = [id \in {} |-> id]
  /\ sdkRoster = roster
  /\ sessions = [s \in Incarnations |-> IF s = 3 THEN "unissued" ELSE "open"]
  /\ issued = roster
  /\ domains = EmptyDomains
  /\ mentions = [key \in Keys |-> key]
  /\ lineageLog = <<>> /\ seenLineageIds = {} /\ applications = <<>>
  /\ held = NoTarget /\ address = <<>> /\ outcome = "idle"
  /\ observation = <<"other", 0>>

TypeOK ==
  /\ sessions \in [Incarnations -> {"open", "closed", "unissued"}]
  /\ DOMAIN issued \subseteq OpenIds
  /\ \A id \in DOMAIN issued : issued[id] \in LiveSessions
  /\ \A cut \in {roster, sdkRoster} :
       /\ DOMAIN cut \subseteq DOMAIN issued
       /\ \A id \in DOMAIN cut : cut[id] \in Rows /\ cut[id].incarnationId = issued[id]
  /\ domains \in [DomainNames -> [Keys -> 0..2]]
  /\ mentions \in [Keys -> Keys]
  /\ Len(lineageLog) <= Cardinality(LineageIds)
  /\ \A i \in DOMAIN lineageLog : lineageLog[i] \in EventType
  /\ seenLineageIds \subseteq LineageIds /\ SeqSet(applications) \subseteq LineageIds
  /\ Len(applications) <= Cardinality(LineageIds) + 1
  /\ held = NoTarget \/ held \in Keys \X SessionChoices \X Fences
  /\ address = <<>> \/ address \in {<<k>> : k \in Keys} \/ address \in Keys \X SessionChoices \X Fences
  /\ outcome \in Results \cup {"idle"}

Settled == seenLineageIds = {event.lineageId : event \in SeqSet(lineageLog)}

\* Opening a closed key uses the same admission path with a fresh ID and epoch zero.
Open(id, key, session) ==
  /\ Settled /\ id \notin DOMAIN issued
  /\ roster' = Put(roster, id, Row(key, session, 0))
  /\ sdkRoster' = roster' /\ issued' = Put(issued, id, session)
  /\ UNCHANGED <<sessions, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Close(id) ==
  /\ Settled /\ id \in DOMAIN roster
  /\ roster' = Drop(roster, id)
  /\ sdkRoster' = roster'
  /\ UNCHANGED <<sessions, issued, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

EndSession(session, restart) ==
  /\ Settled /\ (~restart \/ sessions[3] = "unissued")
  /\ sessions' = [s \in Incarnations |->
       CASE s = session -> "closed"
         [] s = 3 /\ restart -> "open"
         [] OTHER -> sessions[s]]
  /\ roster' = [id \in DOMAIN roster \ SessionIds(session, roster) |-> roster[id]]
  /\ sdkRoster' = roster'
  /\ issued' = [id \in {i \in DOMAIN issued : issued[i] # session} |-> issued[id]]
  /\ UNCHANGED <<domains, mentions, lineageLog, seenLineageIds, applications, held, address, outcome>>

LookupStatus(ids) ==
  CASE ids = {} -> "document-closed"
    [] Cardinality(ids) > 1 -> "ambiguous"
    [] OTHER -> "found"

\* Resolve each request from the current cut. Only a unique opening supplies a fence.
Capture(key, session) ==
  /\ held = NoTarget
  /\ LET ids == TargetIds(key, session, roster)
     IN /\ outcome' = LookupStatus(ids)
        /\ held' = IF outcome' = "found"
                   THEN LET id == CHOOSE id \in ids : TRUE
                        IN <<key, session, Fence(id, roster[id])>>
                   ELSE NoTarget
  /\ address' = IF Drift = "address-fence" /\ held' # NoTarget THEN held' ELSE <<key>>
  /\ UNCHANGED <<roster, sdkRoster, sessions, issued, domains, mentions,
                lineageLog, seenLineageIds, applications>>

DispatchStatus(count, fenceMatches) ==
  CASE count = 0 -> IF Drift = "apply-closed" THEN "applied" ELSE "document-closed"
    [] count > 1 -> IF Drift = "first-match" THEN "applied" ELSE "ambiguous"
    [] ~fenceMatches -> IF Drift = "ignore-fence" THEN "applied" ELSE "stale-fence"
    [] OTHER -> "applied"

DispatchResolution(key, session, targetFence, cut) ==
  LET scoped == TargetIds(key, session, cut)
      matches == IF Drift = "ignore-session" /\ scoped # {}
                 THEN MatchingIds(key, cut) ELSE scoped
      exact == \E id \in matches :
        LET openFence == Fence(id, cut[id])
        IN /\ openFence[2] = targetFence[2]
           /\ Drift = "ignore-incarnation" \/ openFence[1] = targetFence[1]
           /\ Drift = "ignore-epoch" \/ openFence[3] = targetFence[3]
  IN DispatchStatus(Cardinality(matches), exact)

Act(targetKey, session, targetFence) ==
  /\ LET host == DispatchResolution(targetKey, session, targetFence, roster)
     IN outcome' = IF host = "applied" /\ roster # sdkRoster
                   THEN DispatchResolution(targetKey, session, targetFence, sdkRoster)
                   ELSE host
  /\ domains' = IF outcome' = "applied" /\ Drift # "drop-effect"
                THEN [d \in DomainNames |-> [domains[d] EXCEPT
                       ![targetKey] = IF d = "work" /\ @ = 1 THEN 2 ELSE 1]]
                ELSE domains
  /\ held' = NoTarget
  /\ UNCHANGED <<roster, sdkRoster, sessions, issued, mentions, lineageLog,
                 seenLineageIds, applications, address>>

Dispatch == held # NoTarget /\ Act(held[1], held[2], held[3])

Read(key) ==
  /\ outcome' = LookupStatus(TargetIds(key, AnySession, roster))
  /\ address' = <<key>>
  /\ UNCHANGED <<roster, sdkRoster, sessions, issued, domains, mentions,
                lineageLog, seenLineageIds, applications, held>>

RECURSIVE MentionAddress(_, _)
MentionAddress(key, index) ==
  IF index > Len(lineageLog) \/ Drift = "no-follow" THEN key
  ELSE LET event == lineageLog[index]
           follows == event.lineageId \in seenLineageIds
                      /\ event.kind = "save-as" /\ event.fromKey = key
       IN MentionAddress(IF follows THEN event.toKey ELSE key, index + 1)

ReadMention(sentKey) == Read(MentionAddress(mentions[sentKey], 1))

Emit(kind, id, destId, toKey, lineageId) ==
  /\ id \in DOMAIN sdkRoster /\ lineageId \notin {e.lineageId : e \in SeqSet(lineageLog)}
  /\ MatchingIds(toKey, sdkRoster) = {} /\ IsEmpty(toKey)
  /\ LET old == sdkRoster[id]
         epoch == IF Drift = "keep-epoch" THEN old.keyEpoch ELSE old.keyEpoch + 1
         saveAs == kind = "save-as"
         new == Row(toKey, old.incarnationId, IF saveAs THEN epoch ELSE 0)
         event == [lineageId |-> lineageId,
                   seq |-> Len(lineageLog) + 1,
                   incarnationId |-> old.incarnationId, kind |-> kind, fromKey |-> old.key,
                   toKey |-> toKey, fromFence |-> Fence(id, old), toFence |-> Fence(destId, new)]
     IN /\ IF saveAs THEN destId = id ELSE destId \notin DOMAIN issued
        /\ sdkRoster' = Put(sdkRoster, destId, new)
        /\ issued' = Put(issued, destId, old.incarnationId)
        /\ roster' = IF Drift = "split-delivery" /\ saveAs THEN sdkRoster' ELSE roster
        /\ lineageLog' = Append(lineageLog, event)
  /\ UNCHANGED <<sessions, domains, mentions, seenLineageIds,
                applications, held, address, outcome>>

Move(map, from, to) == [map EXCEPT ![from] = 0, ![to] = map[from]]

Ingest(index) ==
  LET event == lineageLog[index]
      id == event.lineageId
      first == id \notin seenLineageIds
      moveState == event.kind = "save-as" \/ Drift = "move-provenance"
  IN IF ~first /\ Drift # "reapply"
     THEN UNCHANGED stateVars
     ELSE /\ Len(applications) <= Cardinality(LineageIds)
          /\ Drift = "out-of-order"
             \/ \A previous \in SeqSet(lineageLog) :
                  Before(previous, event) => previous.lineageId \in seenLineageIds
          /\ domains' = [d \in DomainNames |->
               IF moveState /\ (Drift # "split-move" \/ d # "parked")
               THEN Move(domains[d], event.fromKey, event.toKey)
               ELSE domains[d]]
          /\ roster' = IF ~first THEN roster ELSE
               Put(roster, event.toFence[2],
                   Row(event.toKey, event.incarnationId, event.toFence[3]))
          /\ mentions' = IF Drift = "rewrite-mention" THEN
               [mentions EXCEPT ![event.fromKey] = event.toKey] ELSE mentions
          /\ seenLineageIds' = seenLineageIds \cup {id}
          /\ applications' = Append(applications, id)
          /\ UNCHANGED <<sdkRoster, sessions, issued,
                        lineageLog, held, address, outcome>>

Next ==
  \/ /\ \/ \E id \in OpenIds, key \in Keys, session \in LiveSessions : Open(id, key, session)
        \/ \E id \in DOMAIN roster : Close(id)
        \/ \E session \in LiveSessions, restart \in BOOLEAN : EndSession(session, restart)
        \/ \E kind \in Kinds, id \in DOMAIN sdkRoster, destId \in OpenIds,
              toKey \in Keys, lineageId \in LineageIds : Emit(kind, id, destId, toKey, lineageId)
     /\ Observed("other", 0)
  \/ \E key \in Keys, session \in SessionChoices :
       Capture(key, session) /\ Observed("capture", <<key, session>>)
  \/ Dispatch /\ Observed("dispatch", 0)
  \/ \E key \in Keys : ReadMention(key) /\ Observed("mention", key)
  \/ \E index \in DOMAIN lineageLog : Ingest(index) /\ Observed("ingest", index)

Spec == Init /\ [][Next]_vars

NoFenceInAddress == [][Len(address') <= 1]_vars
MentionsStaySent == \A key \in Keys : mentions[key] = key
RekeyExactlyOnce == Len(applications) = Cardinality(seenLineageIds)
LineageInOrder ==
  /\ \A x, y \in SeqSet(lineageLog) :
       Before(x, y) /\ y.lineageId \in seenLineageIds => x.lineageId \in seenLineageIds
  /\ \A i, j \in DOMAIN applications :
       LET x == CHOOSE event \in SeqSet(lineageLog) : event.lineageId = applications[i]
           y == CHOOSE event \in SeqSet(lineageLog) : event.lineageId = applications[j]
       IN i < j /\ x.lineageId # y.lineageId => Before(x, y)
SaveAsAdvancesEpoch ==
  \A event \in SeqSet(lineageLog) :
    event.kind = "save-as" =>
      /\ SubSeq(event.fromFence, 1, 2) = SubSeq(event.toFence, 1, 2)
      /\ event.toFence[3] = event.fromFence[3] + 1

\* The SDK decides only after the published roster admits the exact fence.
ExactIds(target, cut) ==
  {id \in TargetIds(target[1], target[2], cut) : Fence(id, cut[id]) = target[3]}
DispatchCut ==
  IF Cardinality(TargetIds(held[1], held[2], roster)) = 1 /\ ExactIds(held, roster) # {}
  THEN sdkRoster ELSE roster

CaptureScopesSession ==
  [][(\A key \in Keys, session \in SessionChoices :
       Observed("capture", <<key, session>>) =>
         LET ids == {id \in DOMAIN roster : roster[id].key = key
                      /\ (session = AnySession \/ roster[id].incarnationId = session)}
         IN CASE ids = {} -> outcome' = "document-closed" /\ held' = NoTarget
              [] Cardinality(ids) > 1 -> outcome' = "ambiguous" /\ held' = NoTarget
              [] OTHER -> /\ outcome' = "found"
                          /\ \E id \in ids : held' = <<key, session, Fence(id, roster[id])>>
      )]_vars

ClosedNeverBinds ==
  [][(Observed("dispatch", 0) /\ TargetIds(held[1], held[2], DispatchCut) = {})
      => outcome' = "document-closed"]_vars
AmbiguousNeverBinds ==
  [][(Observed("dispatch", 0) /\ Cardinality(TargetIds(held[1], held[2], DispatchCut)) > 1)
      => outcome' = "ambiguous"]_vars
NoStaleBind ==
  [][(Observed("dispatch", 0) /\ Cardinality(TargetIds(held[1], held[2], DispatchCut)) = 1
       /\ ExactIds(held, DispatchCut) = {}) => outcome' = "stale-fence"]_vars

ActMutatesTarget ==
  [][(Observed("dispatch", 0) /\ Cardinality(TargetIds(held[1], held[2], roster)) = 1
       /\ ExactIds(held, roster) # {}
       /\ Cardinality(TargetIds(held[1], held[2], sdkRoster)) = 1
       /\ ExactIds(held, sdkRoster) # {})
      => /\ outcome' = "applied"
         /\ domains'.work[held[1]] # domains.work[held[1]]
         /\ \A key \in Keys \ {held[1]}, d \in DomainNames :
                domains'[d][key] = domains[d][key]]_vars

RefusalHasNoEffect ==
  [][(Observed("dispatch", 0) /\ outcome' # "applied") => domains' = domains]_vars

LineageLogIsAppendOnly ==
  [][SubSeq(lineageLog', 1, Len(lineageLog)) = lineageLog]_vars

\* Compare the actual mutation against each domain's old and new key slots.
RekeyMovesTogether ==
  [][(\A i \in DOMAIN lineageLog :
       LET e == lineageLog[i]
       IN (Observed("ingest", i) /\ e.lineageId \notin seenLineageIds /\ e.kind = "save-as") =>
            \A d \in DomainNames :
              /\ domains'[d][e.fromKey] = 0
              /\ domains'[d][e.toKey] = domains[d][e.fromKey]
              /\ \A k \in Keys \ {e.fromKey, e.toKey} : domains'[d][k] = domains[d][k]
      )]_vars

ProvenanceKeepsState ==
  [][(\A i \in DOMAIN lineageLog :
       (Observed("ingest", i) /\ lineageLog[i].kind \in {"detach", "clone"}) => domains' = domains
      )]_vars

NoDeliverClobber ==
  [][(\A i \in DOMAIN lineageLog :
       LET event == lineageLog[i]
       IN (Observed("ingest", i) /\ event.lineageId \notin seenLineageIds /\ event.kind = "save-as") =>
            IsEmpty(event.toKey)
      )]_vars

MentionFollowsSaveAs ==
  [][(\A event \in SeqSet(lineageLog) :
       (applications = <<event.lineageId>> /\ event.kind = "save-as"
        /\ Cardinality(MatchingIds(event.toKey, roster)) = 1 /\ Observed("mention", event.fromKey)) =>
          /\ address' = <<event.toKey>>
          /\ outcome' = "found"
      )]_vars
====
