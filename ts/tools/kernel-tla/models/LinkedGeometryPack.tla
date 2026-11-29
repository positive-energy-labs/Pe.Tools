---- MODULE LinkedGeometryPack ----
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT Mutant

\* LinkedGeometryStore.cs: Open_, Seen, Tripwire, Append, Discard, Dispose, PruneGroup.
\* A and B are separate link lifetimes on one Revit API thread. C is in another
\* process. A may reopen twice; each other lifetime can open once. One pack path.
\* Offsets are record slots starting at 1, with exclusive end Len(rows) + 1.
\* A cut may hide the last record or a suffix behind a possible length past EOF.
\* At most four records are eligible, even in the five-record worksets fixture,
\* so the normal minimum sample can examine every eligible record. This checks
\* admission and provenance, not the probability of detecting production staleness.
\* Fixtures vary the starting bytes and which environmental faults can occur.
\* Opens, reads, writes and close order are chosen by Next within each fixture.
Slots == {"A", "B", "C"}
Processes == {"p", "q"}
Proc(s) == IF s = "C" THEN "q" ELSE "p"
Limit(s) == IF s = "A" THEN 2 ELSE 1
None == "none"
Pruner == "prune"
Offsets == 1..5
RecordIds == 1..7
Generations == 0..12
Keys == {"base", "x", "foreign", "other1", "other2", "other3"}
Worksets == {"matching", "other"}
Shapes == {"normal", "long", "outside", "badPrefix", "badChecksum"}
Fixtures == {"empty", "sample", "long", "box", "worksets", "prefix",
             "checksum", "length", "header", "repair", "reject", "old", "oversized"}
Value(s, k) == IF s = "A" /\ k = "x" THEN 2 ELSE 1

Record(id, writer, gen, key, value, worksets, shape) ==
    [id |-> id, writer |-> writer, born |-> gen, key |-> key,
     value |-> value, worksets |-> worksets, shape |-> shape, failed |-> FALSE]
Seed(key, value, worksets, shape) ==
    Record(IF key = "base" THEN 1 ELSE 2, None, 1, key, value, worksets, shape)
Base == Seed("base", 1, "matching", "normal")
SeedRows(f) ==
    CASE f = "empty" -> <<>>
      [] f = "sample" -> <<Base, Seed("foreign", 1, "matching", "normal")>>
      [] f = "long" -> <<Base, Seed("x", 1, "matching", "long")>>
      [] f = "box" -> <<Base, Seed("x", 1, "matching", "outside")>>
      [] f = "worksets" -> <<Record(3, None, 1, "other1", 1, "other", "normal"),
                            Record(4, None, 1, "other2", 1, "other", "normal"),
                            Record(5, None, 1, "other3", 1, "other", "normal"),
                            Base, Seed("x", 1, "matching", "normal")>>
      [] f = "prefix" -> <<Base, Seed("x", 2, "matching", "badPrefix")>>
      [] f = "checksum" -> <<Base, Seed("x", 2, "matching", "badChecksum")>>
      [] OTHER -> <<Base, Seed("x", 2, "matching", "normal")>>

VARIABLES fixture, disk, pack, stores, witnessed, budget, pruning, observation
vars == <<fixture, disk, pack, stores, witnessed, budget, pruning, observation>>

\* A witness table stores only the most recent accessed generation per slot.
\* Nonces never recur, so earlier entries cannot be selected in the default.
\* 'sampled' tracks exact identities from successful comparisons independently
\* of the implementation's numerical End. Own is checked against durable bytes.
EmptyWitness(g) == [gen |-> g, end |-> 0, own |-> {}, sampled |-> {}]
Closed == [status |-> "closed", checked |-> FALSE, blocker |-> None]
IdlePack == [holder |-> None, refs |-> 0, index |-> {}, phase |-> "idle",
             actor |-> None, repairFrom |-> 0, pending |-> None]
NoDeletion == [holder |-> None]
NoObservation == [kind |-> "none"]
IdlePrune == [phase |-> "idle", listedTime |-> 0, deletion |-> NoDeletion]

Init ==
    /\ fixture \in Fixtures
    \* Poison is process-local and survives replacement of the file at this path.
    /\ disk = [exists |-> TRUE, magic |-> fixture # "header", gen |-> 1,
               rows |-> SeedRows(fixture), cut |-> 0, impossible |-> fixture = "length",
               time |-> 0, truncationFailed |-> FALSE, poisoned |-> {}]
    /\ pack = IdlePack
    /\ stores = [s \in Slots |-> Closed]
    /\ witnessed = [s \in Slots |-> EmptyWitness(0)]
    /\ budget = [opens |-> [s \in Slots |-> 0], writes |-> 0, damaged |-> FALSE,
                 touchOwed |-> FALSE, done |-> FALSE]
    /\ pruning = IdlePrune
    /\ observation = NoObservation

Attached == {"opening", "ready", "budgetAbort"}
Members == {s \in Slots : stores[s].status \in Attached}
Quiet == pack.phase = "idle"
DiskSlots == DOMAIN disk.rows
CompleteEnd == IF disk.cut = 0 THEN Len(disk.rows) + 1 ELSE disk.cut
IndexOf(end) ==
    {i \in DiskSlots : i < end /\
         ~(\E j \in DiskSlots : i < j /\ j < end /\ disk.rows[i].key = disk.rows[j].key)}
FreshDisk ==
    [disk EXCEPT !.exists = TRUE, !.magic = TRUE, !.gen = @ + 1, !.rows = <<>>,
                 !.cut = 0, !.impossible = FALSE, !.time = @ + 1, !.truncationFailed = FALSE]

Current(s) == IF witnessed[s].gen = disk.gen THEN witnessed[s] ELSE EmptyWitness(disk.gen)
Seen(s) == IF Mutant = "WitnessNoGeneration" THEN witnessed[s] ELSE Current(s)
OwnSources(s, i) ==
    {t \in Slots : Proc(t) = Proc(s) /\
        (t = s \/ Mutant = "OwnSharedAcrossLifetimes") /\ i \in Seen(t).own}
Servable(s, i) == ~stores[s].checked \/ i < Seen(s).end \/ OwnSources(s, i) # {}
Unchecked(s) == {i \in pack.index : ~Servable(s, i)}
Live(r) == r.key # "foreign"
ForReader(r) == r.worksets = "matching" /\ Live(r)
Sound(r) == r.shape \notin {"badPrefix", "badChecksum"}
Candidates(s) ==
    {i \in Unchecked(s) : ForReader(disk.rows[i]) /\
        (Mutant # "SkipLongPrefix" \/ disk.rows[i].shape # "long") /\
        (Mutant # "BoxScopedSample" \/ disk.rows[i].shape # "outside") /\
        \* One shuffle visits the workset-mismatched records first. Spending
        \* the draw budget on them hides the last matching record.
        (Mutant # "WorksetsSpendSampleBudget" \/ i <= 4)}
BadSample(s) ==
    \/ \E i \in Unchecked(s) : disk.rows[i].shape = "badPrefix"
    \/ \E i \in Candidates(s) :
           ~Sound(disk.rows[i]) \/ disk.rows[i].value # Value(s, disk.rows[i].key)

Store(s, status, checked, blocker) ==
    [stores EXCEPT ![s] = [status |-> status, checked |-> checked, blocker |-> blocker]]
Status(s, status) == [stores EXCEPT ![s].status = status]
Phase(p, actor) == [pack EXCEPT !.phase = p, !.actor = actor]
DropHandle ==
    /\ pack' = IdlePack
    /\ stores' = [s \in Slots |-> IF s \in Members
                                  THEN [stores[s] EXCEPT !.status = "detached"] ELSE stores[s]]
Ready ==
    /\ pack' = [Phase("idle", None) EXCEPT !.repairFrom = 0]
    /\ stores' = Status(pack.actor, "ready")
Reject ==
    /\ pack' = [pack EXCEPT !.phase = "reject", !.index = {}]
    /\ UNCHANGED stores

Open(s, checked) ==
    /\ stores[s].status = "closed" /\ budget.opens[s] < Limit(s)
    /\ pack.holder # Proc(s) \/ Quiet
    /\ checked \/ (s = "A" /\ fixture = "sample")
    /\ budget' = [budget EXCEPT !.opens[s] = @ + 1]
    /\ CASE ~checked /\ Mutant # "AllowUnwitnessedLinkOpen" ->
              /\ stores' = Store(s, "refused", checked, None)
              /\ UNCHANGED pack
         [] Proc(s) \in disk.poisoned ->
              /\ stores' = Store(s, "detached", checked, None)
              /\ UNCHANGED pack
         [] pack.holder # None /\
            (pack.holder # Proc(s) \/ Mutant = "ExclusivePerStore") ->
              /\ stores' = Store(s, "held", checked, pack.holder)
              /\ UNCHANGED pack
         [] pack.holder = Proc(s) ->
              /\ stores' = Store(s, "opening", checked, None)
              /\ pack' = [pack EXCEPT !.refs = @ + 1, !.phase = "witness", !.actor = s]
         [] OTHER ->
              /\ stores' = Store(s, "opening", checked, None)
              /\ pack' = [IdlePack EXCEPT !.holder = Proc(s), !.refs = 1,
                                          !.phase = "scan", !.actor = s]
    /\ UNCHANGED <<disk, witnessed, pruning, observation>>

Scan ==
    /\ pack.phase = "scan"
    /\ CASE ~disk.exists ->
              /\ disk' = FreshDisk
              /\ pack' = Phase("witness", pack.actor)
              /\ UNCHANGED stores
         [] ~disk.magic \/ disk.impossible ->
              /\ Reject
              /\ UNCHANGED disk
         [] disk.cut # 0 ->
              /\ pack' = [pack EXCEPT !.phase = "repair", !.repairFrom = disk.gen,
                                      !.index = IndexOf(CompleteEnd)]
              /\ UNCHANGED <<stores, disk>>
         [] OTHER ->
              /\ pack' = [pack EXCEPT !.phase = "witness", !.index = IndexOf(CompleteEnd)]
              /\ UNCHANGED <<stores, disk>>
    /\ UNCHANGED <<witnessed, budget, pruning, observation>>

\* The external writer can leave a partial last record or corrupt a middle
\* length. The exclusive reader handle must be absent for that interference.
Damage(cut) ==
    /\ fixture = "repair" /\ ~budget.damaged /\ pack.holder = None
    /\ disk.exists /\ disk.magic /\ disk.cut = 0 /\ Len(disk.rows) > 0
    /\ cut \in {1, Len(disk.rows), Len(disk.rows) + 1}
    /\ disk' = [disk EXCEPT !.cut = cut, !.time = @ + 1]
    /\ budget' = [budget EXCEPT !.damaged = TRUE]
    /\ UNCHANGED <<pack, stores, witnessed, pruning, observation>>

RepairHeader ==
    /\ \/ pack.phase = "repair" /\ Mutant \notin {"KeepGenOnRepair", "TruncateBeforeNewGen"}
       \/ pack.phase = "repairCut"
    /\ disk' = [disk EXCEPT !.gen = @ + 1, !.time = @ + 1]
    /\ pack' = Phase(IF pack.phase = "repairCut" THEN "witness" ELSE "repairHeader", pack.actor)
    /\ UNCHANGED <<stores, witnessed, budget, pruning, observation>>

RepairTruncate ==
    /\ \/ pack.phase = "repairHeader"
       \/ pack.phase = "repair" /\ Mutant \in {"KeepGenOnRepair", "TruncateBeforeNewGen"}
    /\ disk' = [disk EXCEPT !.rows = SubSeq(@, 1, CompleteEnd - 1),
                             !.cut = 0, !.time = @ + 1]
    /\ pack' = Phase(IF Mutant = "TruncateBeforeNewGen" THEN "repairCut" ELSE "witness", pack.actor)
    /\ UNCHANGED <<stores, witnessed, budget, pruning>>
    /\ observation' = IF pack'.phase = "repairCut" THEN NoObservation
                      ELSE [kind |-> "repair", before |-> pack.repairFrom, after |-> disk'.gen]

\* Header flush and truncation are separate durable events. Crashing also
\* clears this process's witness table, while another process keeps its table.
CrashRepair ==
    /\ pack.phase \in {"repairHeader", "repairCut"}
    /\ pack' = IdlePack
    /\ stores' = [s \in Slots |-> IF Proc(s) = pack.holder THEN Closed ELSE stores[s]]
    /\ witnessed' = [s \in Slots |-> IF Proc(s) = pack.holder THEN EmptyWitness(0) ELSE witnessed[s]]
    /\ observation' = IF disk.cut = 0
                      THEN [kind |-> "repair", before |-> pack.repairFrom, after |-> disk.gen]
                      ELSE NoObservation
    /\ UNCHANGED <<disk, budget, pruning>>

PublishWitness(s, proof) ==
    [witnessed EXCEPT ![s] = [Current(s) EXCEPT !.end = CompleteEnd, !.sampled = @ \cup proof]]

Witness ==
    /\ pack.phase = "witness"
    /\ LET s == pack.actor
           unchecked == Unchecked(s)
           candidates == Candidates(s)
       IN \/ /\ unchecked = {}
             /\ Ready
             /\ UNCHANGED <<witnessed, observation>>
          \/ /\ unchecked # {} /\ BadSample(s)
             /\ Reject
             /\ UNCHANGED <<witnessed, observation>>
          \/ /\ unchecked # {} /\ ~BadSample(s)
             /\ \/ /\ candidates # {}
                   /\ Ready
                   /\ witnessed' = PublishWitness(s, {disk.rows[i].id : i \in candidates})
                   /\ UNCHANGED observation
                \/ /\ candidates = {} \/ fixture = "sample"
                   /\ Ready
                   /\ witnessed' = IF Mutant = "PassOnAllDead" THEN PublishWitness(s, {}) ELSE witnessed
                   /\ UNCHANGED observation
          \/ /\ candidates # {} /\ fixture \in {"sample", "box"}
             /\ pack' = Phase("idle", None)
             /\ stores' = Status(s, "budgetAbort")
             /\ witnessed' = IF Mutant = "AdvanceEndOnBudgetAbort"
                             THEN PublishWitness(s, {}) ELSE witnessed
             /\ observation' = [kind |-> "abort", slot |-> s, before |-> witnessed[s].end,
                                after |-> witnessed'[s].end]
    /\ UNCHANGED <<disk, budget, pruning>>

\* The zero and flush make the rejection durable before SetLength(0), even
\* with a foreign read-only memory map. A failed write poisons this process.
ZeroMagic ==
    /\ pack.phase = "reject" /\ Mutant # "TruncateBeforeZeroMagic"
    /\ disk' = [disk EXCEPT !.magic = FALSE, !.time = @ + 1]
    /\ pack' = Phase("zeroed", pack.actor)
    /\ UNCHANGED <<stores, witnessed, budget, pruning, observation>>

ZeroFails ==
    /\ pack.phase = "reject" /\ fixture = "reject"
    /\ DropHandle
    /\ disk' = [disk EXCEPT !.poisoned = @ \cup {pack.holder}]
    /\ UNCHANGED <<witnessed, budget, pruning, observation>>

\* Crash after ZeroMagic flushes and before DiscardTruncate runs (e.g. mid-notice).
\* Later openers see ~disk.magic and discard rather than serving rejected bytes.
CrashZeroed ==
    /\ pack.phase = "zeroed" /\ fixture = "reject"
    /\ pack' = IdlePack
    /\ stores' = [s \in Slots |-> IF Proc(s) = pack.holder THEN Closed ELSE stores[s]]
    /\ witnessed' = [s \in Slots |-> IF Proc(s) = pack.holder THEN EmptyWitness(0) ELSE witnessed[s]]
    /\ UNCHANGED <<disk, budget, pruning, observation>>

DiscardTruncate ==
    /\ \/ pack.phase = "zeroed"
       \/ pack.phase = "reject" /\ Mutant = "TruncateBeforeZeroMagic"
    /\ \/ /\ disk' = FreshDisk
          /\ Ready
       \/ /\ fixture = "reject"
          /\ disk' = [disk EXCEPT !.truncationFailed = TRUE]
          /\ DropHandle
    /\ UNCHANGED <<witnessed, budget, pruning, observation>>

CanRead(s) == Quiet /\ stores[s].status = "ready" /\ pack.holder = Proc(s)
Hits(s, k) ==
    {i \in pack.index : disk.rows[i].key = k /\ ForReader(disk.rows[i]) /\ Servable(s, i)}

\* Load verifies the exact indexed bytes before the read can return a hit.
\* The receipt is checked before the next store operation mutates those bytes.
Hit(s, i) ==
    /\ CanRead(s) /\ i \in pack.index
    /\ LET r == disk.rows[i]
           w == witnessed[s]
           sources == (IF i < Seen(s).end THEN {Seen(s).gen} ELSE {}) \cup
                       {Seen(t).gen : t \in OwnSources(s, i)}
       IN /\ i \in Hits(s, r.key)
          /\ IF ~Sound(r)
             THEN /\ pack' = [Phase("reject", s) EXCEPT !.index = {}]
                  /\ UNCHANGED observation
             ELSE /\ observation' = [kind |-> "hit", slot |-> s, offset |-> i, id |-> r.id,
                       gen |-> disk.gen, sources |-> sources,
                       proof |-> w.gen = disk.gen /\ i < w.end /\ r.id \in w.sampled]
                  /\ UNCHANGED pack
    /\ UNCHANGED <<disk, stores, witnessed, budget, pruning>>

\* A cache-disabled store returns fresh geometry without accessing the pack.
Fallback(s) ==
    /\ stores[s].status \in {"held", "budgetAbort", "detached"}
    /\ observation' = [kind |-> "fallback"]
    /\ UNCHANGED <<disk, pack, stores, witnessed, budget, pruning>>

OwnAppend(s, i) ==
    [witnessed EXCEPT ![s] = [Current(s) EXCEPT !.own = @ \cup {i}]]

WriteBytes(s, k, failed) ==
    /\ CanRead(s) /\ Hits(s, k) = {}
    /\ budget.writes < 2 /\ Len(disk.rows) < 4
    /\ fixture \in {"empty", "repair", "reject", "old", "oversized", "worksets", "sample"}
    /\ k = "x" \/ (k = "base" /\ fixture = "empty")
    /\ ~failed \/ fixture = "empty"
    /\ IF failed /\ Mutant # "StoreFailedCapture"
       THEN /\ observation' = [kind |-> "captureFailed"]
            /\ UNCHANGED <<pack, budget, witnessed>>
       ELSE /\ pack' = [Phase("appendBytes", s) EXCEPT !.pending =
                   [Record(budget.writes + 6, s, disk.gen, k, Value(s, k), "matching", "normal")
                    EXCEPT !.failed = failed]]
            /\ budget' = [budget EXCEPT !.writes = @ + 1]
            \* Pre-flush authorization bug: publishing Own before writer.Flush() and rollback guard.
            /\ witnessed' = IF Mutant = "AuthorizeBeforeFlush"
                            THEN OwnAppend(s, Len(disk.rows) + 1) ELSE witnessed
            /\ UNCHANGED observation
    /\ UNCHANGED <<disk, stores, pruning>>

FlushAppend ==
    /\ pack.phase = "appendBytes"
    /\ disk' = [disk EXCEPT !.rows = Append(@, pack.pending), !.time = @ + 1]
    /\ pack' = Phase("appendFlushed", pack.actor)
    /\ UNCHANGED <<stores, witnessed, budget, pruning, observation>>

AppendCommit ==
    /\ pack.phase = "appendFlushed"
    /\ pack' = [Phase("idle", None) EXCEPT !.index = IndexOf(CompleteEnd), !.pending = None]
    /\ witnessed' = OwnAppend(pack.actor, Len(disk.rows))
    /\ UNCHANGED <<disk, stores, budget, pruning, observation>>

AppendFault ==
    /\ pack.phase \in {"appendBytes", "appendFlushed"} /\ fixture = "empty"
    /\ disk' = [disk EXCEPT !.rows = IF pack.phase = "appendFlushed" THEN SubSeq(@, 1, Len(@) - 1) ELSE @,
                            !.time = @ + 1]
    /\ DropHandle
    /\ UNCHANGED <<witnessed, budget, pruning, observation>>

CrashAppend ==
    /\ pack.phase = "appendBytes" /\ fixture = "repair"
    /\ disk' = [disk EXCEPT !.cut = Len(disk.rows) + 1, !.time = @ + 1]
    /\ pack' = IdlePack
    /\ stores' = [s \in Slots |-> IF Proc(s) = pack.holder THEN Closed ELSE stores[s]]
    /\ witnessed' = [s \in Slots |-> IF Proc(s) = pack.holder THEN EmptyWitness(0) ELSE witnessed[s]]
    /\ UNCHANGED <<budget, pruning, observation>>

Close(s) ==
    /\ stores[s].status # "closed"
    /\ s \in Members => Quiet
    /\ stores' = [stores EXCEPT ![s] = Closed]
    /\ CASE s \notin Members -> UNCHANGED <<pack, budget>>
         [] pack.refs > 1 ->
              /\ pack' = [pack EXCEPT !.refs = @ - 1]
              /\ UNCHANGED budget
         [] OTHER ->
              /\ IF Mutant = "TouchAfterRelease"
                 THEN /\ pack' = IdlePack
                      /\ budget' = [budget EXCEPT !.touchOwed = TRUE]
                 ELSE /\ pack' = [Phase("lastClose", None) EXCEPT !.refs = 0]
                      /\ UNCHANGED budget
    /\ UNCHANGED <<disk, witnessed, pruning, observation>>

TouchHeld ==
    /\ pack.phase = "lastClose"
    /\ disk' = [disk EXCEPT !.time = @ + 1]
    /\ pack' = Phase("touched", None)
    /\ UNCHANGED <<stores, witnessed, budget, pruning, observation>>

ReleaseTouched ==
    /\ pack.phase = "touched"
    /\ pack' = IdlePack
    /\ UNCHANGED <<disk, stores, witnessed, budget, pruning, observation>>

LateTouch ==
    /\ budget.touchOwed /\ pack.holder = None
    /\ disk' = [disk EXCEPT !.time = IF disk.exists THEN @ + 1 ELSE @]
    /\ budget' = [budget EXCEPT !.touchOwed = FALSE]
    /\ UNCHANGED <<pack, stores, witnessed, pruning, observation>>

\* time 0 is old. The oversized fixture can be a candidate even if recent.
Enumerate ==
    /\ fixture \in {"old", "oversized"} /\ pruning.phase = "idle" /\ disk.exists
    /\ disk.time = 0 \/ fixture = "oversized"
    /\ pruning' = [pruning EXCEPT !.phase = "listed", !.listedTime = disk.time]
    /\ UNCHANGED <<disk, pack, stores, witnessed, budget, observation>>

PruneAcquire ==
    /\ pruning.phase = "listed"
    /\ IF pack.holder = None /\ disk.exists
       THEN /\ pack' = [IdlePack EXCEPT !.holder = Pruner]
            /\ pruning' = [pruning EXCEPT !.phase = "held"]
       ELSE /\ UNCHANGED pack
            /\ pruning' = [pruning EXCEPT !.phase = "done"]
    /\ UNCHANGED <<disk, stores, witnessed, budget, observation>>

PruneRecheck ==
    /\ pack.holder = Pruner /\ pruning.phase = "held"
    /\ pack' = IdlePack
    /\ IF disk.time = pruning.listedTime \/ Mutant = "PruneNoRecheck"
       THEN /\ disk' = [disk EXCEPT !.exists = FALSE, !.magic = FALSE, !.rows = <<>>,
                                    !.cut = 0, !.truncationFailed = FALSE]
            /\ pruning' = [pruning EXCEPT !.phase = "done", !.deletion =
                   [holder |-> pack.holder, refs |-> pack.refs, time |-> disk.time,
                    touchOwed |-> budget.touchOwed]]
       ELSE /\ UNCHANGED disk
            /\ pruning' = [pruning EXCEPT !.phase = "done"]
    /\ UNCHANGED <<stores, witnessed, budget, observation>>

ClearObservation ==
    /\ observation # NoObservation
    /\ observation' = NoObservation
    /\ UNCHANGED <<disk, pack, stores, witnessed, budget, pruning>>

\* The environment may stop issuing operations once custody is settled.
Finish ==
    /\ pack.holder = None /\ \A s \in Slots : stores[s].status = "closed"
    /\ pruning.phase \in {"idle", "done"} /\ ~budget.touchOwed
    /\ budget' = [budget EXCEPT !.done = TRUE]
    /\ UNCHANGED <<disk, pack, stores, witnessed, pruning, observation>>

\* Link reload mints a fresh SDK openId, clearing that link's in-process witness
\* so its next open must run the tripwire again.
Reload(s) ==
    /\ s = "A" /\ stores[s].status = "closed"
    /\ budget.opens[s] = 1 /\ witnessed[s].gen # 0
    /\ witnessed' = [witnessed EXCEPT ![s] = EmptyWitness(0)]
    /\ UNCHANGED <<disk, pack, stores, budget, pruning, observation>>

Step ==
    \/ \E s \in Slots : Open(s, TRUE) \/ Open(s, FALSE) \/ Close(s) \/ Fallback(s) \/ Reload(s)
    \/ Scan \/ Witness \/ ZeroMagic \/ ZeroFails \/ CrashZeroed \/ DiscardTruncate
    \/ \E i \in 1..5 : Damage(i)
    \/ RepairHeader \/ RepairTruncate \/ CrashRepair
    \/ \E s \in Slots, i \in Offsets : Hit(s, i)
    \/ \E s \in Slots, k \in {"base", "x"}, failed \in BOOLEAN : WriteBytes(s, k, failed)
    \/ FlushAppend \/ AppendCommit \/ AppendFault \/ CrashAppend
    \/ TouchHeld \/ ReleaseTouched \/ LateTouch
    \/ Enumerate \/ PruneAcquire \/ PruneRecheck \/ Finish

Next ==
    /\ UNCHANGED fixture
    /\ \/ budget.done /\ UNCHANGED vars
       \/ ClearObservation
       \/ ~budget.done /\ observation = NoObservation /\ Step

Spec == Init /\ [][Next]_vars

------------------------------------------------------------------------
(* Laws. The observations carry only facts from the operation they record. *)

RowType == [id : RecordIds, writer : Slots \cup {None}, born : Generations,
            key : Keys, value : 1..2, worksets : Worksets, shape : Shapes, failed : BOOLEAN]

TypeOK ==
    /\ fixture \in Fixtures
    /\ disk.exists \in BOOLEAN /\ disk.magic \in BOOLEAN /\ disk.gen \in Generations
    /\ disk.cut \in 0..5 /\ disk.impossible \in BOOLEAN /\ disk.time \in Nat
    /\ disk.truncationFailed \in BOOLEAN /\ disk.poisoned \subseteq Processes
    /\ Len(disk.rows) <= 5
    /\ \A i \in DiskSlots : disk.rows[i] \in RowType
    /\ pack.holder \in Processes \cup {None, Pruner}
    /\ pack.refs \in 0..2 /\ pack.index \subseteq Offsets
    /\ pack.phase \in {"idle", "scan", "witness", "repair", "repairHeader", "repairCut",
                       "reject", "zeroed", "appendBytes", "appendFlushed", "lastClose", "touched"}
    /\ pack.actor \in Slots \cup {None} /\ pack.repairFrom \in Generations
    /\ IF pack.phase \in {"appendBytes", "appendFlushed"}
       THEN pack.pending \in RowType
       ELSE pack.pending = None
    /\ stores \in [Slots -> [status : Attached \cup {"closed", "held", "refused", "detached"},
                             checked : BOOLEAN, blocker : Processes \cup {None, Pruner}]]
    /\ witnessed \in [Slots -> [gen : Generations, end : 0..6,
                                 own : SUBSET Offsets, sampled : SUBSET RecordIds]]
    /\ budget.opens \in [Slots -> 0..2] /\ budget.writes \in 0..2
    /\ budget.damaged \in BOOLEAN /\ budget.touchOwed \in BOOLEAN /\ budget.done \in BOOLEAN
    /\ pruning.phase \in {"idle", "listed", "held", "done"} /\ pruning.listedTime \in Nat

IndexCoherence ==
    /\ pack.index \subseteq DiskSlots
    /\ pack.holder \notin Processes => pack.index = {}
    /\ ~disk.exists => disk.rows = <<>> /\ ~disk.magic /\ disk.cut = 0
    /\ disk.cut # 0 => disk.cut <= Len(disk.rows) + 1
    /\ pack.holder \in Processes /\ Quiet => disk.exists /\ disk.magic /\ pack.index = IndexOf(CompleteEnd)
    /\ Cardinality({disk.rows[i].id : i \in DiskSlots}) = Len(disk.rows)

SharedPackHandle ==
    \A s \in Slots : stores[s].status = "held" => stores[s].blocker # Proc(s)

ExclusivePackHandle ==
    /\ pack.refs = Cardinality(Members)
    /\ pack.phase \in {"lastClose", "touched"} => pack.holder \in Processes /\ pack.refs = 0
    /\ \A s \in Members : pack.holder = Proc(s) /\ Proc(s) \notin disk.poisoned
    /\ \A s \in Slots : stores[s].status = "held" => stores[s].blocker \in Processes \cup {Pruner}
    /\ (pack.holder = Pruner) = (pruning.phase = "held")
    /\ pruning.deletion # NoDeletion =>
           /\ pruning.deletion.holder = Pruner /\ pruning.deletion.refs = 0
           /\ pruning.deletion.time = pruning.listedTime /\ ~pruning.deletion.touchOwed

DurableRejectionAndRepairOrder ==
    /\ disk.truncationFailed => ~disk.magic
    /\ pack.phase = "zeroed" => ~disk.magic
    /\ observation.kind = "repair" => observation.after > observation.before

AppendAuthorizedOnlyAfterFlush ==
    \A s \in Slots :
        disk.exists /\ witnessed[s].gen = disk.gen =>
            \A i \in witnessed[s].own :
                /\ i \in DiskSlots
                /\ disk.rows[i].writer = s /\ disk.rows[i].born = disk.gen

FailedCaptureNeverStored ==
    \A i \in DiskSlots : ~disk.rows[i].failed

BudgetAbortPreservesEnd ==
    observation.kind = "abort" => observation.before = observation.after

StaleGenerationNeverTrusted ==
    observation.kind = "hit" /\ observation.sources # {} =>
        observation.sources \subseteq {observation.gen}

NoUncheckedRecordServed ==
    observation.kind = "hit" =>
        LET s == observation.slot
            i == observation.offset
            r == disk.rows[i]
        IN /\ s \in Members /\ stores[s].status = "ready" /\ stores[s].checked
           /\ disk.exists /\ disk.magic /\ ~disk.truncationFailed /\ disk.gen = observation.gen
           /\ i \in pack.index /\ r.id = observation.id
           /\ ForReader(r) /\ Sound(r) /\ ~r.failed /\ r.value = Value(s, r.key)
           /\ \/ observation.proof
              \/ r.writer = s /\ r.born = disk.gen
                 /\ witnessed[s].gen = disk.gen /\ i \in witnessed[s].own
====
