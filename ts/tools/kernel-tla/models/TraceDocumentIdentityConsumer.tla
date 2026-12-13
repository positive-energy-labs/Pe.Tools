---- MODULE TraceDocumentIdentityConsumer ----
EXTENDS DocumentIdentityConsumer

\* Captured by the former document-dispatch.test.ts for resolveDocumentAct (see target.ts at 1893a46cb).
Dispatches == <<
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>>>, <<"project:file:c:/local-b.rvt", <<"instance-b", "open-b", 0>>>>>>, "resolved">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>>>, <<"project:file:c:/local-a.rvt", <<"instance-b", "open-b", 0>>>>>>, "ambiguous">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "document-closed">>,
  <<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "stale-fence">>,
  <<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "resolved">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-b", 0>>>>>>, "stale-fence">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-b", "open-a", 0>>>>>>, "stale-fence">>
>>

\* A single decoded SDK publication, captured by inventory-address.test.ts.
\* <<row key, row fence, lineage event>>, using the same fence tuple as Dispatches.
WireIngest == <<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>,
               <<"save-as", "project:file:c:/local-a.rvt", "project:file:c:/local-b.rvt",
                 <<"instance-a", "open-a", 0>>, <<"instance-a", "open-a", 1>>>>>>

IngestTraceConforms ==
  LET rowKey == WireIngest[1]
      rowFence == WireIngest[2]
      event == WireIngest[3]
  IN /\ event[1] = "save-as" /\ event[2] # event[3]
     /\ rowKey = event[3] /\ rowFence = event[5]
     /\ SubSeq(event[4], 1, 2) = SubSeq(rowFence, 1, 2)
     /\ rowFence[3] = event[4][3] + 1

ReplayCut(index) ==
  LET rows == Dispatches[index][3]
      ids == {rows[i][2][2] : i \in DOMAIN rows}
  IN [id \in ids |->
      LET row == CHOOSE row \in SeqSet(rows) : row[2][2] = id
      IN Row(row[1], row[2][1], row[2][3])]

ReplayResult(index) ==
  LET dispatch == Dispatches[index]
  IN DispatchResolution(dispatch[1], dispatch[2], ReplayCut(index))

VARIABLES traceIndex, observedResult
ReplayInit == Init /\ traceIndex = 1 /\ observedResult = ReplayResult(traceIndex)
ReplayNext ==
  /\ UNCHANGED vars
  /\ traceIndex' = IF traceIndex < Len(Dispatches) THEN traceIndex + 1 ELSE traceIndex
  /\ observedResult' = ReplayResult(traceIndex')
ReplaySpec == ReplayInit /\ [][ReplayNext]_<<vars, traceIndex, observedResult>>

DispatchTraceConforms ==
  LET dispatch == Dispatches[traceIndex]
  IN /\ Cardinality(DOMAIN ReplayCut(traceIndex)) = Len(dispatch[3])
     /\ (IF observedResult = "applied" THEN "resolved" ELSE observedResult) = dispatch[4]
====
