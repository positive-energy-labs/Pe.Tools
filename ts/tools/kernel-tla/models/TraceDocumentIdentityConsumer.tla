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
  IN DispatchResolution(dispatch[1], dispatch[2], dispatch[3]) = dispatch[4]
====
