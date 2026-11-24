---- MODULE ShellReadingsColdChain ----
EXTENDS ShellReadings

MiddleKey == "middleKey"
ColdDocumentKeys == {FromKey, MiddleKey, ToKey}

\* The cold observer receives the roster at ToKey and two historical hops in its first cut.
\* Its separate scope keeps the transport/state-space checks at their original size.
IngestColdChain ==
    /\ Host.values.Inventory.lineage = "none"
    /\ LET values == [Host.values EXCEPT
                         !.Inventory.roster = {ToKey}, !.Inventory.lineage = "cold-chain"]
           first == IF Mutant = "skip_first_hop" THEN values
                    ELSE MoveSaveAs(values, FromKey, MiddleKey)
       IN Update(MoveSaveAs(first, MiddleKey, ToKey))
    /\ UNCHANGED <<act, nativeOpen, applying>>

ColdChainNext == IngestColdChain \/ UNCHANGED vars
ColdChainSpec == Init /\ [][ColdChainNext]_vars

ColdLineageAtomic ==
    [][(Host.values.Inventory.lineage = "none" /\ Host'.values.Inventory.lineage = "cold-chain") =>
        /\ Host'.values.Inventory.roster = {ToKey}
        /\ Host'.values.Places.tabs = {ToKey}
        /\ Host'.values.Places.fields[ToKey] = Host.values.Places.fields[FromKey]
        /\ Host'.values.Places.work[ToKey] = Host.values.Places.work[FromKey]
        /\ Host'.values.Threads.target = ToKey
        /\ \A previous \in {FromKey, MiddleKey} :
               /\ Host'.values.Places.fields[previous] = EmptyField
               /\ Host'.values.Places.work[previous] = ""]_vars

====
