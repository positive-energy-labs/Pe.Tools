---- MODULE RouterEntryHistoryTrace ----
EXTENDS RouterEntryHistory, RouterEntryHistoryBrowserTrace

CONSTANT Trace
VARIABLE step

replayVars == <<vars, step>>

Matches(row, native, position, token) ==
    /\ Len(native) = Len(row.urls)
    /\ \A i \in 1..Len(native) : native[i].url = row.urls[i]
    /\ position = row.cursor
    /\ token.id = row.token.id
    /\ token.claimed = row.token.claimed
    /\ (IF token.lineage = NoValue THEN 0 ELSE 1) = row.token.lineage.filter

ReplayInit ==
    /\ Init /\ ~loading
    /\ step = 1
    /\ Matches(Trace[step], stack, cursor, observed)

Prepare ==
    /\ step < Len(Trace)
    /\ Idle
    /\ LET row == Trace[step + 1] IN
       CASE row.kind \in {"push", "replace"} -> Attempt(row.kind, row.urls[row.cursor], FALSE)
         [] row.kind = "reject" -> Attempt("push", 0, TRUE)
         [] row.kind = "reject-forward" -> Attempt("forward", row.urls[row.cursor + 1], TRUE)
         [] row.kind = "reload" -> StartReload
         [] OTHER -> FALSE
    /\ UNCHANGED step

Advance ==
    /\ step < Len(Trace)
    /\ step' = step + 1
    /\ LET row == Trace[step'] IN
       CASE row.kind \in {"push", "replace", "reject", "reject-forward"} -> Decide
         [] row.kind = "reload" -> FinishReload
         [] row.kind = "back" -> Back
         [] row.kind = "forward" -> Forward
         [] row.kind = "record" -> RecordField(CHOOSE value \in Values : TRUE)
         [] OTHER -> FALSE
    /\ Matches(Trace[step'], stack', cursor', observed')

ReplayMove == Prepare \/ Advance
ReplayNext == ReplayMove \/ (step = Len(Trace) /\ UNCHANGED replayVars)
ReplaySpec == ReplayInit /\ [][ReplayNext]_replayVars /\ WF_replayVars(ReplayMove)
ReplayCompletes == <> (step = Len(Trace))
====
