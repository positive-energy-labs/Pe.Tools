import type { Machine, MachineSession } from "./machine.ts";
import {
  capabilityPrincipals,
  defaultCapabilityIcon,
  type Capability,
  type CapabilityRecent,
} from "./capability.ts";

export type MentionMachine = {
  readonly revit: {
    readonly sessions:
      | readonly Pick<MachineSession, "row" | "attachment" | "documents" | "documentsLeg">[]
      | null;
    readonly unclassifiedAttachments: Machine["revit"]["unclassifiedAttachments"];
  };
  readonly legs: Machine["legs"];
};
export const machineAttachments = (machine: MentionMachine) => [
  ...(machine.revit.sessions ?? []).flatMap((session) =>
    session.attachment ? [session.attachment] : [],
  ),
  ...machine.revit.unclassifiedAttachments,
];

export function documentRows(catalog: { machine: MentionMachine }): Capability[] {
  const rows = new Map<string, Capability>();
  for (const { documents } of machineAttachments(catalog.machine))
    for (const doc of documents ?? []) {
      if (!doc.key || rows.has(doc.key)) continue;
      rows.set(doc.key, {
        key: doc.key,
        kind: "document",
        icon: defaultCapabilityIcon("document"),
        title: doc.title,
        finds: [doc.address ?? "", doc.isFamilyDocument ? "family" : "project"].filter(Boolean),
        description: doc.isFamilyDocument
          ? "Family document open in Revit"
          : "Project document open in Revit",
        needs: "nothing",
        effect: "query",
        mutates: false,
        principal: capabilityPrincipals(false),
        input: {},
        source: "inventory",
        rank: doc.isActive ? 1 : 0,
      });
    }
  return [...rows.values()];
}

export const recentKey = (recent: CapabilityRecent) =>
  recent.isCloud && recent.modelGuid
    ? `recent:cloud:${recent.region}/${recent.projectGuid}/${recent.modelGuid}`
    : `recent:${recent.path}`;

export const inventoryKnown = (machine: MentionMachine) =>
  machine.revit.sessions !== null &&
  !!machine.legs.sessions?.observedAtUtc &&
  !!machine.legs.attachments?.observedAtUtc &&
  !machine.legs.sessions.error &&
  !machine.legs.attachments.error &&
  machine.revit.sessions.every(
    (s) => s.documents !== null && !s.documentsLeg.error && s.attachment?.documents !== null,
  ) &&
  machine.revit.unclassifiedAttachments.every((a) => a.documents !== null);
