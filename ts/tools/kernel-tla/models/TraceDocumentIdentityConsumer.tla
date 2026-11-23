---- MODULE TraceDocumentIdentityConsumer ----
EXTENDS DocumentIdentityConsumer

\* Captured from resolveDocumentAct in document-dispatch.test.ts.
Dispatches == <<
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>>>, <<"project:file:c:/local-b.rvt", <<"instance-b", "open-b", 0>>>>>>, "resolved">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>>>, <<"project:file:c:/local-a.rvt", <<"instance-b", "open-b", 0>>>>>>, "ambiguous">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "document-closed">>,
  <<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "stale-fence">>,
  <<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>, <<<<"project:file:c:/local-b.rvt", <<"instance-a", "open-a", 1>>>>>>, "resolved">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-a", "open-b", 0>>>>>>, "stale-fence">>,
  <<"project:file:c:/local-a.rvt", <<"instance-a", "open-a", 0>>, <<<<"project:file:c:/local-a.rvt", <<"instance-b", "open-a", 0>>>>>>, "stale-fence">>
>>

VARIABLE traceIndex
ReplayInit == Init /\ traceIndex = 1
ReplayNext ==
  /\ UNCHANGED vars
  /\ traceIndex' = IF traceIndex < Len(Dispatches) THEN traceIndex + 1 ELSE traceIndex
ReplaySpec == ReplayInit /\ [][ReplayNext]_<<vars, traceIndex>>

DispatchTraceConforms ==
  LET dispatch == Dispatches[traceIndex]
      rows == dispatch[3]
      ids == {rows[i][2][2] : i \in DOMAIN rows}
      cut == [id \in ids |->
        LET row == CHOOSE row \in SeqSet(rows) : row[2][2] = id
        IN Row(row[1], row[2][1], row[2][3])]
      result == DispatchResolution(dispatch[1], dispatch[2], cut)
  IN /\ Cardinality(ids) = Len(rows)
     /\ (IF result = "applied" THEN "resolved" ELSE result) = dispatch[4]
====
