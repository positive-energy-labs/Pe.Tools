window.kernelEvidence = {
  kernel: {
    summary: "The web shell captures the route entry and host basis with each invocation. It rejects a publication's edits if that captured basis is no longer current.",
    sources: [
      { path: "ts/apps/web/src/shell/kernel.ts", line: 360, label: "Attach a route and capture its basis" },
      { path: "ts/apps/web/src/shell/kernel.ts", line: 409, label: "Fence edits to published route views" },
    ],
    limits: "The shell governs the route view and its interactions. The host owns durable execution.",
  },
  bridge: {
    summary: "The host bridge wires the private dispatcher to journal ownership. The Revit bridge gates the registered operation and routes Revit-thread operations through the SDK queue.",
    sources: [
      { path: "ts/apps/host/src/action-journal.ts", line: 1685, label: "Bind native step identity to the journal" },
      { path: "ts/packages/host-internal/src/dispatch.ts", line: 716, label: "Check shell fence and send on the private connection" },
      { path: "ts/apps/host/src/bridge.ts", line: 275, label: "Keep dispatched requests pending on socket loss" },
      { path: "dotnet/Pe.Revit.Global/Services/Host/BridgeAgent.cs", line: 286, label: "Check operation and schedule against its resolved document" },
    ],
    limits: "This WebSocket is a private implementation detail. Native operations also distinguish Revit-thread and off-thread handlers.",
  },
  revit: {
    summary: "Revit executes the registered operation through OpRunner. The runner derives its scope from the operation effect, watches Revit changes, and reports what it observed.",
    sources: [
      { path: "dotnet/Pe.App/AppCore.cs", line: 77, label: "Initialize host integration inside the Revit payload" },
      { path: "dotnet/Pe.Revit.Global/Services/Host/OpRunner.cs", line: 26, label: "Execute, observe, and report touched state" },
    ],
    limits: "The runner can report an unauthorized commit. This detection does not undo the commit.",
  },
  sdk: {
    summary: "The bridge starts an SDK OpAttempt before a mutation and uses the SDK RevitTaskQueue for Revit-thread dispatch. The queue uses Revit ExternalEvent to enter the API thread.",
    sources: [
      { path: "global.json", line: 8, label: "SDK version pinned by Pe.Tools" },
      { path: "dotnet/Pe.Revit.Global/Services/Host/BridgeAgent.cs", line: 567, label: "Call native attempt admission" },
      { path: "../Pe.Revit.Sdk/source/Pe.Revit.Loader/OpAttempt.cs", line: 167, label: "Sibling source: claim native attempt and begin receipt" },
      { path: "../Pe.Revit.Sdk/source/Pe.Revit.Tasks/RevitTaskQueue.cs", line: 89, label: "Sibling source: queue a Revit operation" },
      { path: "../Pe.Revit.Sdk/source/Pe.Revit.Tasks/ExternalEventDispatcher.cs", line: 68, label: "Sibling source: raise the Revit event" },
    ],
    limits: "Sibling source is inspected at 0a6eaae. Pe.Tools pins 0.1.0-beta.226. The checkout inspection does not establish that the installed bytes match.",
  },
  human: {
    summary: "The shell commits editable Work through its revisioned HTTP door. A semantic command crosses a separate admission door and receives an action receipt.",
    sources: [
      { path: "ts/apps/web/src/route/host.ts", line: 44, label: "Submit Work edit" },
      { path: "ts/apps/web/src/shell/work-feed-client.ts", line: 140, label: "Send semantic command through its handle" },
    ],
    limits: "The model’s Work generations abstract edits the person may keep changing while a native action runs.",
  },
  pea: {
    summary: "Pea resolves a discovered capability and target. The route editor uses work.apply, and semantic actions submit through the same action client as the browser.",
    sources: [
      { path: "ts/packages/mcps/src/pea/capability-tools.ts", line: 343, label: "Expose pe_do to Pea" },
      { path: "ts/packages/mcps/src/pea/capability-tools.ts", line: 1399, label: "Submit revisioned Work edits" },
      { path: "ts/packages/mcps/src/shared/admission.ts", line: 234, label: "Submit action admission" },
    ],
  },
  declaration: {
    summary: "A product’s contract declares editable Work. The host registry binds command keys to executors, and the command environment supplies Work and observation access.",
    sources: [
      { path: "ts/products/fans/contract/src/product.ts", line: 43, label: "Fans declares staged write intent in its Work schema" },
      { path: "ts/apps/host/src/command-registry.ts", line: 131, label: "Assemble executors for declared command keys" },
      { path: "ts/apps/host/src/command-executor.ts", line: 15, label: "Declare executor resources and environment" },
      { path: "ts/packages/agent-contracts/src/draft.ts", line: 179, label: "Retire a staged edit only at a covered revision" },
    ],
  },
  admission: {
    summary: "The host resolves caller context and routes semantic commands into the action journal. A running receipt returns HTTP 202. Work edits use the revision check on the Work envelope.",
    sources: [
      { path: "ts/apps/host/src/call-route.ts", line: 707, label: "Capture caller and admit semantic command" },
      { path: "ts/apps/host/src/read-fences.ts", line: 49, label: "Fence an agent write to the document open it last read" },
      { path: "ts/packages/agent-contracts/src/route-doc.ts", line: 152, label: "Refuse a stale Work edit" },
    ],
    limits: "An admission response establishes receipt state. A native answer and a later Work retirement carry their own evidence.",
  },
  journal: {
    summary: "The host action journal persists the native answer with the retirement declaration when available. Recovery drains the stored obligation and records a work.retire fact. The Save As move record lives in the Work store.",
    sources: [
      { path: "ts/apps/host/src/action-journal.ts", line: 1818, label: "Store retirement declaration with the native answer" },
      { path: "ts/apps/host/src/action-journal.ts", line: 2086, label: "Recover unfulfilled retirements from recorded paths" },
      { path: "ts/apps/host/src/action-journal.ts", line: 2110, label: "Compare live edit history and publish conditional retirement" },
      { path: "ts/apps/host/tests/journal-recovery-continuation.test.ts", line: 203, label: "File-backed host test · a same-value edit survives a second boot" },
      { path: "ts/apps/host/src/route-document-store.ts", line: 175, label: "Commit the set of Work moves" },
      { path: "ts/apps/host/src/route-document-store.ts", line: 108, label: "Recover committed Work moves" },
    ],
    limits: "A missing retirement declaration preserves staged Work. A native mutation that landed once is reconciled through retained evidence.",
  },
  executor: {
    summary: "The executor runs under the journal’s scope. It binds native dispatch and terminal evidence to a step. Work retirement is conditional on the consumed edit still standing, so a later Work edit survives.",
    sources: [
      { path: "ts/apps/host/src/action-journal.ts", line: 1686, label: "Bind a native step to dispatch validation and receipt evidence" },
      { path: "ts/apps/host/src/action-journal.ts", line: 1941, label: "Fork command under journal ownership" },
      { path: "ts/packages/agent-contracts/src/draft.ts", line: 179, label: "Check consumed and latest writer revisions" },
    ],
  },
  demand: {
    summary: "The browser derives scoped reading demand from its admitted route. The host coalesces native reads and tracks which demands remain current.",
    sources: [
      { path: "ts/apps/web/src/shell/typed-mount.ts", line: 660, label: "Derive route reading demand" },
      { path: "ts/packages/runtime/src/demand.ts", line: 60, label: "Share the read flight until its last lease releases" },
      { path: "ts/apps/host/src/native-reads.ts", line: 166, label: "Check current demand before dispatch" },
      { path: "ts/apps/host/src/builtin-inputs.ts", line: 121, label: "Compose host reading ownership" },
    ],
    limits: "Read demand and semantic command admission have separate request paths.",
  },
  projection: {
    summary: "The host publishes scoped readings. The browser applies shell transfers to its current cut, and a route invocation carries a captured basis. After Save As, the Work mover commits before exposing the successor projection.",
    sources: [
      { path: "ts/packages/runtime/src/route-workspace.ts", line: 1519, label: "Apply a document lineage move before publication" },
      { path: "ts/apps/host/src/host-program.ts", line: 486, label: "Apply Work lineage before publishing the shell change" },
      { path: "ts/apps/web/src/host/resource-stream.ts", line: 601, label: "Subscribe to the shell cut and apply transfers" },
      { path: "ts/packages/runtime/src/input-clock.ts", line: 11, label: "Distinguish actionable revisions from repeat samples" },
      { path: "ts/apps/host/src/machine.ts", line: 413, label: "Stamp the Machine publication" },
      { path: "ts/packages/runtime/src/route-view-store.ts", line: 76, label: "Mint the host mount epoch" },
      { path: "ts/apps/web/src/route/view-bridge.ts", line: 140, label: "Publish a page for its mount epoch" },
      { path: "ts/apps/web/src/shell/kernel.ts", line: 360, label: "Capture the route entry and basis" },
    ],
  },
  models: {
    summary: "Nine default model configurations survive at Pe.Tools 9d41c73d. TransitionMonitor is listed separately because it checks TransitionAdmission using witness state absent from the admission machine itself.",
    sources: [
      { path: "ts/tools/kernel-tla/models/ContributionLease.tla", line: 1, label: "ContributionLease · generation replacement and teardown" },
      { path: "ts/tools/kernel-tla/models/DocumentIdentityConsumer.tla", line: 1, label: "DocumentIdentityConsumer · identity, open lifetime, and lineage" },
      { path: "ts/tools/kernel-tla/models/KernelComposition.tla", line: 1, label: "KernelComposition · route, frame, and dispatch boundaries" },
      { path: "ts/tools/kernel-tla/models/RouterEntryHistory.tla", line: 1, label: "RouterEntryHistory · route entries and traversal" },
      { path: "ts/tools/kernel-tla/models/ShellReadings.tla", line: 1, label: "ShellReadings · atomic cuts and gap recovery" },
      { path: "ts/tools/kernel-tla/models/TransitionAdmission.tla", line: 1, label: "TransitionAdmission · navigation admission and parking" },
      { path: "ts/tools/kernel-tla/models/TransitionMonitor.tla", line: 1, label: "TransitionMonitor · independent admission witnesses" },
      { path: "ts/tools/kernel-tla/models/WorkCommit.tla", line: 1, label: "WorkCommit · durable move and conditional retirement" },
      { path: "ts/tools/kernel-tla/models/WorkLineage.tla", line: 1, label: "WorkLineage · distinguish and replay successive Save As events" },
      { path: "ts/tools/kernel-tla/models/KernelBasis.tla", line: 1, label: "Library · KernelBasis · basis ratchets" },
      { path: "ts/tools/kernel-tla/models/KernelObligation.tla", line: 1, label: "Library · KernelObligation · obligation settlement" },
    ],
    limits: "The roster includes the nine top-level models and two supporting libraries.",
  },
  wave2: {
    summary: "Source anchors inspected at ba1433ed. The host program composes the Work store, document lineage and publication. The checked WorkCommit and WorkLineage specifications are unchanged from the handoff baseline.",
    sources: [
      { path: "docs/ARCHITECTURE.md", line: 24, label: "Baseline ownership and package map" },
      { path: "ts/tools/kernel-tla/README.md", line: 76, label: "WorkCommit model and production trace replay" },
    ],
    limits: "Model frames come from TLC. The host source links describe the implementation that the models abstract.",
  },
};
