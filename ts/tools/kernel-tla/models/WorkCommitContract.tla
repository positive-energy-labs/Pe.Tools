---- MODULE WorkCommitContract ----
\* The Work commit law WorkCommit.tla and HostWorld.tla share, refined by WorkCommitRefinesContract
\* and HostWorldRefinesWork. Editable Work mints a new version on every edit; a command consumes
\* the version it was admitted on; Revit lands at most one write per admitted command, a host
\* crash and recovery included; and staged Work clears only once its *current* version has landed,
\* so a write never retires an edit made while Revit was busy.
\* `workVersion` is the identity of the Work on display, not the newest edit: an undo restores an
\* earlier one (WorkCommit Undo), so only `minted` advances monotonically.
EXTENDS Naturals

CONSTANT Commands

VARIABLES minted, workVersion, staged, consumed, landed
contractVars == <<minted, workVersion, staged, consumed, landed>>

NoCommand == 0

\* A clear of staged Work is admitted only when some write that landed consumed the current version.
RetireOk(writes) ==
    \/ staged' = staged
    \/ staged' = FALSE /\ \E c \in Commands : writes[c] = 1 /\ consumed[c] = workVersion

ContractInit ==
    /\ minted = 1 /\ workVersion = 1 /\ staged = TRUE
    /\ consumed = [c \in Commands |-> NoCommand]
    /\ landed = [c \in Commands |-> 0]

Edit ==
    /\ minted' = minted + 1 /\ workVersion' = minted + 1 /\ staged' = TRUE
    /\ UNCHANGED <<consumed, landed>>

\* An undo restores an earlier edit; a Save As relocates Work. Either leaves Work staged.
Restore ==
    /\ workVersion' \in 0..minted /\ staged' = TRUE
    /\ UNCHANGED <<minted, consumed, landed>>

Admit(c) ==
    /\ staged = TRUE /\ workVersion > 0
    /\ consumed' = [consumed EXCEPT ![c] = workVersion]
    /\ landed' = [landed EXCEPT ![c] = 0]
    /\ UNCHANGED <<minted, workVersion, staged>>

\* One Revit write per admitted command; it may retire Work in the same step.
Land(c) ==
    /\ consumed[c] # NoCommand /\ landed[c] = 0
    /\ landed' = [landed EXCEPT ![c] = 1]
    /\ RetireOk(landed')
    /\ UNCHANGED <<minted, workVersion, consumed>>

\* A retirement after the write landed (live, or applied from the row on recovery).
Retire ==
    /\ staged' = FALSE /\ RetireOk(landed)
    /\ UNCHANGED <<minted, workVersion, consumed, landed>>

\* A settled command's record is dropped (HostWorld recycles its op slot for another op).
Drop(c) ==
    /\ consumed' = [consumed EXCEPT ![c] = NoCommand]
    /\ landed' = [landed EXCEPT ![c] = 0]
    /\ UNCHANGED <<minted, workVersion, staged>>

ContractNext == Edit \/ Restore \/ Retire \/ \E c \in Commands : Admit(c) \/ Land(c) \/ Drop(c)
ContractStep == [][ContractNext]_contractVars
ContractSpec == ContractInit /\ ContractStep

ContractSafety ==
    /\ workVersion <= minted
    /\ \A c \in Commands : landed[c] <= 1 /\ consumed[c] <= minted
    /\ ~staged => \E c \in Commands : landed[c] = 1 /\ consumed[c] = workVersion
====
