---- MODULE DocumentIdentityConsumer ----
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS Keys, OpenIds, LineageIds, Drift
ASSUME Keys # {} /\ OpenIds # {} /\ LineageIds # {}
       /\ Keys \cap OpenIds = {} /\ Keys \cap LineageIds = {}
       /\ OpenIds \cap LineageIds = {}
VARIABLES roster, sdkRoster, incarnation, issued, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome, observation

stateVars == <<roster, sdkRoster, incarnation, issued, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome>>
vars == <<stateVars, observation>>
\* Emitted action identity is independent of the guard or postimage a mutant corrupts.
Observed(kind, key) == observation' = <<kind, key>>
\* The observations do not affect the next input. Action properties check their emitted values.
ViewObs == <<roster, sdkRoster, incarnation, issued, domains, mentions,
             lineageLog, seenLineageIds, applications, held>>
Symmetry ==
  {[value \in Keys \cup OpenIds \cup LineageIds |->
      IF value \in Keys THEN k[value] ELSE IF value \in OpenIds THEN o[value] ELSE l[value]] :
    k \in Permutations(Keys), o \in Permutations(OpenIds), l \in Permutations(LineageIds)}
Incarnations == 1..2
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
Matches(key) == MatchingIds(key, roster)
IsEmpty(key) == \A d \in DomainNames : domains[d][key] = 0
Drop(map, id) == [i \in DOMAIN map \ {id} |-> map[i]]
Put(map, id, value) == [i \in DOMAIN map \cup {id} |-> IF i = id THEN value ELSE map[i]]
Before(x, y) == x.incarnationId < y.incarnationId
                \/ (x.incarnationId = y.incarnationId /\ x.seq < y.seq)

Init ==
  /\ roster = [id \in {} |-> id]
  /\ sdkRoster = roster
  /\ incarnation = 1 /\ issued = {}
  /\ domains = EmptyDomains
  /\ mentions = [key \in Keys |-> key]
  /\ lineageLog = <<>> /\ seenLineageIds = {} /\ applications = <<>>
  /\ held = NoTarget /\ address = <<>> /\ outcome = "idle"
  /\ observation = <<"other", 0>>

TypeOK ==
  /\ incarnation \in Incarnations /\ issued \subseteq OpenIds
  /\ \A cut \in {roster, sdkRoster} :
       /\ DOMAIN cut \subseteq issued
       /\ \A id \in DOMAIN cut : cut[id] \in Rows /\ cut[id].incarnationId = incarnation
  /\ domains \in [DomainNames -> [Keys -> 0..2]]
  /\ mentions \in [Keys -> Keys]
  /\ Len(lineageLog) <= Cardinality(LineageIds)
  /\ \A i \in DOMAIN lineageLog : lineageLog[i] \in EventType
  /\ seenLineageIds \subseteq LineageIds /\ SeqSet(applications) \subseteq LineageIds
  /\ Len(applications) <= Cardinality(LineageIds) + 1
  /\ held = NoTarget \/ held \in Keys \X Fences
  /\ address = <<>> \/ address \in {<<k>> : k \in Keys} \/ address \in Keys \X Fences
  /\ outcome \in Results \cup {"idle"}

Settled == seenLineageIds = {event.lineageId : event \in SeqSet(lineageLog)}

\* Opening a closed key uses the same admission path with a fresh ID and epoch zero.
Open(id, key) ==
  /\ Settled /\ id \in OpenIds \ issued
  /\ roster' = Put(roster, id, Row(key, incarnation, 0))
  /\ sdkRoster' = roster' /\ issued' = issued \cup {id}
  /\ UNCHANGED <<incarnation, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Close(id) ==
  /\ Settled /\ id \in DOMAIN roster
  /\ roster' = Drop(roster, id)
  /\ sdkRoster' = roster'
  /\ UNCHANGED <<incarnation, issued, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Restart ==
  /\ Settled /\ incarnation < 2
  /\ incarnation' = incarnation + 1
  /\ roster' = [id \in {} |-> id] /\ sdkRoster' = roster' /\ issued' = {}
  /\ UNCHANGED <<domains, mentions, lineageLog, seenLineageIds, applications, held, address, outcome>>

\* The browser obtains a fence while the key names one open document.
\* Retaining the act through close, Save As, or restart exercises stale dispatch.
Capture(key) ==
  /\ held = NoTarget /\ Cardinality(Matches(key)) = 1
  /\ LET id == CHOOSE id \in Matches(key) : TRUE
         target == <<key, Fence(id, roster[id])>>
     IN /\ held' = target
        /\ address' = IF Drift = "address-fence" THEN target ELSE <<key>>
  /\ UNCHANGED <<roster, sdkRoster, incarnation, issued, domains, mentions,
                lineageLog, seenLineageIds, applications, outcome>>

DispatchStatus(count, fenceMatches) ==
  CASE count = 0 -> IF Drift = "apply-closed" THEN "applied" ELSE "document-closed"
    [] count > 1 -> IF Drift = "first-match" THEN "applied" ELSE "ambiguous"
    [] ~fenceMatches -> IF Drift = "ignore-fence" THEN "applied" ELSE "stale-fence"
    [] OTHER -> "applied"

DispatchResolution(key, targetFence, cut) ==
  LET matches == MatchingIds(key, cut)
      exact == \E id \in matches :
        LET openFence == Fence(id, cut[id])
        IN /\ openFence[2] = targetFence[2]
           /\ Drift = "ignore-incarnation" \/ openFence[1] = targetFence[1]
           /\ Drift = "ignore-epoch" \/ openFence[3] = targetFence[3]
  IN DispatchStatus(Cardinality(matches), exact)

Act(targetKey, targetFence) ==
  /\ LET host == DispatchResolution(targetKey, targetFence, roster)
     IN outcome' = IF host = "applied" /\ roster # sdkRoster
                   THEN DispatchResolution(targetKey, targetFence, sdkRoster)
                   ELSE host
  /\ domains' = IF outcome' = "applied" /\ Drift # "drop-effect"
                THEN [d \in DomainNames |-> [domains[d] EXCEPT
                       ![targetKey] = IF d = "work" /\ @ = 1 THEN 2 ELSE 1]]
                ELSE domains
  /\ held' = NoTarget
  /\ UNCHANGED <<roster, sdkRoster, incarnation, issued, mentions, lineageLog,
                 seenLineageIds, applications, address>>

Dispatch == held # NoTarget /\ Act(held[1], held[2])

Read(key) ==
  /\ outcome' = CASE Matches(key) = {} -> "document-closed"
                  [] Cardinality(Matches(key)) > 1 -> "ambiguous"
                  [] OTHER -> "found"
  /\ address' = <<key>>
  /\ UNCHANGED <<roster, sdkRoster, incarnation, issued, domains, mentions,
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
         new == Row(toKey, incarnation, IF saveAs THEN epoch ELSE 0)
         event == [lineageId |-> lineageId,
                   seq |-> 1 + Cardinality({e \in SeqSet(lineageLog) : e.incarnationId = incarnation}),
                   incarnationId |-> incarnation, kind |-> kind, fromKey |-> old.key,
                   toKey |-> toKey, fromFence |-> Fence(id, old), toFence |-> Fence(destId, new)]
     IN /\ IF saveAs THEN destId = id ELSE destId \in OpenIds \ issued
        /\ sdkRoster' = Put(sdkRoster, destId, new)
        /\ issued' = issued \cup {destId}
        /\ roster' = IF Drift = "split-delivery" /\ saveAs THEN sdkRoster' ELSE roster
        /\ lineageLog' = Append(lineageLog, event)
  /\ UNCHANGED <<incarnation, domains, mentions, seenLineageIds,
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
          /\ UNCHANGED <<sdkRoster, incarnation, issued,
                        lineageLog, held, address, outcome>>

Next ==
  \/ /\ \/ \E id \in OpenIds, key \in Keys : Open(id, key)
        \/ \E id \in DOMAIN roster : Close(id)
        \/ Restart
        \/ \E key \in Keys : Capture(key) \/ Read(key)
        \/ \E kind \in Kinds, id \in DOMAIN sdkRoster, destId \in OpenIds,
              toKey \in Keys, lineageId \in LineageIds : Emit(kind, id, destId, toKey, lineageId)
     /\ Observed("other", 0)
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
  {id \in MatchingIds(target[1], cut) : Fence(id, cut[id]) = target[2]}
DispatchCut ==
  IF Cardinality(Matches(held[1])) = 1 /\ ExactIds(held, roster) # {}
  THEN sdkRoster ELSE roster

ClosedNeverBinds ==
  [][(Observed("dispatch", 0) /\ MatchingIds(held[1], DispatchCut) = {})
      => outcome' = "document-closed"]_vars
AmbiguousNeverBinds ==
  [][(Observed("dispatch", 0) /\ Cardinality(MatchingIds(held[1], DispatchCut)) > 1)
      => outcome' = "ambiguous"]_vars
NoStaleBind ==
  [][(Observed("dispatch", 0) /\ Cardinality(MatchingIds(held[1], DispatchCut)) = 1
       /\ ExactIds(held, DispatchCut) = {}) => outcome' = "stale-fence"]_vars

ActMutatesTarget ==
  [][(Observed("dispatch", 0) /\ Cardinality(Matches(held[1])) = 1
       /\ ExactIds(held, roster) # {}
       /\ Cardinality(MatchingIds(held[1], sdkRoster)) = 1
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
        /\ Cardinality(Matches(event.toKey)) = 1 /\ Observed("mention", event.fromKey)) =>
          /\ address' = <<event.toKey>>
          /\ outcome' = "found"
      )]_vars
====
