---- MODULE RouterEntryHistory ----
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS MaxId, Drift, NoValue, Values
VARIABLES stack, cursor, nextId, place, observed, retired, loading, queue

vars == <<stack, cursor, nextId, place, observed, retired, loading, queue>>
\* Only present field values are interchangeable. NoValue is distinguished.
\* Retired ids are checker state and stay in the fingerprint for disjointness.
Symmetry == Permutations(Values)
Urls == 0..1
Lineages == Values \cup {NoValue}
Token(id, claimed, lineage) == [id |-> id, claimed |-> claimed, lineage |-> lineage]
Unstamped == Token(0, FALSE, NoValue)
Entry(url, token) == [url |-> url, token |-> token]
Request(kind, url, blocked) == [kind |-> kind, url |-> url, blocked |-> blocked]
Requests == [kind : {"push", "replace", "back", "forward"}, url : Urls, blocked : BOOLEAN]

ReadyInit ==
    /\ stack = <<Entry(0, Unstamped), Entry(0, Token(1, TRUE, NoValue))>>
    /\ cursor = 2
    /\ nextId = 2
    /\ observed = stack[cursor].token
    /\ loading = FALSE

\* The second start covers a reload of a browser entry predating this port.
Init ==
    /\ place = NoValue
    /\ retired = {}
    /\ queue = <<>>
    /\ \/ ReadyInit
       \/ /\ stack = <<Entry(0, Unstamped), Entry(0, Unstamped)>>
          /\ cursor = 2
          /\ nextId = 1
          /\ observed = Unstamped
          /\ loading = TRUE

Idle == ~loading /\ Len(queue) = 0
Top == stack[cursor].token
Dropped == {stack[i].token.id : i \in (cursor + 1)..Len(stack)} \ {0}
Ids(entries) == {entries[i].token.id : i \in 1..Len(entries)} \ {0}

Attempt(kind, url, blocked) ==
    /\ ~loading
    /\ Len(queue) < 2
    /\ (kind = "back" => blocked /\ cursor > 1 /\ url = stack[cursor - 1].url)
    /\ (kind = "forward" => blocked /\ cursor < Len(stack) /\ url = stack[cursor + 1].url)
    /\ IF Len(queue) = 0
       THEN blocked \/ kind # "push" \/ nextId <= MaxId
       ELSE /\ Head(queue).kind = "push" /\ ~Head(queue).blocked
            /\ kind = "push" /\ ~blocked /\ nextId < MaxId
    /\ queue' = Append(queue, Request(kind, url, blocked))
    /\ UNCHANGED <<stack, cursor, nextId, place, observed, retired, loading>>

CommitPush(url) ==
    /\ nextId <= MaxId
    /\ LET skip == Drift = "same_href" /\ url = stack[cursor].url
           coalesce == Drift = "coalesce" /\ Len(queue) = 2 /\ queue[2].kind = "push"
                       /\ ~queue[2].blocked
           id == CASE Drift = "revive" /\ Dropped # {} -> CHOOSE i \in Dropped : TRUE
                   [] Drift = "duplicate" -> Top.id
                   [] OTHER -> nextId
           dest == IF coalesce THEN queue[2].url ELSE url
           token == Token(id, TRUE, place)
       IN /\ stack' = IF skip THEN stack
                      ELSE Append(SubSeq(stack, 1, cursor),
                                  Entry(IF Drift = "bad_url" THEN 2 ELSE dest, token))
          /\ cursor' = IF skip THEN cursor ELSE cursor + 1
          /\ observed' = IF skip THEN observed ELSE token
          /\ nextId' = nextId + IF skip THEN 0 ELSE 1
          /\ retired' = IF skip \/ Drift = "forget_retired" THEN retired ELSE retired \cup Dropped
          /\ queue' = IF coalesce THEN <<>> ELSE Tail(queue)
    /\ UNCHANGED <<place, loading>>

CommitReplace(url) ==
    /\ LET token == IF Drift = "replace_id" THEN [Top EXCEPT !.id = nextId]
                    ELSE IF Drift = "unclaim" THEN [Top EXCEPT !.claimed = FALSE]
                    ELSE Top
       IN /\ stack' = [stack EXCEPT ![cursor] = Entry(url, token)]
          /\ observed' = token
          /\ nextId' = IF Drift = "replace_id" THEN nextId + 1 ELSE nextId
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<cursor, place, retired, loading>>

Block ==
    /\ stack' = IF Drift = "reject_writes"
                THEN [stack EXCEPT ![cursor].url = Head(queue).url] ELSE stack
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<cursor, nextId, place, observed, retired, loading>>

Decide ==
    /\ Len(queue) > 0
    /\ LET request == Head(queue)
       IN CASE request.blocked -> Block
            [] request.kind = "push" -> CommitPush(request.url)
            [] OTHER -> CommitReplace(request.url)

StartReload ==
    /\ Idle
    /\ loading' = TRUE
    /\ observed' = Unstamped
    /\ UNCHANGED <<stack, cursor, nextId, place, retired, queue>>

Reach(position, reload) ==
    /\ LET token == stack[position].token
           first == token = Unstamped
           mint == first \/ (Drift = "reclaim" /\ ~reload)
           resample == ~first /\ IF reload THEN Drift = "reload_lineage" ELSE Drift = "restore_place"
           stored == IF mint THEN Token(nextId, TRUE, place)
                     ELSE IF resample THEN [token EXCEPT !.lineage = place] ELSE token
       IN /\ (~mint \/ nextId <= MaxId)
          /\ cursor' = position
          /\ stack' = IF Drift = "traverse_url" /\ ~reload /\ ~first
                      THEN [stack EXCEPT ![position] = Entry(1 - @.url, stored)]
                      ELSE [stack EXCEPT ![position].token = stored]
          /\ nextId' = nextId + IF mint THEN 1 ELSE 0
          /\ observed' = CASE Drift = "reload_id" /\ reload -> Unstamped
                            [] Drift = "traverse_id" /\ ~reload -> observed
                            [] OTHER -> stored
    /\ loading' = FALSE
    /\ UNCHANGED <<place, retired, queue>>

FinishReload == loading /\ Reach(cursor, TRUE)
Back == Idle /\ cursor > 1 /\ Reach(cursor - 1, FALSE)
Forward == Idle /\ cursor < Len(stack) /\ Reach(cursor + 1, FALSE)

Park(value) ==
    /\ Idle
    /\ place' = value
    /\ UNCHANGED <<stack, cursor, nextId, observed, retired, loading, queue>>

RecordField(value) ==
    /\ Idle
    /\ observed' = [observed EXCEPT !.lineage = value]
    /\ stack' = [stack EXCEPT ![cursor].token = observed']
    /\ UNCHANGED <<cursor, nextId, place, retired, loading, queue>>

RawReplaceClobber ==
    /\ Idle
    /\ Drift = "raw_replace"
    /\ stack' = [stack EXCEPT ![cursor].token = Unstamped]
    /\ UNCHANGED <<cursor, nextId, place, observed, retired, loading, queue>>

Next ==
    \/ \E r \in Requests : Attempt(r.kind, r.url, r.blocked)
    \/ Decide
    \/ StartReload
    \/ FinishReload
    \/ Back
    \/ Forward
    \/ \E value \in Lineages : Park(value) \/ RecordField(value)
    \/ RawReplaceClobber

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ stack \in Seq([url : Urls, token : [id : 0..(MaxId + 1), claimed : BOOLEAN, lineage : Lineages]])
    /\ cursor \in 1..Len(stack)
    /\ nextId \in 1..(MaxId + 2)
    /\ observed \in [id : 0..(MaxId + 1), claimed : BOOLEAN, lineage : Lineages]
    /\ place \in Lineages
    /\ retired \subseteq 1..MaxId
    /\ loading \in BOOLEAN
    /\ queue \in Seq(Requests)
    /\ Len(queue) <= 2

UniqueStackIds ==
    Cardinality(Ids(stack)) = Cardinality({i \in 1..Len(stack) : stack[i].token.id # 0})

ObservedMatchesCursor ==
    IF loading THEN observed = Unstamped ELSE observed = Top /\ Top # Unstamped

RetiredDisjointFromStack == Ids(stack) \cap retired = {}

ClaimedMonotonic ==
    \A i \in 1..Len(stack) :
        LET token == stack[i].token IN
        IF token.id = 0 THEN token = Unstamped ELSE token.claimed

Consumed == Len(queue') < Len(queue)
Reached == (loading /\ ~loading') \/ (Idle /\ cursor' # cursor)

PushCreatesEntry == [][(Consumed /\ ~Head(queue).blocked /\ Head(queue).kind = "push") =>
    /\ queue' = Tail(queue)
    /\ cursor' = cursor + 1
    /\ Len(stack') = cursor'
    /\ SubSeq(stack', 1, cursor) = SubSeq(stack, 1, cursor)
    /\ stack'[cursor'].url = Head(queue).url
    /\ observed' = Token(nextId, TRUE, place)
    /\ nextId' = nextId + 1]_vars

ReplaceKeepsToken == [][(Consumed /\ ~Head(queue).blocked /\ Head(queue).kind = "replace") =>
    /\ queue' = Tail(queue)
    /\ stack' = [stack EXCEPT ![cursor].url = Head(queue).url]
    /\ UNCHANGED <<cursor, observed, nextId, retired>>]_vars

RejectionIsInert == [][(Consumed /\ Head(queue).blocked) =>
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<stack, cursor, nextId, place, observed, retired, loading>>]_vars

ClaimExactlyOnce == [][Reached =>
    LET stored == stack[cursor'].token IN
    IF stored = Unstamped
    THEN /\ stack' = [stack EXCEPT ![cursor'].token = Token(nextId, TRUE, place)]
         /\ nextId' = nextId + 1
    ELSE /\ stack'[cursor'].token.id = stored.id
         /\ nextId' = nextId]_vars

ReloadRecoversToken == [][(loading /\ ~loading') =>
    /\ cursor' = cursor
    /\ IF Top = Unstamped
       THEN observed' = Token(nextId, TRUE, place)
       ELSE /\ stack' = stack
            /\ observed' = Top]_vars

TraversalRecoversToken == [][(Idle /\ cursor' # cursor) =>
    /\ cursor' \in {cursor - 1, cursor + 1}
    /\ Len(stack') = Len(stack)
    /\ \A i \in (1..Len(stack)) \ {cursor'} : stack'[i] = stack[i]
    /\ stack'[cursor'].url = stack[cursor'].url]_vars

RestoreOwnLineage == [][Reached =>
    LET token == stack[cursor'].token IN
    observed'.lineage = IF token = Unstamped THEN place ELSE token.lineage]_vars

BranchNeverResurrects == [][(Consumed /\ ~Head(queue).blocked /\ Head(queue).kind = "push") =>
    retired' = retired \cup Dropped]_vars

====
