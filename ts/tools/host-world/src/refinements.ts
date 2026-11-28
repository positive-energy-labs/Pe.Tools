interface StationSlice {
  label: string;
  modelId: string;
}

interface Refinement {
  contract: string;
  group: "sdk" | "kernel-tla";
  slice: StationSlice;
  status: "proven" | "pending-r1";
  hostProof?: string;
  sliceProof?: string;
}

const queue = { label: "SDK SdkQueueLadder.tla", modelId: "sdk/SdkQueueLadder" };
const identity = { label: "SDK DocumentIdentity.tla", modelId: "sdk/DocumentIdentity" };
const work = { label: "WorkCommit.tla", modelId: "kernel-tla/WorkCommit" };
const cut = { label: "ShellReadings.tla", modelId: "kernel-tla/ShellReadings" };
const queueSlices = [queue];

const STATION_SLICES = new Map<string, readonly StationSlice[]>([
  ["revit-r1", queueSlices],
  ["revit-r2", queueSlices],
  ["revit-r3", queueSlices],
  [
    "fence-gate",
    [
      identity,
      { label: "DocumentIdentityConsumer.tla", modelId: "kernel-tla/DocumentIdentityConsumer" },
    ],
  ],
  ["journal-drum", [work, { label: "WorkLineage.tla", modelId: "kernel-tla/WorkLineage" }]],
  [
    "host-kernel",
    [cut, { label: "KernelComposition.tla", modelId: "kernel-tla/KernelComposition" }],
  ],
]);

const PART_REFINEMENTS = new Map<string, Refinement>([
  [
    "revit-*",
    {
      contract: "RevitQueueContract",
      group: "sdk",
      status: "proven",
      hostProof: "HostWorldRefinesQueue",
      sliceProof: "SdkQueueLadderRefinesContract",
      slice: queue,
    },
  ],
  [
    "journal-drum",
    {
      contract: "WorkCommitContract",
      group: "kernel-tla",
      status: "proven",
      hostProof: "HostWorldRefinesWork",
      sliceProof: "WorkCommitRefinesContract",
      slice: work,
    },
  ],
  [
    "host-kernel",
    {
      contract: "ClosedCutContract",
      group: "kernel-tla",
      status: "proven",
      hostProof: "HostWorldRefinesCut",
      sliceProof: "ClosedCutRefinesContract",
      slice: cut,
    },
  ],
  [
    "fence-gate",
    {
      contract: "DocFenceContract",
      group: "sdk",
      status: "proven",
      hostProof: "HostWorldRefinesFence",
      sliceProof: "DocumentIdentityRefinesFence",
      slice: identity,
    },
  ],
]);

export function slicesForPart(partId: string): readonly StationSlice[] {
  return STATION_SLICES.get(partId) ?? (partId.startsWith("revit-") ? queueSlices : []);
}

export function refinementForPart(partId: string): Refinement | undefined {
  return PART_REFINEMENTS.get(partId.startsWith("revit-") ? "revit-*" : partId);
}
