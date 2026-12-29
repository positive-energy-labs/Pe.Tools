# Pea instruction system

T3 delivers Pea’s instructions to each provider. Verify the resulting behavior in a real turn.

| Concern | Owner |
|---|---|
| Product posture, intent, evidence and verification | [`peaAgentInstructions`](../../../ts/packages/mcps/src/pea/instructions.ts) |
| Admission, attribution and undo | [ADR 0077](../../adr/0077-shared-capabilities-after-admission.md) |
| What exists, one line per family, always loaded | [`capabilityMap`](../../../ts/packages/mcps/src/pea/capability-map.ts), generated from the catalog's families |
| Protocol the host enforces | the refusal, which names the next call |
| Available documents and operations | `pe_find` and the generated operation catalog |
| Tool descriptions | [`peaProductTools`](../../../ts/packages/mcps/src/pea/index.ts) |
| Reusable workflows and product guides | [`bundledPeaSkills`](../../../ts/packages/product-catalog/src/skills.ts) |
| Generated Pod authoring guides | [`ScriptFileTemplates`](../../../dotnet/Pe.Revit.Scripting/Bootstrap/ScriptFileTemplates.cs) |

Author scripts and declare Pod entrypoints offline. Execution requires an exact open target. Test the generated guides separately from the provider’s use of them.
