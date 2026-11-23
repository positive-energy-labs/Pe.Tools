---- MODULE DocumentIdentityConsumer ----
\* Consumer contract: one stable key addresses a document; one open-lifetime
\* fence authorizes an act. Mutant cfgs flip exactly one guard constant.
EXTENDS Integers, Sequences
CONSTANTS AddressCarriesFence, CheckFence, AtomicRekey, CheckAmbiguous, SingleRekey
ASSUME AddressCarriesFence \in BOOLEAN /\ CheckFence \in BOOLEAN
    /\ AtomicRekey \in BOOLEAN /\ CheckAmbiguous \in BOOLEAN /\ SingleRekey \in BOOLEAN
VARIABLES openCount, curFence, workAt, parkedAt, addrFence,
          didBind, boundFence, boundCount, rekeys, phase
vars == <<openCount, curFence, workAt, parkedAt, addrFence,
          didBind, boundFence, boundCount, rekeys, phase>>
\* Keys: 1 = old, 2 = new (after re-key). Positive integers name distinct fences.
Init ==
  /\ openCount = 1 /\ curFence = 1
  /\ workAt = 1 /\ parkedAt = 1
  /\ addrFence = IF AddressCarriesFence THEN 1 ELSE 0
  /\ didBind = FALSE /\ boundFence = 0 /\ boundCount = 0 /\ rekeys = 0 /\ phase = "live"

Reopen ==  \* close + reopen same key: fresh fence, address unchanged
  /\ phase = "live" /\ curFence = rekeys + 1
  /\ curFence' = curFence + 1 /\ didBind' = FALSE /\ boundFence' = 0 /\ boundCount' = 0
  /\ UNCHANGED <<openCount, workAt, parkedAt, addrFence, rekeys, phase>>

DuplicateOpen ==  \* second open instance claims the same key
  /\ phase = "live" /\ openCount = 1
  /\ openCount' = 2
  /\ UNCHANGED <<curFence, workAt, parkedAt, addrFence, didBind, boundFence, boundCount, rekeys, phase>>

Rekey ==  \* An in-place Save As advances the key and the fence together.
  /\ phase = "live" /\ (SingleRekey => rekeys = 0) /\ rekeys < 2
  /\ rekeys' = rekeys + 1
  /\ workAt' = 2
  /\ parkedAt' = IF AtomicRekey THEN 2 ELSE parkedAt
  /\ curFence' = curFence + 1
  /\ didBind' = FALSE /\ boundFence' = 0 /\ boundCount' = 0
  /\ UNCHANGED <<openCount, addrFence, phase>>

FinishRekey ==  \* non-atomic mutant may finish later; atomic model has nothing to finish
  /\ phase = "live" /\ rekeys = 1 /\ parkedAt = 1 /\ workAt = 2
  /\ parkedAt' = 2
  /\ UNCHANGED <<openCount, curFence, workAt, addrFence, didBind, boundFence, boundCount, rekeys, phase>>

DispatchStatus(count, fenceMatches) ==
  IF count = 0 THEN "document-closed"
  ELSE IF CheckAmbiguous /\ count > 1 THEN "ambiguous"
  ELSE IF CheckFence /\ ~fenceMatches THEN "stale-fence"
  ELSE "resolved"

\* A dispatch witness carries the key and fence of every roster row in its cut.
DispatchResolution(key, fence, roster) ==
  LET held == SelectSeq(roster, LAMBDA row: row[1] = key)
  IN DispatchStatus(Len(held), IF Len(held) > 0 THEN held[1][2] = fence ELSE FALSE)

ActWithFence(f) ==
  /\ phase = "live" /\ ~didBind
  /\ DispatchStatus(openCount, f = curFence) = "resolved"
  /\ didBind' = TRUE /\ boundFence' = f /\ boundCount' = openCount
  /\ UNCHANGED <<openCount, curFence, workAt, parkedAt, addrFence, rekeys, phase>>

Done == phase = "live" /\ rekeys = 1 /\ parkedAt = 2 /\ phase' = "done"
        /\ UNCHANGED <<openCount, curFence, workAt, parkedAt, addrFence, didBind, boundFence, boundCount, rekeys>>
Stutter == phase = "done" /\ UNCHANGED vars

Next == Reopen \/ DuplicateOpen \/ Rekey \/ FinishRekey
        \/ (\E f \in 1..4: ActWithFence(f)) \/ Done \/ Stutter
Spec == Init /\ [][Next]_vars

NoFenceInAddress == addrFence = 0
NoStaleBind == didBind => boundFence = curFence
RekeyMovesTogether == (rekeys = 1 /\ workAt = 2) => parkedAt = 2
RekeyExactlyOnce == rekeys <= 1 /\ workAt \in {1, 2} /\ parkedAt \in {1, 2}
                     /\ (workAt = 2 => rekeys = 1)
AmbiguousNeverBinds == didBind => boundCount = 1
====
