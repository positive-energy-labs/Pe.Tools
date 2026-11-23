---- MODULE DocumentIdentityConsumer ----
EXTENDS Integers, FiniteSets, Sequences, TLC

CONSTANTS Keys, OpenIds, LineageIds, Drift
ASSUME Keys # {} /\ OpenIds # {} /\ LineageIds # {}
       /\ Keys \cap OpenIds = {} /\ Keys \cap LineageIds = {}
       /\ OpenIds \cap LineageIds = {}
VARIABLES roster, incarnation, issued, closedKey, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome

vars == <<roster, incarnation, issued, closedKey, domains, mentions,
          lineageLog, seenLineageIds, applications, held, address, outcome>>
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
DomainNames == {"work", "parked", "tabs", "threadHeads"}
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
  /\ incarnation = 1 /\ issued = {}
  /\ closedKey = {} /\ domains = EmptyDomains
  /\ mentions = [key \in Keys |-> key]
  /\ lineageLog = <<>> /\ seenLineageIds = {} /\ applications = <<>>
  /\ held = NoTarget /\ address = <<>> /\ outcome = "idle"

TypeOK ==
  /\ incarnation \in Incarnations /\ issued \subseteq OpenIds
  /\ DOMAIN roster \subseteq issued /\ \A id \in DOMAIN roster : roster[id] \in Rows
  /\ \A id \in DOMAIN roster : roster[id].incarnationId = incarnation
  /\ closedKey \subseteq Keys /\ Cardinality(closedKey) <= 1
  /\ domains \in [DomainNames -> [Keys -> 0..2]]
  /\ mentions \in [Keys -> Keys]
  /\ Len(lineageLog) <= Cardinality(LineageIds)
  /\ \A i \in DOMAIN lineageLog : lineageLog[i] \in EventType
  /\ seenLineageIds \subseteq LineageIds /\ SeqSet(applications) \subseteq LineageIds
  /\ Len(applications) <= Cardinality(LineageIds) + 1
  /\ held = NoTarget \/ held \in Keys \X Fences
  /\ address = <<>> \/ address \in {<<k>> : k \in Keys} \/ address \in Keys \X Fences
  /\ outcome \in Results \cup {"idle"}

Admit(id, key) ==
  /\ id \in OpenIds \ issued
  /\ roster' = Put(roster, id, Row(key, incarnation, 0))
  /\ issued' = issued \cup {id}

Open(id, key) ==
  /\ key \notin closedKey
  /\ Admit(id, key)
  /\ UNCHANGED <<incarnation, closedKey, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Close(id) ==
  /\ id \in DOMAIN roster
  /\ roster' = Drop(roster, id)
  /\ closedKey' = {roster[id].key}
  /\ UNCHANGED <<incarnation, issued, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Reopen(id, key) ==
  /\ key \in closedKey
  /\ Admit(id, key)
  /\ closedKey' = {}
  /\ UNCHANGED <<incarnation, domains, mentions, lineageLog,
                seenLineageIds, applications, held, address, outcome>>

Restart ==
  /\ incarnation < 2
  /\ incarnation' = incarnation + 1
  /\ roster' = [id \in {} |-> id] /\ issued' = {} /\ closedKey' = {}
  /\ UNCHANGED <<domains, mentions, lineageLog, seenLineageIds, applications, held, address, outcome>>

\* The browser obtains a fence while the key names one open document.
\* Retaining the act through close, Save As, or restart exercises stale dispatch.
Capture(key) ==
  /\ held = NoTarget /\ Cardinality(Matches(key)) = 1
  /\ LET id == CHOOSE id \in Matches(key) : TRUE
         target == <<key, Fence(id, roster[id])>>
     IN /\ held' = target
        /\ address' = IF Drift = "address-fence" THEN target ELSE <<key>>
  /\ UNCHANGED <<roster, incarnation, issued, closedKey, domains, mentions,
                lineageLog, seenLineageIds, applications, outcome>>

DispatchStatus(count, fenceMatches) ==
  CASE count = 0 -> IF Drift = "apply-closed" THEN "applied" ELSE "document-closed"
    [] count > 1 -> IF Drift = "first-match" THEN "applied" ELSE "ambiguous"
    [] ~fenceMatches -> IF Drift = "ignore-fence" THEN "applied" ELSE "stale-fence"
    [] OTHER -> "applied"

DispatchResolution(key, targetFence, cut) ==
  LET matches == MatchingIds(key, cut)
      exact == \E id \in matches : Fence(id, cut[id]) = targetFence
  IN DispatchStatus(Cardinality(matches), exact)

Act(targetKey, targetFence) ==
  /\ outcome' = DispatchResolution(targetKey, targetFence, roster)
  /\ domains' = IF outcome' = "applied" /\ Drift # "drop-effect"
                THEN [d \in DomainNames |-> [domains[d] EXCEPT
                       ![targetKey] = IF d = "work" /\ @ = 1 THEN 2 ELSE 1]]
                ELSE domains
  /\ held' = NoTarget
  /\ UNCHANGED <<roster, incarnation, issued, closedKey, mentions, lineageLog,
                 seenLineageIds, applications, address>>

Dispatch == held # NoTarget /\ Act(held[1], held[2])

Read(key) ==
  /\ outcome' = CASE Matches(key) = {} -> "document-closed"
                  [] Cardinality(Matches(key)) > 1 -> "ambiguous"
                  [] OTHER -> "found"
  /\ address' = <<key>>
  /\ UNCHANGED <<roster, incarnation, issued, closedKey, domains, mentions,
                lineageLog, seenLineageIds, applications, held>>

RECURSIVE MentionAddress(_, _)
MentionAddress(key, index) ==
  IF index > Len(lineageLog) THEN key
  ELSE LET event == lineageLog[index]
           follows == event.lineageId \in seenLineageIds
                      /\ event.kind = "save-as" /\ event.fromKey = key
       IN MentionAddress(IF follows THEN event.toKey ELSE key, index + 1)

ReadMention(sentKey) == Read(MentionAddress(mentions[sentKey], 1))

Emit(kind, id, destId, toKey, lineageId) ==
  /\ id \in DOMAIN roster /\ lineageId \notin {e.lineageId : e \in SeqSet(lineageLog)}
  /\ Matches(toKey) = {} /\ IsEmpty(toKey)
  /\ LET old == roster[id]
         epoch == IF Drift = "keep-epoch" THEN old.keyEpoch ELSE old.keyEpoch + 1
         saveAs == kind = "save-as"
         new == Row(toKey, incarnation, IF saveAs THEN epoch ELSE 0)
         event == [lineageId |-> lineageId,
                   seq |-> 1 + Cardinality({e \in SeqSet(lineageLog) : e.incarnationId = incarnation}),
                   incarnationId |-> incarnation, kind |-> kind, fromKey |-> old.key,
                   toKey |-> toKey, fromFence |-> Fence(id, old), toFence |-> Fence(destId, new)]
     IN /\ IF saveAs THEN /\ destId = id
                          /\ roster' = Put(roster, id, new)
                          /\ issued' = issued
                      ELSE Admit(destId, toKey)
        /\ lineageLog' = Append(lineageLog, event)
  /\ UNCHANGED <<incarnation, closedKey, domains, mentions, seenLineageIds,
                applications, held, address, outcome>>

Move(map, from, to) == [map EXCEPT ![from] = 0, ![to] = map[from]]

Deliver(index) ==
  LET event == lineageLog[index]
      id == event.lineageId
      first == id \notin seenLineageIds
      moveState == event.kind = "save-as" \/ Drift = "move-provenance"
  IN IF ~first /\ Drift # "reapply"
     THEN UNCHANGED vars
     ELSE /\ Len(applications) <= Cardinality(LineageIds)
          /\ Drift = "out-of-order"
             \/ \A previous \in SeqSet(lineageLog) :
                  Before(previous, event) => previous.lineageId \in seenLineageIds
          /\ domains' = [d \in DomainNames |->
               IF moveState /\ (Drift # "split-move" \/ d # "parked")
               THEN Move(domains[d], event.fromKey, event.toKey)
               ELSE domains[d]]
          /\ mentions' = IF Drift = "rewrite-mention" THEN
               [mentions EXCEPT ![event.fromKey] = event.toKey] ELSE mentions
          /\ seenLineageIds' = seenLineageIds \cup {id}
          /\ applications' = Append(applications, id)
          /\ UNCHANGED <<roster, incarnation, issued, closedKey,
                        lineageLog, held, address, outcome>>

Next ==
  \/ \E id \in OpenIds, key \in Keys : Open(id, key) \/ Reopen(id, key)
  \/ \E id \in DOMAIN roster : Close(id)
  \/ Restart
  \/ \E key \in Keys : Capture(key) \/ Read(key) \/ ReadMention(key)
  \/ Dispatch
  \/ \E kind \in Kinds, id \in DOMAIN roster, destId \in OpenIds,
        toKey \in Keys, lineageId \in LineageIds : Emit(kind, id, destId, toKey, lineageId)
  \/ \E index \in DOMAIN lineageLog : Deliver(index)

Spec == Init /\ [][Next]_vars

NoFenceInAddress == Len(address) <= 1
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

ClosedNeverBinds ==
  [][(Dispatch /\ Matches(held[1]) = {}) => outcome' = "document-closed"]_vars
AmbiguousNeverBinds ==
  [][(Dispatch /\ Cardinality(Matches(held[1])) > 1) => outcome' = "ambiguous"]_vars
NoStaleBind ==
  [][(Dispatch /\ Cardinality(Matches(held[1])) = 1
       /\ ~(\E id \in Matches(held[1]) : Fence(id, roster[id]) = held[2]))
      => outcome' = "stale-fence"]_vars

ActMutatesTarget ==
  [][(Dispatch /\ Cardinality(Matches(held[1])) = 1
       /\ (\E id \in Matches(held[1]) : Fence(id, roster[id]) = held[2]))
      => /\ outcome' = "applied"
         /\ domains'.work[held[1]] # domains.work[held[1]]
         /\ \A key \in Keys \ {held[1]}, d \in DomainNames :
                domains'[d][key] = domains[d][key]]_vars

RefusalHasNoEffect ==
  [][(Dispatch /\ outcome' # "applied") => domains' = domains]_vars

LineageLogIsAppendOnly ==
  [][SubSeq(lineageLog', 1, Len(lineageLog)) = lineageLog]_vars

\* Compare the actual mutation against all four old and new key slots.
RekeyMovesTogether ==
  [][(\A i \in DOMAIN lineageLog :
       LET e == lineageLog[i]
       IN (Deliver(i) /\ e.lineageId \notin seenLineageIds /\ e.kind = "save-as") =>
            \A d \in DomainNames :
              /\ domains'[d][e.fromKey] = 0
              /\ domains'[d][e.toKey] = domains[d][e.fromKey]
              /\ \A k \in Keys \ {e.fromKey, e.toKey} : domains'[d][k] = domains[d][k]
      )]_vars

ProvenanceKeepsState ==
  [][(\A i \in DOMAIN lineageLog :
       (Deliver(i) /\ lineageLog[i].kind \in {"detach", "clone"}) => domains' = domains
      )]_vars
====
