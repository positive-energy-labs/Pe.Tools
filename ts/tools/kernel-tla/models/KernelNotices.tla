---- MODULE KernelNotices ----
EXTENDS Naturals

CONSTANT Drift

Reasons == {"held", "failed"}

\* setAside is the domain record for one incident. optedIn belongs to the
\* surface. firstReason and writes are check-only. cached is mutant-only.
VARIABLES setAside, optedIn, firstReason, writes, cached
vars == <<setAside, optedIn, firstReason, writes, cached>>

Projection(record) == IF record = "none" THEN <<>> ELSE <<record>>

Notices ==
    IF optedIn \/ Drift = "show_by_default"
    THEN IF Drift = "cache_projection" THEN cached ELSE Projection(setAside)
    ELSE <<>>

Init ==
    /\ setAside = "none"
    /\ optedIn = FALSE
    /\ firstReason = "none"
    /\ writes = 0
    /\ cached = <<>>

SetAside(reason) ==
    /\ firstReason' = IF firstReason = "none" THEN reason ELSE firstReason
    /\ LET recordNow == (setAside = "none" /\ Drift # "drop_record")
                        \/ (Drift = "rewrite_record" /\ reason = setAside)
       IN /\ setAside' = IF recordNow THEN reason ELSE setAside
          /\ writes' = IF recordNow /\ writes < 2 THEN writes + 1 ELSE writes
    /\ cached' = IF Drift = "cache_projection" /\ optedIn
                 THEN Projection(setAside') ELSE cached
    /\ UNCHANGED optedIn

ChooseExposure ==
    /\ optedIn' = ~optedIn
    /\ UNCHANGED <<setAside, firstReason, writes, cached>>

Next == ChooseExposure \/ (\E reason \in Reasons : SetAside(reason))

KeepsFirstRecord == setAside = firstReason

NoDuplicateRecord == writes <= 1

DerivedFromCurrentState ==
    optedIn => IF setAside = "none" THEN Notices = <<>> ELSE Notices = <<setAside>>

DefaultShowsNothing == ~optedIn => Notices = <<>>
====
