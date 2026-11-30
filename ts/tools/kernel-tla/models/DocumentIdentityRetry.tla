---- MODULE DocumentIdentityRetry ----
EXTENDS DocumentIdentityConsumer

CONSTANTS SharedKey, FirstOpen, SecondOpen
VARIABLE step

RetryInit == Init /\ step = 0
RetryNext ==
  IF step = 8 THEN UNCHANGED <<vars, step>>
  ELSE
    /\ step' = step + 1
    /\ CASE step = 0 -> Open(FirstOpen, SharedKey, 1) /\ Observed("other", 0)
         [] step = 1 -> Capture(SharedKey, AnySession) /\ Observed("capture", <<SharedKey, AnySession>>)
         [] step = 2 -> Open(SecondOpen, SharedKey, 2) /\ Observed("other", 0)
         [] step = 3 -> Dispatch /\ Observed("dispatch", 0)
         [] step = 4 -> EndSession(2, FALSE) /\ Observed("other", 0)
         [] step = 5 -> Capture(SharedKey, AnySession) /\ Observed("capture", <<SharedKey, AnySession>>)
         [] step = 6 -> Dispatch /\ Observed("dispatch", 0)
         [] step = 7 -> Capture(SharedKey, 2) /\ Observed("capture", <<SharedKey, 2>>)

RetryResults ==
  outcome = <<"idle", "idle", "found", "found", "ambiguous", "ambiguous",
               "found", "applied", "document-closed">>[step + 1]
====
