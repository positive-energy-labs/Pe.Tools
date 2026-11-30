---- MODULE DocumentIdentityRetry ----
EXTENDS Integers, DocumentSessionTiebreaker

CONSTANTS SharedKey, FirstOpen, SecondOpen
VARIABLE step

RetryInit == Init /\ step = 0
RetryNext ==
  IF step = 8 THEN UNCHANGED <<vars, step>>
  ELSE
    /\ step' = step + 1
    /\ CASE step = 0 -> Open(FirstOpen, SharedKey, FirstSession) /\ observation' = <<"other">>
         [] step = 1 -> Capture(SharedKey, AnySession)
         [] step = 2 -> Open(SecondOpen, SharedKey, SecondSession) /\ observation' = <<"other">>
         [] step = 3 -> Act
         [] step = 4 -> EndSession(SecondSession, FALSE) /\ observation' = <<"other">>
         [] step = 5 -> Capture(SharedKey, AnySession)
         [] step = 6 -> Act
         [] step = 7 -> Capture(SharedKey, SecondSession)

RetryResults ==
  outcome = <<"idle", "idle", "found", "found", "ambiguous", "ambiguous",
               "found", "applied", "document-closed">>[step + 1]
====
