---- MODULE DocumentSessionTiebreaker ----
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Keys, OpenIds, FirstSession, SecondSession, RestartSlot, Drift
VARIABLES sessions, roster, issued, held, outcome, observation

vars == <<sessions, roster, issued, held, outcome, observation>>
\* Outcome and observation are checked on each edge and never drive the next action.
ViewState == <<sessions, roster, issued, held>>
InitialSessions == {FirstSession, SecondSession}
Incarnations == InitialSessions \cup {RestartSlot}
AnySession == "any-session"
SessionChoices == Incarnations \cup {AnySession}
Fences == Incarnations \X OpenIds
NoTarget == <<>>

\* The initial sessions are interchangeable; the one unused restart slot is fixed.
Symmetry ==
  {[value \in Keys \cup OpenIds \cup InitialSessions |->
      IF value \in Keys THEN k[value] ELSE IF value \in OpenIds THEN o[value] ELSE s[value]] :
    k \in Permutations(Keys), o \in Permutations(OpenIds), s \in Permutations(InitialSessions)}

Init ==
  /\ sessions = [s \in Incarnations |-> IF s = RestartSlot THEN "unissued" ELSE "open"]
  /\ roster = [fence \in {} |-> fence] /\ issued = {}
  /\ held = NoTarget /\ outcome = "idle" /\ observation = <<"other">>

LiveSessions == {s \in Incarnations : sessions[s] = "open"}

TypeOK ==
  /\ sessions \in [Incarnations -> {"unissued", "open", "closed"}]
  /\ Cardinality(LiveSessions) <= 2
  /\ issued \subseteq LiveSessions \X OpenIds
  /\ DOMAIN roster \subseteq issued
  /\ roster \in [DOMAIN roster -> [key : Keys, touched : BOOLEAN]]
  /\ held = NoTarget \/ held \in Keys \X SessionChoices \X Fences
  /\ outcome \in {"idle", "found", "applied", "document-closed", "ambiguous", "stale-fence"}

\* An open ID is allocated once per incarnation. Different sessions can issue the same ID.
Open(id, key, session) ==
  LET fence == <<session, id>>
  IN /\ session \in LiveSessions /\ fence \notin issued
     /\ roster' = [f \in DOMAIN roster \cup {fence} |->
          IF f = fence THEN [key |-> key, touched |-> FALSE] ELSE roster[f]]
     /\ issued' = issued \cup {fence}
     /\ UNCHANGED <<sessions, held, outcome>>

Close(fence) ==
  /\ fence \in DOMAIN roster
  /\ roster' = [f \in DOMAIN roster \ {fence} |-> roster[f]]
  /\ UNCHANGED <<sessions, issued, held, outcome>>

EndSession(session, restart) ==
  /\ session \in LiveSessions /\ (~restart \/ sessions[RestartSlot] = "unissued")
  /\ sessions' = [s \in Incarnations |->
       CASE s = session -> "closed"
         [] s = RestartSlot /\ restart -> "open"
         [] OTHER -> sessions[s]]
  /\ roster' = [f \in {id \in DOMAIN roster : id[1] # session} |-> roster[f]]
  /\ issued' = {f \in issued : f[1] # session}
  /\ UNCHANGED <<held, outcome>>

MatchingFences(key, session) ==
  {f \in DOMAIN roster : roster[f].key = key /\ (session = AnySession \/ f[1] = session)}

Candidates(key, session, dispatch) ==
  LET scoped == MatchingFences(key, session)
  IN IF \/ Drift = "ignore-session" /\ dispatch /\ scoped # {}
        \/ Drift = "fallback-other-session" /\ scoped = {}
     THEN MatchingFences(key, AnySession)
     ELSE scoped

LookupStatus(matches) ==
  CASE matches = {} -> "document-closed"
    [] Cardinality(matches) > 1 /\ Drift # "first-match" -> "ambiguous"
    [] OTHER -> "found"

Capture(key, session) ==
  /\ held = NoTarget
  /\ observation' = <<"capture", key, session>>
  /\ LET matches == Candidates(key, session, FALSE)
     IN /\ outcome' = LookupStatus(matches)
        /\ IF outcome' = "found"
           THEN \E f \in matches : held' = <<key, session, f>>
           ELSE held' = NoTarget
  /\ UNCHANGED <<sessions, roster, issued>>

Touched(fence) == [roster EXCEPT ![fence].touched = ~@]

Act ==
  /\ held # NoTarget
  /\ observation' = <<"dispatch">>
  /\ LET matches == Candidates(held[1], held[2], TRUE)
         status == LookupStatus(matches)
         allowed == IF Drift = "ignore-fence" THEN matches ELSE matches \cap {held[3]}
     IN /\ outcome' = IF status # "found" THEN status
                      ELSE IF allowed = {} THEN "stale-fence" ELSE "applied"
        /\ IF outcome' = "applied"
           THEN \E f \in allowed : roster' = Touched(f)
           ELSE IF Drift = "write-on-refusal" /\ matches # {}
                THEN \E f \in matches : roster' = Touched(f)
                ELSE UNCHANGED roster
  /\ held' = NoTarget
  /\ UNCHANGED <<sessions, issued>>

Next ==
  \/ /\ \/ \E id \in OpenIds, key \in Keys, session \in Incarnations : Open(id, key, session)
        \/ \E fence \in DOMAIN roster : Close(fence)
        \/ \E session \in Incarnations, restart \in BOOLEAN : EndSession(session, restart)
     /\ observation' = <<"other">>
  \/ \E key \in Keys, session \in SessionChoices : Capture(key, session)
  \/ Act

Spec == Init /\ [][Next]_vars

CaptureScopesSession ==
  [][(/\ \A key \in Keys, session \in SessionChoices :
          LET matches == MatchingFences(key, session)
          IN (observation' = <<"capture", key, session>> /\ Cardinality(matches) = 1) =>
               /\ outcome' = "found"
               /\ \E f \in matches : held' = <<key, session, f>>
      /\ (observation' = <<"dispatch">> /\ MatchingFences(held[1], held[2]) = {held[3]}) =>
           /\ outcome' = "applied"
           /\ roster' = Touched(held[3])
     )]_vars

AmbiguousNeverBinds ==
  [][(/\ \A key \in Keys, session \in SessionChoices :
          (observation' = <<"capture", key, session>> /\ Cardinality(MatchingFences(key, session)) > 1)
          => outcome' = "ambiguous" /\ held' = NoTarget
      /\ (observation' = <<"dispatch">> /\ Cardinality(MatchingFences(held[1], held[2])) > 1)
         => outcome' = "ambiguous"
     )]_vars

ClosedSessionNeverFallsBack ==
  [][(/\ \A key \in Keys, session \in SessionChoices :
          (observation' = <<"capture", key, session>> /\ MatchingFences(key, session) = {})
          => outcome' = "document-closed" /\ held' = NoTarget
      /\ (observation' = <<"dispatch">> /\ MatchingFences(held[1], held[2]) = {})
         => outcome' = "document-closed"
     )]_vars

NoStaleBind ==
  [][(observation' = <<"dispatch">> /\
      LET matches == MatchingFences(held[1], held[2])
      IN Cardinality(matches) = 1 /\ held[3] \notin matches)
      => outcome' = "stale-fence"]_vars

RefusalHasNoEffect ==
  [][(observation'[1] \in {"capture", "dispatch"} /\
      outcome' \in {"document-closed", "ambiguous", "stale-fence"})
      => UNCHANGED <<sessions, issued, roster>>]_vars
====
