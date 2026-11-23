---- MODULE KernelNotices ----
EXTENDS Naturals, TLC

CONSTANTS Drift, ReasonA, ReasonB, NoReason

Reasons == {ReasonA, ReasonB}
Surfaces == {"history", "banner"}
Readers == Surfaces \cup {"pea"}
Symmetry == Permutations(Reasons)

\* Conditions are reversible domain facts. A set-aside record is independent
\* of recovery. The only audience state is each surface's own opt-in.
\* firstReason, writes and lastRead are checks, not a stored notice feed.
VARIABLES conditions, setAside, optedIn, firstReason, writes, lastRead

Empty == [live |-> {}, record |-> NoReason]
NoRead == [viewer |-> "none", notices |-> Empty]

Init ==
    /\ conditions = [reason \in Reasons |-> "quiet"]
    /\ setAside = NoReason
    /\ optedIn = [surface \in Surfaces |-> FALSE]
    /\ firstReason = NoReason
    /\ writes = 0
    /\ lastRead = NoRead

AnySurfaceShows == \E surface \in Surfaces : optedIn[surface]

ShowTo(viewer) ==
    IF viewer = "pea"
    THEN Drift # "pea_follows_surface" \/ AnySurfaceShows
    ELSE optedIn[viewer]
         \/ (Drift = "show_by_default" /\ ~AnySurfaceShows)
         \/ (Drift = "peer_leaks" /\ AnySurfaceShows)

Project(viewer) ==
    IF ShowTo(viewer)
    THEN [live |-> {reason \in Reasons :
                       /\ conditions[reason] # "quiet"
                       /\ (conditions[reason] # "recovered"
                           \/ (Drift = "zombie_cache" /\ viewer \in Surfaces))},
          record |-> IF Drift = "hide_record" /\ viewer \in Surfaces
                     THEN NoReason ELSE setAside]
    ELSE Empty

Read(viewer) ==
    /\ lastRead' = [viewer |-> viewer, notices |-> Project(viewer)]
    /\ UNCHANGED <<conditions, setAside, optedIn, firstReason, writes>>

Raise(reason) ==
    /\ conditions[reason] # "active"
    /\ conditions' = [conditions EXCEPT ![reason] = "active"]
    /\ lastRead' = NoRead
    /\ UNCHANGED <<setAside, optedIn, firstReason, writes>>

Recover(reason) ==
    /\ conditions[reason] = "active"
    /\ conditions' = [conditions EXCEPT ![reason] = "recovered"]
    /\ lastRead' = NoRead
    /\ UNCHANGED <<setAside, optedIn, firstReason, writes>>

SetAside(reason) ==
    /\ firstReason' = IF firstReason = NoReason THEN reason ELSE firstReason
    /\ LET recordNow == (setAside = NoReason /\ Drift # "drop_record")
                        \/ (Drift = "rewrite_record" /\ reason = setAside)
       IN /\ setAside' = IF recordNow THEN reason ELSE setAside
          /\ writes' = IF recordNow /\ writes < 2 THEN writes + 1 ELSE writes
    /\ lastRead' = NoRead
    /\ UNCHANGED <<conditions, optedIn>>

ChooseExposure(surface) ==
    /\ optedIn' = [optedIn EXCEPT ![surface] = ~@]
    /\ lastRead' = NoRead
    /\ UNCHANGED <<conditions, setAside, firstReason, writes>>

Next ==
    \/ \E reason \in Reasons : Raise(reason) \/ Recover(reason) \/ SetAside(reason)
    \/ \E surface \in Surfaces : ChooseExposure(surface)
    \/ \E viewer \in Readers : Read(viewer)

IsSurfaceRead == lastRead.viewer \in Surfaces
OptedInRead == IsSurfaceRead /\ optedIn[lastRead.viewer]
Active == {reason \in Reasons : conditions[reason] = "active"}

KeepsFirstRecord == setAside = firstReason
NoDuplicateRecord == writes <= 1

DefaultShowsNothing ==
    (IsSurfaceRead /\ ~AnySurfaceShows) => lastRead.notices = Empty

OptInIsLocal ==
    (IsSurfaceRead /\ AnySurfaceShows /\ ~optedIn[lastRead.viewer]) => lastRead.notices = Empty

LiveFollowsCondition ==
    OptedInRead => lastRead.notices.live = Active

SetAsideShowsWhenChosen ==
    OptedInRead => lastRead.notices.record = setAside

PeaReadsDomainState ==
    lastRead.viewer = "pea" => lastRead.notices = [live |-> Active, record |-> setAside]
====
