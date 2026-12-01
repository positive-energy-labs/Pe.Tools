----------------------------- MODULE PlaceStore -----------------------------
\* One store of a Place (owner rulings 2026-11-30, docs/features/shell/LEDGER.md).
\*
\* This states the product rule over the smallest state that holds it; it is not a model of the
\* window's machinery (cold read H8). The host's row is the only copy of a Place's fields.
\*
\* The host holds the rows, the roster of open documents, a Save As lineage and its journal.
\*   A row is a Place's document and its fields. A row whose fields hold a document's value
\*   names that document.
\*   An opener (a pasted, bookmarked or sent link, a Page's link, Pea's view.open) names a
\*   document the roster holds; no other key is ever stored. The host finds the Place with that
\*   binding and those fields, or enrolls one.
\*   A move puts a Place on another open document and resets its document-bound fields. Nothing
\*   is remembered per document (no parks).
\*   During a Save As the host holds every act and runs it once the Save As ends.
\*   A committed Save As renames its source documents in every row, closes them, and records
\*   each rename with the basis it committed at (the journal).
\*   A field patch names the document and basis the person saw. The host saves it when the row
\*   is still on that document, as renamed by the Save Ases committed after that basis;
\*   otherwise the Place moved since, and it is refused, never re-applied.
\*
\* The window's address names a Place (`?place=`) and never holds its fields. An address with
\* fields and no live Place is an opener, read once on entry (a load, a paste, a link). A live
\* `place` wins over any fields: they are ignored. Back, Forward and a reload pick which Place is
\* shown; an entry whose Place has closed shows that it closed. Nothing in the address is ever
\* compared with the row or saved.
\*   The page is the stream's row for the shown Place.
\*   Every act is the person's (or Pea's) and is built when it is made: a field patch, a move
\*   ("Place p onto d"), a duplicate, an opener. Acts go to the host in order, one in flight.
\*   None carries a row, so none can be stale.
\*   An opener shows "opening" until the host names the Place; until then there are no fields.
\*   A move's waiter settles once the stream covers its commit: "closed" if the Place is gone,
\*   else "landed". A move never navigates.
\*   A reload loses the window's memory: acts not yet answered go without a word (owner ruling
\*   7); a request already sent is still the host's.
\*   Pea's acts are the second writer's: they need no window.
\*
\* Drift = "none" is that design. Every other value removes one rule (see the mutant configs).
\*
\* A value is <<document, version>>: the document it was supplied on.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Docs, Start, MaxVer, MaxRev, MaxBack, MaxRoster, MaxClicks, MaxNav, Drift, Others
ASSUME Start \in Docs /\ Others \in BOOLEAN
ASSUME Drift \in {"none", "accept_pinless", "open_unrostered", "rename_all", "reapply_moved",
                  "close_strands", "held_dropped", "seed_over_live", "move_keeps_fields"}

Places == {"p1", "p2"}
Clicks == 1..MaxClicks
NOPIN == "nopin"
NONE == <<"none", 0>>
Vals == {NONE} \cup (Docs \X (1..MaxVer))
\* A row. A slot is UNBORN until a Place opens in it, and GONE once that Place closes: a Place's
\* id is never reused.
GONE == [target |-> "gone", val |-> NONE]
UNBORN == [target |-> "unborn", val |-> NONE]
Links == [target: Docs, val: Vals]
Rows == [target: Docs \cup {NOPIN}, val: Vals] \cup {GONE, UNBORN}
\* An address's opener fields; NOLINK when it holds none (`?place=` alone).
NOLINK == [target |-> "nolink", val |-> NONE]
\* What the window shows: a Place, an opener still being answered, or nothing.
OPENING == "opening"
NOTHING == "nothing"
Shown == Places \cup {OPENING, NOTHING}
NOPLACE == "none"
NoReq == [kind |-> "idle"]
NoAns == [kind |-> "idle"]
NoOpen == [id |-> 0]
W0 == [st |-> "none", kind |-> "none", place |-> "p1", rev |-> 0, acked |-> FALSE]
Sts == {"none", "pending", "landed", "closed", "saved", "refused", "dropped", "gone"}

VARIABLES
    rows,       \* the host's Place rows: the one store of each Place's fields
    rev,        \* their Places basis
    latest,     \* check-only: the newest value supplied on each document
    open,       \* the host's published roster
    lineage,    \* "idle", "applying" (a Save As store move), or "ended"
    ren,        \* the Save As journal: <<from, to, basis it committed at>>
    churn,      \* roster changes so far (a bound)
    movedAt,    \* check-only: the basis of each Place's last move (a rename is not one)
    rogue,      \* check-only: a row on a document the roster did not hold
    falseMoved, \* check-only: a patch refused "moved" on a Place no move touched since its basis
    saveBad,    \* check-only: a saved change no person or Pea made
    addr,       \* the window's address: `place`, and opener fields only on an entry
    shown,      \* the Place the window shows
    opening,    \* the opener being answered
    back,       \* Back entries, oldest first: addresses
    seen,       \* the newest rows the stream delivered to the window
    q,          \* acts made, waiting to be sent
    req,        \* the window's one act in flight to the host
    ans,        \* the host's answer in flight to the window
    waits,      \* each act's waiter
    nclick,     \* acts so far (a bound)
    nav         \* the person's other steps so far (a bound)
host == <<rows, rev, latest, open, lineage, ren, churn, movedAt, rogue, falseMoved, saveBad>>
window == <<addr, shown, opening, back, seen, q, req, ans, waits, nclick, nav>>
vars == <<host, window>>

Row0 == [target |-> Start, val |-> NONE]
LinkOf(row) == [target |-> row.target, val |-> row.val]
At(p) == [place |-> p, link |-> NOLINK]

Init ==
    \* p2 lies on the desk, or is not open yet (a Duplicate or an opener opens it).
    /\ \E r2 \in {Row0, UNBORN} : rows = [p \in Places |-> IF p = "p1" THEN Row0 ELSE r2]
    /\ rev = 0
    /\ latest = [d \in Docs |-> NONE]
    /\ open = Docs
    /\ lineage = "idle"
    /\ ren = {}
    /\ churn = 0
    /\ movedAt = [p \in Places |-> 0]
    /\ rogue = FALSE
    /\ falseMoved = FALSE
    /\ saveBad = FALSE
    /\ addr = At("p1")
    /\ shown = "p1"
    /\ opening = NoOpen
    /\ back = <<>>
    /\ seen = [rows |-> rows, rev |-> 0]
    /\ q = <<>>
    /\ req = NoReq
    /\ ans = NoAns
    /\ waits = [i \in Clicks |-> W0]
    /\ nclick = 0
    /\ nav = 0

Next1(d) == IF latest[d] = NONE THEN <<d, 1>> ELSE <<d, latest[d][2] + 1>>
CanSupply(d) == IF latest[d] = NONE THEN TRUE ELSE latest[d][2] < MaxVer
Push(entry) == IF Len(back) < MaxBack THEN Append(back, entry) ELSE Append(Tail(back), entry)
Live(row) == row \notin {GONE, UNBORN}
Present(p) == Live(rows[p])
Free == lineage # "applying"
Rekey(v, d) == IF v = NONE THEN NONE ELSE <<d, v[2]>>
\* Document d as the Save Ases committed after basis `at` renamed it. rename_all applies
\* every rename, whenever it committed.
Later(m, at) == m[3] > at \/ Drift = "rename_all"
Renamed(d, at) ==
    IF \E m \in ren : m[1] = d /\ Later(m, at)
    THEN (CHOOSE m \in ren : m[1] = d /\ Later(m, at))[2] ELSE d
\* A move resets the fields its document owned; move_keeps_fields carries them onto the new one.
Moved(row, d) == [target |-> d, val |-> IF Drift = "move_keeps_fields" THEN row.val ELSE NONE]
\* The page: the stream's row of the shown Place.
Page == IF shown \in Places /\ Live(seen.rows[shown]) THEN seen.rows[shown] ELSE GONE
Waiter(kind, p) == [st |-> "pending", kind |-> kind, place |-> p, rev |-> 0, acked |-> FALSE]
\* Only a pending waiter settles; a later answer leaves a settled one as it is.
Mark(w, i, st) == IF w[i].st = "pending" THEN [w EXCEPT ![i].st = st] ELSE w
Act(kind, p, link, real, id) == [kind |-> kind, id |-> id, place |-> p, target |-> link.target,
                                 val |-> link.val, at |-> seen.rev, held |-> FALSE, real |-> real]
\* Make an act: it waits behind the acts made before it.
Make(a) ==
    /\ nclick < MaxClicks
    /\ q' = Append(q, a)
    /\ waits' = [waits EXCEPT ![a.id] = Waiter(a.kind, a.place)]
    /\ nclick' = a.id
\* A move's or a duplicate's waiter, once the stream `sn` covers its commit.
Due(w, i, sn) == w[i].st = "pending" /\ w[i].kind \in {"move", "dup"} /\ w[i].acked
                 /\ sn.rev >= w[i].rev
Settle(w, sn) ==
    [i \in Clicks |->
       IF ~Due(w, i, sn) THEN w[i]
       ELSE IF ~Live(sn.rows[w[i].place])
            THEN IF Drift = "close_strands" THEN w[i] ELSE Mark(w, i, "closed")[i]
            ELSE Mark(w, i, "landed")[i]]

\* Entry: the window reads address `a` against the rows `rs` it knows. A live `place` shows its
\* row and ignores any fields (seed_over_live saves them); otherwise fields are an opener (queued
\* after `pending`), and an address with none shows that its Place closed. `w` is the waiters
\* the window still holds. The address is then replaced by the Place it names.
Enter(a, rs, pending, w) ==
    IF a.place \in Places /\ Live(rs[a.place])
    THEN /\ shown' = a.place /\ addr' = At(a.place)
         /\ UNCHANGED opening
         /\ IF Drift = "seed_over_live" /\ a.link # NOLINK /\ nclick < MaxClicks
            THEN LET s == Act("patch", a.place, [target |-> rs[a.place].target,
                                                 val |-> a.link.val], FALSE, nclick + 1) IN
                 /\ q' = Append(pending, s)
                 /\ waits' = [w EXCEPT ![s.id] = Waiter("patch", a.place)]
                 /\ nclick' = s.id
            ELSE /\ q' = pending /\ waits' = w /\ UNCHANGED nclick
    ELSE IF a.link # NOLINK /\ nclick < MaxClicks
    THEN LET o == [Act("open", "p1", a.link, TRUE, nclick + 1) EXCEPT !.at = 0] IN
         /\ q' = Append(pending, o)
         /\ waits' = [w EXCEPT ![o.id] = Waiter("open", "p1")]
         /\ nclick' = o.id
         /\ opening' = [id |-> o.id]
         /\ shown' = OPENING /\ addr' = [a EXCEPT !.place = NOPLACE]
    ELSE /\ shown' = NOTHING /\ addr' = a
         /\ q' = pending /\ waits' = w
         /\ UNCHANGED <<opening, nclick>>

\* ---- The person (and Pea) -----------------------------------------------

\* The person changes a field of the shown Place, on its open document: a patch, made now.
YouEdit ==
    /\ nav < MaxNav /\ nav' = nav + 1
    /\ Page # GONE /\ Page.target \in open /\ CanSupply(Page.target)
    /\ LET v == Next1(Page.target) IN
       /\ latest' = [latest EXCEPT ![Page.target] = v]
       /\ Make(Act("patch", shown, [target |-> Page.target, val |-> v], TRUE, nclick + 1))
    /\ UNCHANGED <<rows, rev, open, lineage, ren, churn, movedAt, rogue, falseMoved, saveBad,
                   addr, shown, opening, back, seen, req, ans>>

\* A drag, a pick or an Alt+arrow: "Place p onto document d". It carries no row.
ClickMove(p, d) ==
    /\ Live(seen.rows[p])
    /\ Make(Act("move", p, [target |-> d, val |-> NONE], TRUE, nclick + 1))
    /\ UNCHANGED <<host, addr, shown, opening, back, seen, req, ans, nav>>

\* Duplicate the shown Place: the host copies its row.
ClickDup ==
    /\ Page # GONE
    /\ Make(Act("dup", shown, LinkOf(Page), TRUE, nclick + 1))
    /\ UNCHANGED <<host, addr, shown, opening, back, seen, req, ans, nav>>

\* A paste, a bookmark, a link click (Ctrl+L's link in a fresh window) or a Page's link: fields,
\* and a `place` that is live here, missing, or none.
YouEnter(pl, d, v) ==
    /\ nav < MaxNav /\ nav' = nav + 1
    /\ v = NONE \/ v = latest[d]
    /\ back' = Push(addr)
    /\ Enter([place |-> pl, link |-> [target |-> d, val |-> v]], seen.rows, q, waits)
    /\ UNCHANGED <<host, seen, req, ans>>

\* A desk press shows another Place.
YouSelect(p) ==
    /\ nav < MaxNav /\ nav' = nav + 1
    /\ p # shown /\ Live(seen.rows[p])
    /\ shown' = p /\ addr' = At(p)
    /\ back' = Push(addr)
    /\ UNCHANGED <<host, opening, seen, q, req, ans, waits, nclick>>

\* Back reaches an older entry: an entry, read once.
YouGoBack ==
    /\ nav < MaxNav /\ nav' = nav + 1
    /\ back # <<>>
    /\ back' = SubSeq(back, 1, Len(back) - 1)
    /\ Enter(back[Len(back)], seen.rows, q, waits)
    /\ UNCHANGED <<host, seen, req, ans>>

\* A reload: the window's memory goes, its address stays and is read once. Its stream starts at
\* the host's rows. Acts not yet answered go without a word (owner ruling 7); a request on the
\* wire is still the host's to run, and its answer reaches no one.
YouReload ==
    /\ nav < MaxNav /\ nav' = nav + 1
    /\ seen' = [rows |-> rows, rev |-> rev]
    /\ ans' = NoAns
    /\ req' = IF req = NoReq THEN req ELSE [req EXCEPT !.id = 0]
    /\ LET lost == [i \in Clicks |-> IF waits[i].st = "pending" THEN Mark(waits, i, "gone")[i]
                                    ELSE waits[i]]
       IN Enter(addr, rows, <<>>, lost)
    /\ UNCHANGED <<host, back>>

\* ---- The roster, the Save As and the second writer (a window or Pea) -----

CloseDoc(d) ==
    /\ d \in open /\ Cardinality(open) > 1 /\ churn < MaxRoster
    /\ open' = open \ {d} /\ churn' = churn + 1
    /\ UNCHANGED <<rows, rev, latest, lineage, ren, movedAt, rogue, falseMoved, saveBad, window>>

OpenDoc(d) ==
    /\ d \notin open /\ churn < MaxRoster
    /\ open' = open \cup {d} /\ churn' = churn + 1
    /\ UNCHANGED <<rows, rev, latest, lineage, ren, movedAt, rogue, falseMoved, saveBad, window>>

\* A Save As begins: the act on the wire, if any, is held until it ends.
LineageBegins ==
    /\ lineage = "idle" /\ lineage' = "applying"
    /\ req' = IF req = NoReq THEN req ELSE [req EXCEPT !.held = TRUE]
    /\ UNCHANGED <<rows, rev, latest, open, ren, churn, movedAt, rogue, falseMoved, saveBad,
                   addr, shown, opening, back, seen, q, ans, waits, nclick, nav>>

LineageAborts ==
    /\ lineage = "applying" /\ lineage' = "ended"
    /\ UNCHANGED <<rows, rev, latest, open, ren, churn, movedAt, rogue, falseMoved, saveBad,
                   window>>

\* The Save As commits: every row off another document is now on d, the documents it left
\* close, and the journal records each rename at the basis it committed at. One column changes.
LineageCommits(d) ==
    /\ lineage = "applying" /\ rev < MaxRev
    /\ \E p \in Places : Present(p) /\ rows[p].target \in Docs \ {d}
    /\ LET moves(p) == Present(p) /\ rows[p].target \in Docs \ {d}
           froms == {rows[p].target : p \in {r \in Places : moves(r)}}
       IN /\ rows' = [p \in Places |-> IF moves(p) THEN [target |-> d, val |-> Rekey(rows[p].val, d)]
                                       ELSE rows[p]]
          /\ ren' = ren \cup {<<f, d, rev + 1>> : f \in froms}
          /\ open' = (open \ froms) \cup {d}
    /\ rev' = rev + 1 /\ lineage' = "ended"
    /\ UNCHANGED <<latest, churn, movedAt, rogue, falseMoved, saveBad, window>>

\* The second writer edits a row on its open document, through the host.
OtherEdits(p) ==
    /\ Others /\ Free /\ Present(p) /\ rows[p].target \in open
    /\ CanSupply(rows[p].target) /\ rev < MaxRev
    /\ rows' = [rows EXCEPT ![p].val = Next1(rows[p].target)]
    /\ latest' = [latest EXCEPT ![rows[p].target] = Next1(rows[p].target)]
    /\ rev' = rev + 1
    /\ UNCHANGED <<open, lineage, ren, churn, movedAt, rogue, falseMoved, saveBad, window>>

\* The second writer moves a row onto open document d, as one host act.
OtherMoves(p, d) ==
    /\ Others /\ Free /\ Present(p) /\ d \in open /\ d # rows[p].target /\ rev < MaxRev
    /\ rows' = [rows EXCEPT ![p] = Moved(rows[p], d)]
    /\ rev' = rev + 1 /\ movedAt' = [movedAt EXCEPT ![p] = rev + 1]
    /\ UNCHANGED <<latest, open, lineage, ren, churn, rogue, falseMoved, saveBad, window>>

\* The second writer closes a Place, the shown one included.
OtherCloses(p) ==
    /\ Others /\ Free /\ Present(p) /\ rev < MaxRev
    /\ rows' = [rows EXCEPT ![p] = GONE]
    /\ rev' = rev + 1
    /\ UNCHANGED <<latest, open, lineage, ren, churn, movedAt, rogue, falseMoved, saveBad,
                   window>>

\* An opener whose fields carry a value but name no document. The host refuses it, so it is no
\* step here; accept_pinless records it, pinned to the one open document if there is one.
OtherEnrollsPinless(v) ==
    /\ Drift = "accept_pinless"
    /\ Others /\ Free /\ rows["p2"] = UNBORN /\ rev < MaxRev
    /\ v # NONE /\ latest[v[1]] = v
    /\ rows' = [rows EXCEPT !["p2"] =
                  [target |-> IF Cardinality(open) = 1 THEN CHOOSE d \in open : TRUE ELSE NOPIN,
                   val |-> v]]
    /\ rev' = rev + 1
    /\ UNCHANGED <<latest, open, lineage, ren, churn, movedAt, rogue, falseMoved, saveBad, window>>

StreamDelivers ==
    /\ seen.rev < rev
    /\ LET sn == [rows |-> rows, rev |-> rev] IN
       /\ seen' = sn
       /\ waits' = Settle(waits, sn)
    /\ UNCHANGED <<host, addr, shown, opening, back, q, req, ans, nclick, nav>>

\* ---- The window and the host ----------------------------------------------

\* The next act goes to the host as it was made.
Send ==
    /\ req = NoReq /\ ans = NoAns /\ q # <<>>
    /\ req' = Head(q) /\ q' = Tail(q)
    /\ UNCHANGED <<host, addr, shown, opening, back, seen, ans, waits, nclick, nav>>

\* The host runs the act on the wire (it waits while a Save As applies): one commit, or a refusal.
HostApplies ==
    /\ req # NoReq /\ ans = NoAns /\ Free
    /\ req' = NoReq
    /\ LET p == req.place
           d == req.target
           Answer(kind, why, at, place) ==
               [kind |-> kind, why |-> why, id |-> req.id, act |-> req.kind, rev |-> at,
                place |-> place]
           Refuse(why) == /\ ans' = Answer("refused", why, rev, p)
                          /\ UNCHANGED <<rows, rev, movedAt, rogue, falseMoved>>
           Commit(r, next) ==
               /\ rows' = [rows EXCEPT ![r] = next]
               /\ rev' = rev + 1
               /\ ans' = Answer("committed", "", rev + 1, r)
           Unchanged(r) == /\ ans' = Answer("committed", "", rev, r)
                           /\ UNCHANGED <<rows, rev, movedAt, rogue, falseMoved>>
           free == {r \in Places : rows[r] = UNBORN}
           found == {r \in Places : rows[r] = [target |-> d, val |-> req.val]}
       IN CASE req.kind = "patch" /\ req.held /\ Drift = "held_dropped" -> Refuse("dropped")
            [] rev >= MaxRev -> Refuse("bound")
            [] req.kind = "open" ->
                 (CASE d \notin open /\ Drift # "open_unrostered" -> Refuse("closed")
                    [] found # {} -> Unchanged(CHOOSE r \in found : TRUE)
                    [] free = {} -> Refuse("limit")
                    [] OTHER -> LET r == CHOOSE r \in free : TRUE IN
                                /\ Commit(r, [target |-> d, val |-> req.val])
                                /\ rogue' = (rogue \/ d \notin open)
                                /\ UNCHANGED <<movedAt, falseMoved>>)
            [] ~Present(p) -> Refuse("closed")
            [] req.kind = "dup" ->
                 IF free = {} THEN Refuse("limit")
                 ELSE /\ Commit(CHOOSE r \in free : TRUE, rows[p])
                      /\ UNCHANGED <<movedAt, rogue, falseMoved>>
            [] req.kind = "move" ->
                 (CASE d \notin open -> Refuse("closed")
                    [] rows[p].target = d -> Unchanged(p)
                    [] OTHER -> /\ Commit(p, Moved(rows[p], d))
                                /\ movedAt' = [movedAt EXCEPT ![p] = rev + 1]
                                /\ UNCHANGED <<rogue, falseMoved>>)
            [] OTHER ->
                 \* A patch: on its document as renamed since its basis, or the Place moved.
                 LET on == Renamed(d, req.at) IN
                 IF rows[p].target = on
                 THEN /\ Commit(p, [rows[p] EXCEPT !.val = Rekey(req.val, on)])
                      /\ UNCHANGED <<movedAt, rogue, falseMoved>>
                 ELSE IF Drift = "reapply_moved"
                 THEN /\ Commit(p, [rows[p] EXCEPT !.val = req.val])
                      /\ UNCHANGED <<movedAt, rogue, falseMoved>>
                 ELSE /\ ans' = Answer("refused", "moved", rev, p)
                      /\ falseMoved' = (falseMoved \/ movedAt[p] <= req.at)
                      /\ UNCHANGED <<rows, rev, movedAt, rogue>>
    /\ saveBad' = (saveBad \/ (req.kind = "patch" /\ ~req.real /\ rows'[req.place] # rows[req.place]))
    /\ UNCHANGED <<latest, open, lineage, ren, churn, addr, shown, opening, back, seen,
                   q, waits, nclick, nav>>

\* The answer reaches the window. It carries no row: the page reads the stream.
AnswerArrives ==
    /\ ans # NoAns /\ ans' = NoAns
    /\ LET i == ans.id
           mine == shown = OPENING /\ opening.id = i
       IN IF i = 0 THEN UNCHANGED <<shown, addr, waits>>
          ELSE CASE ans.kind = "committed" /\ ans.act = "patch" ->
                      waits' = Mark(waits, i, "saved") /\ UNCHANGED <<shown, addr>>
                 [] ans.kind = "committed" /\ ans.act = "open" ->
                      \* The opener's Place is shown; the address now names it alone.
                      /\ waits' = Mark(waits, i, "landed")
                      /\ shown' = IF mine THEN ans.place ELSE shown
                      /\ addr' = IF mine THEN At(ans.place) ELSE addr
                 [] ans.kind = "committed" ->
                      /\ waits' = Settle([waits EXCEPT ![i].rev = ans.rev, ![i].place = ans.place,
                                                       ![i].acked = TRUE],
                                         seen)
                      /\ UNCHANGED <<shown, addr>>
                 [] ans.why = "dropped" ->
                      waits' = Mark(waits, i, "dropped") /\ UNCHANGED <<shown, addr>>
                 [] ans.why = "closed" /\ ans.act \in {"move", "dup"} ->
                      waits' = Mark(waits, i, "closed") /\ UNCHANGED <<shown, addr>>
                 [] OTHER ->
                      /\ waits' = Mark(waits, i, "refused")
                      /\ shown' = IF ans.act = "open" /\ mine THEN NOTHING ELSE shown
                      /\ UNCHANGED addr
    /\ UNCHANGED <<host, opening, back, seen, q, req, nclick, nav>>

Quiet == seen.rev = rev /\ lineage # "applying" /\ q = <<>> /\ req = NoReq /\ ans = NoAns
\* Every bound spent and nothing queued, in flight or owed: the run may end here.
Rest == Quiet /\ UNCHANGED vars

Next ==
    \/ YouEdit \/ ClickDup \/ YouGoBack \/ YouReload
    \/ \E p \in Places : YouSelect(p) \/ \E d \in Docs : ClickMove(p, d)
    \* A link names p1 (live or closed here) or no Place; p2 is the same case by symmetry.
    \/ \E pl \in {"p1", NOPLACE}, d \in Docs, v \in Vals : YouEnter(pl, d, v)
    \/ \E d \in Docs : CloseDoc(d) \/ OpenDoc(d) \/ LineageCommits(d)
    \/ LineageBegins \/ LineageAborts
    \/ \E p \in Places : OtherEdits(p) \/ OtherCloses(p) \/ \E d \in Docs : OtherMoves(p, d)
    \/ \E v \in Vals : OtherEnrollsPinless(v)
    \/ StreamDelivers \/ Send \/ HostApplies \/ AnswerArrives
    \/ Rest

Spec == Init /\ [][Next]_vars

\* ---- Rules --------------------------------------------------------------

Owned(v, d) == v = NONE \/ v[1] = d

TypeOK ==
    /\ rows \in [Places -> Rows] /\ rev \in 0..MaxRev
    /\ latest \in [Docs -> Vals]
    /\ open \subseteq Docs /\ lineage \in {"idle", "applying", "ended"}
    /\ shown \in Shown /\ \A i \in Clicks : waits[i].st \in Sts
    /\ Len(back) <= MaxBack /\ Len(q) <= MaxClicks /\ nav \in 0..MaxNav

\* A saved Place never holds a value another document supplied, and one with values names it.
\* (A patch re-applied to a Place that moved since breaks it: reapply_moved, cold read's
\* BlindPatch. A move that keeps the old document's fields breaks it: move_keeps_fields.)
RowSound == \A p \in Places : Present(p) => Owned(rows[p].val, rows[p].target)

\* Only a person's or Pea's edit changes a Place's fields: never an address's fields.
SavesOnlyEdits == ~saveBad

\* Review 5 finding 3: a row names only a document the roster held when it was stored, so no
\* stored key is one the SDK did not mint.
OpenedOnRoster == ~rogue

\* Review 5 finding 2: a patch is refused "moved" only when the Place moved after the basis the
\* person saw; a Save As committed before that basis renames nothing in it.
HonestMoved == ~falseMoved

\* Review 3 finding 6, review 4 finding 3: once nothing is queued, in flight or owed, no move or
\* duplicate is still waiting; a closed Place settles it too.
NoStrandedWaiter == Quiet => \A i \in Clicks : waits[i].kind \in {"move", "dup"} =>
                                                 waits[i].st # "pending"

\* Review 4 finding 2: every edit ends saved or refused where the person sees it, a Save As
\* included; only a reload may take one unanswered (owner ruling 7). None waits forever.
EditsEnd ==
    \A i \in Clicks : waits[i].kind = "patch" =>
        /\ waits[i].st # "dropped"
        /\ Quiet => waits[i].st # "pending"

\* The address names a Place and never holds its fields while one is shown.
AddressNamesOnly == shown \in Places => addr = At(shown)

\* A row moves only onto a document the roster holds; a Save As moves rows onto its own.
MovesOntoOpen ==
    [][\A p \in Places : (Present(p) /\ rows'[p] # GONE /\ rows'[p].target # rows[p].target)
          => rows'[p].target \in open']_vars

\* Back, Forward, a reload and a desk press never change a Place's fields.
ReadsWriteNothing ==
    [][(YouGoBack \/ YouReload \/ \E p \in Places : YouSelect(p)) => UNCHANGED rows]_vars

\* Bound the basis; refusals still run past the bound.
Bounded == rev <= MaxRev
=============================================================================
