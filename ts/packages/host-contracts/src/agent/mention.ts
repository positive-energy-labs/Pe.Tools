import type { Machine, MachineSession } from "./machine.ts";
/**
 * Mention — a stable pointer the user puts in a prompt with `@`. It never retargets the thread; it
 * carries a capability row's key plus a timestamped snapshot of the facts Pea needs, so the first
 * hop lands aligned. Every door (web composer, `pea find`, `pe_find`) finds mentionable things in
 * the one capability catalog and builds a mention with `mentionOf`.
 */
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
/** Product lifetimes only; SDK openIds remain in Machine's separate document evidence. */
export const machineAttachments = (machine: MentionMachine) => [
  ...(machine.revit.sessions ?? []).flatMap((session) =>
    session.attachment ? [session.attachment] : [],
  ),
  ...machine.revit.unclassifiedAttachments,
];

/** Open documents of every answering session as capability rows, so one search finds them. */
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

/** `recent:<path>` for a local file, `recent:cloud:<region>/<projectGuid>/<modelGuid>` for a cloud model. */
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
