export function renderFamiliesSkill(): string {
  return [
    "---",
    "name: edit-loaded-families",
    "description: Read loaded families, propose keyed type values, review a sealed Family Foundry plan, and inspect its receipts.",
    "finds: change family parameters, edit loaded families, family types, type parameters, update families in the project, rename types, rename parameters, clean up parameter names, make the family match the cut sheet",
    "---",
    "",
    "# Edit loaded families",
    "",
    'Families Work belongs to an exact project document. Read its revision before proposing scope, native patch bytes, keyed cells or exclusions. Cell keys are the SubjectRef name:["<familyName>","<typeName>"]#field:<parameter>, never element ids.',
    "families.read captures the drafted scope. Picker changes do not read Revit. Only a complete reading can arm edits or planning. Retired attempts cannot publish parts or completion after leaving their Target or Work, even on A→B→A.",
    "A person's table-cell edit is one Timeline step. Mod+Z undoes the person's own last step, never Pea's. Stage a cell by writing its edit; use the graph's cell verbs to clear or delete one. Keep native patch edits and per-type edits mutually exclusive.",
    "Apply families shows the exact families.plan preview and commits its sealed plan id through families.apply. Work changes make the review stale. To write now, send source, sources ([{ source, familyNames }]) or include beside work in families.apply; writeIntent does not take them. To leave a change for the person, stage it at patch.edit; a saved Pod file goes there by { pod, path, sha256 }, so /pods can name its version. leftOut in the result names each family it did not write, and why. Results and receipts are readings, never Page or authored Work. The Timeline lists steps; undo and redo take the caller's own last one.",
    "Start fresh sets unreadable Work aside. Carry over reviews the missing scope and named exclusions, then applies them as one undoable Work write. Both are kernel recovery verbs.",
    "",
    "Read route:families with pe_read for its current graph, field schemas and verb inputs from the host.",
    "",
  ].join("\n");
}
