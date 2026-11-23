---- MODULE RouterEntryHistory ----
EXTENDS Integers, Sequences

CONSTANTS MaxId, Drift
VARIABLES stack, cursor, nextId, place, observed, retired, event

vars == <<stack, cursor, nextId, place, observed, retired, event>>
\* Each field has two abstract lineage values. Park can change either field
\* independently of the entry, and RecordField can change the entry alone.
Fields == {"selection", "filter"}
Urls == 0..1
Empty == [field \in Fields |-> 0]
Token(id, claimed, lineage) == [id |-> id, claimed |-> claimed, lineage |-> lineage]
Entry(url, token) == [url |-> url, token |-> token]
Event(kind, arg) == [kind |-> kind, arg |-> arg]

\* Id zero is the absence of a native stamp. Model startup after claiming the
\* active entry, with one older browser entry that predates the port.
Init ==
    /\ place = Empty
    /\ stack = <<Entry(0, Token(0, FALSE, Empty)), Entry(0, Token(1, TRUE, Empty))>>
    /\ cursor = 2
    /\ nextId = 2
    /\ observed = stack[cursor].token
    /\ retired = {}
    /\ event = Event("init", 0)

Dropped == {stack[i].token.id : i \in (cursor + 1)..Len(stack)} \ {0}

Push(url) ==
    /\ nextId <= MaxId
    /\ LET position == IF Drift = "coalesce" /\ event.kind = "push" THEN cursor ELSE cursor + 1
           id == IF Drift = "same_href" /\ url = stack[cursor].url
                 THEN stack[cursor].token.id
                 ELSE IF Drift = "revive" /\ Dropped # {}
                      THEN CHOOSE i \in Dropped : TRUE ELSE nextId
           token == Token(id, TRUE, place)
       IN /\ stack' = Append(SubSeq(stack, 1, position - 1), Entry(url, token))
          /\ cursor' = position
          /\ observed' = token
    /\ nextId' = nextId + 1
    /\ retired' = retired \cup Dropped
    /\ event' = Event("push", url)
    /\ UNCHANGED place

Replace(url) ==
    /\ LET token == IF Drift = "replace_id" THEN [observed EXCEPT !.id = nextId]
                    ELSE observed
       IN /\ stack' = [stack EXCEPT ![cursor] = Entry(url, token)]
          /\ observed' = token
    /\ event' = Event("replace", url)
    /\ UNCHANGED <<cursor, nextId, place, retired>>

Reach(kind, position) ==
    /\ LET stored == stack[position].token
           unstamped == ~stored.claimed
           claim == unstamped \/ Drift = "reclaim"
       IN /\ (~claim \/ nextId <= MaxId)
          /\ cursor' = position
          /\ stack' = IF claim
                      THEN [stack EXCEPT ![position].token = Token(nextId, TRUE, place)]
                      ELSE stack
          /\ nextId' = IF claim THEN nextId + 1 ELSE nextId
          /\ observed' = CASE Drift = "reload_id" /\ kind = "reload" ->
                                  [stack'[position].token EXCEPT !.id = nextId]
                           [] Drift = "traverse_id" /\ kind # "reload" -> observed
                           [] Drift = "restore_place" /\ ~unstamped ->
                                  [stack'[position].token EXCEPT !.lineage = place]
                           [] OTHER -> stack'[position].token
    /\ event' = Event(kind, position)
    /\ UNCHANGED <<place, retired>>

Reject ==
    /\ stack' = IF Drift = "reject_writes"
                THEN [stack EXCEPT ![cursor].url = 1 - @] ELSE stack
    /\ event' = Event("reject", cursor)
    /\ UNCHANGED <<cursor, nextId, place, observed, retired>>

Park(field) ==
    /\ place' = [place EXCEPT ![field] = 1 - @]
    /\ event' = Event("park", field)
    /\ UNCHANGED <<stack, cursor, nextId, observed, retired>>

RecordField(field) ==
    /\ observed' = [observed EXCEPT !.lineage[field] = 1 - @]
    /\ stack' = [stack EXCEPT ![cursor].token = observed']
    /\ event' = Event("record", field)
    /\ UNCHANGED <<cursor, nextId, place, retired>>

Next ==
    \/ \E url \in Urls : Push(url) \/ Replace(url)
    \/ Reach("reload", cursor)
    \/ cursor > 1 /\ Reach("back", cursor - 1)
    \/ cursor < Len(stack) /\ Reach("forward", cursor + 1)
    \/ Reject
    \/ \E field \in Fields : Park(field) \/ RecordField(field)

Spec == Init /\ [][Next]_vars

ReachEvent == event'.kind \in {"reload", "back", "forward"}

PushCreatesEntry == [][event'.kind = "push" =>
    /\ cursor' = cursor + 1
    /\ Len(stack') = cursor'
    /\ SubSeq(stack', 1, cursor) = SubSeq(stack, 1, cursor)
    /\ stack'[cursor'].url = event'.arg
    /\ observed' = Token(nextId, TRUE, place)
    /\ stack'[cursor'].token = observed'
    /\ nextId' = nextId + 1]_vars

ReplaceKeepsToken == [][event'.kind = "replace" =>
    /\ cursor' = cursor
    /\ stack' = [stack EXCEPT ![cursor].url = event'.arg]
    /\ observed' = observed
    /\ nextId' = nextId]_vars

ReloadRecoversToken == [][event'.kind = "reload" =>
    /\ cursor' = cursor
    /\ event'.arg = cursor
    /\ stack' = stack
    /\ observed'.id = stack[cursor].token.id]_vars

TraversalRecoversToken == [][event'.kind \in {"back", "forward"} =>
    LET offset == IF event'.kind = "back" THEN -1 ELSE 1
        reached == stack[cursor + offset]
    IN /\ cursor' = cursor + offset
       /\ event'.arg = cursor'
       /\ observed'.id = IF reached.token.claimed THEN reached.token.id ELSE nextId]_vars

BranchNeverResurrects == [][
    /\ retired' = IF event'.kind = "push" THEN retired \cup Dropped ELSE retired
    /\ \A i \in 1..Len(stack') : stack'[i].token.id \notin retired']_vars

RejectionIsInert == [][event'.kind = "reject" =>
    UNCHANGED <<stack, cursor, nextId, place, observed, retired>>]_vars

ClaimExactlyOnce == [][ReachEvent =>
    LET position == event'.arg
        token == stack[position].token
    IN IF token.claimed
       THEN /\ stack' = stack
            /\ nextId' = nextId
       ELSE /\ stack' = [stack EXCEPT ![position].token = Token(nextId, TRUE, place)]
            /\ nextId' = nextId + 1]_vars

RestoreOwnLineage == [][ReachEvent =>
    LET token == stack[event'.arg].token
    IN /\ observed'.claimed
       /\ \A field \in Fields :
           observed'.lineage[field] = IF token.claimed THEN token.lineage[field] ELSE place[field]]_vars

====
