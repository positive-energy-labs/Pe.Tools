---- MODULE DocumentIdentityConsumer ----
\* Consumer contract: one stable key addresses a document; one open-lifetime
\* fence authorizes an act. Mutant cfgs flip exactly one guard constant.
EXTENDS Integers
CONSTANTS AddressCarriesFence, CheckFence, AtomicRekey, CheckAmbiguous, SingleRekey
ASSUME AddressCarriesFence \in BOOLEAN /\ CheckFence \in BOOLEAN
    /\ AtomicRekey \in BOOLEAN /\ CheckAmbiguous \in BOOLEAN /\ SingleRekey \in BOOLEAN
VARIABLES openCount, curFence, workAt, parkedAt, addrFence,
          didBind, boundFence, boundCount, rekeys, phase
vars == <<openCount, curFence, workAt, parkedAt, addrFence,
          didBind, boundFence, boundCount, rekeys, phase>>
\* Keys: 1 = old, 2 = new (after re-key). Fences: 1, 2. 0 = none.
Init ==
  /\ openCount = 1 /\ curFence = 1
  /\ workAt = 1 /\ parkedAt = 1
  /\ addrFence = IF AddressCarriesFence THEN 1 ELSE 0
  /\ didBind = FALSE /\ boundFence = 0 /\ boundCount = 0 /\ rekeys = 0 /\ phase = "live"

Reopen ==  \* close + reopen same key: fresh fence, address unchanged
  /\ phase = "live" /\ curFence = 1
  /\ curFence' = 2 /\ didBind' = FALSE /\ boundFence' = 0 /\ boundCount' = 0
  /\ UNCHANGED <<openCount, workAt, parkedAt, addrFence, rekeys, phase>>

DuplicateOpen ==  \* second open instance claims the same key
  /\ phase = "live" /\ openCount = 1
  /\ openCount' = 2
  /\ UNCHANGED <<curFence, workAt, parkedAt, addrFence, didBind, boundFence, boundCount, rekeys, phase>>

Rekey ==  \* Save As / detach / clone: key 1 -> 2, exactly once
  /\ phase = "live" /\ (SingleRekey => rekeys = 0) /\ rekeys < 2
  /\ rekeys' = rekeys + 1
  /\ workAt' = 2
  /\ parkedAt' = IF AtomicRekey THEN 2 ELSE parkedAt
  /\ UNCHANGED <<openCount, curFence, addrFence, didBind, boundFence, boundCount, phase>>

FinishRekey ==  \* non-atomic mutant may finish later; atomic model has nothing to finish
  /\ phase = "live" /\ rekeys = 1 /\ parkedAt = 1 /\ workAt = 2
  /\ parkedAt' = 2
  /\ UNCHANGED <<openCount, curFence, workAt, addrFence, didBind, boundFence, boundCount, rekeys, phase>>

ActWithFence(f) ==  \* an act presenting fence f binds only under the guards
  /\ phase = "live" /\ ~didBind /\ f \in {1, 2}
  /\ (CheckFence => f = curFence)
  /\ (CheckAmbiguous => openCount = 1)
  /\ didBind' = TRUE /\ boundFence' = f /\ boundCount' = openCount
  /\ UNCHANGED <<openCount, curFence, workAt, parkedAt, addrFence, rekeys, phase>>

Done == phase = "live" /\ rekeys = 1 /\ parkedAt = 2 /\ phase' = "done"
        /\ UNCHANGED <<openCount, curFence, workAt, parkedAt, addrFence, didBind, boundFence, boundCount, rekeys>>
Stutter == phase = "done" /\ UNCHANGED vars

Next == Reopen \/ DuplicateOpen \/ Rekey \/ FinishRekey
        \/ ActWithFence(1) \/ ActWithFence(2) \/ Done \/ Stutter
Spec == Init /\ [][Next]_vars

NoFenceInAddress == addrFence = 0
NoStaleBind == didBind => boundFence = curFence
RekeyMovesTogether == (rekeys = 1 /\ workAt = 2) => parkedAt = 2
RekeyExactlyOnce == rekeys <= 1 /\ workAt \in {1, 2} /\ parkedAt \in {1, 2}
                     /\ (workAt = 2 => rekeys = 1)
AmbiguousNeverBinds == didBind => boundCount = 1
====
