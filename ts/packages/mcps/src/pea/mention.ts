import {
  type Capability,
  type CapabilityRecent,
  documentRows,
  inventoryKnown,
  machineAttachments,
  type MentionMachine,
  recentKey,
} from "@pe/host-contracts/agent";
type Mention = Pick<Capability, "key" | "kind" | "title"> & {
  /** The facts a first hop may use, observed when the mention was sent. */
  facts: Record<string, string | number | boolean | null>;
  takenAt: string;
};

/** Follow observed Save As lineage from an immutable sent mention. */
export function readDocumentMention(
  catalog: { machine: MentionMachine },
  sentKey: string,
): Capability | { kind: "ambiguous" } | undefined {
  const attachments = machineAttachments(catalog.machine);
  const events = attachments
    .flatMap(({ lineage }) => lineage ?? [])
    .sort(
      (left, right) =>
        left.incarnationId.localeCompare(right.incarnationId) || left.seq - right.seq,
    );
  const seen = new Set<string>();
  let current = sentKey;
  for (const event of events) {
    if (seen.has(event.lineageId)) continue;
    seen.add(event.lineageId);
    if (event.kind === "save-as" && event.fromKey === current) current = event.toKey;
  }
  const opens = attachments
    .flatMap(({ documents }) => documents ?? [])
    .filter(({ key }) => key === current);
  if (opens.length > 1) return { kind: "ambiguous" };
  return documentRows(catalog).find((row) => row.key === current);
}

/** Build the mention for a row, snapshotting the facts a first hop needs. Pure. */
export function mentionOf(
  row: Capability,
  catalog: { at: string; machine: MentionMachine; recents?: CapabilityRecent[] },
): Mention {
  if (row.kind === "recent") {
    const recent = catalog.recents?.find((entry) => recentKey(entry) === row.key);
    // A local key carries its path; a cloud key only its guids.
    const path =
      recent?.path ??
      (row.key.startsWith("recent:cloud:") ? null : row.key.slice("recent:".length));
    return {
      key: row.key,
      kind: row.kind,
      title: row.title,
      takenAt: catalog.at,
      facts: {
        path,
        cloud: recent?.isCloud ?? null,
        region: recent?.region ?? null,
        projectGuid: recent?.projectGuid ?? null,
        modelGuid: recent?.modelGuid ?? null,
        year: recent?.year ?? null,
        savedYear: recent?.savedYear ?? null,
        open: inventoryKnown(catalog.machine) ? false : null,
        // The source `pe-revit doc open` and the Instances open launch take: a path or `cld://…`.
        openWith: path,
      },
    };
  }
  if (row.kind === "document") {
    const matches = machineAttachments(catalog.machine)
      .flatMap((session) => session.documents ?? [])
      .filter((doc) => doc.key === row.key);
    const document = matches.length === 1 ? matches[0] : undefined;
    return {
      key: row.key,
      kind: row.kind,
      title: row.title,
      takenAt: catalog.at,
      facts: {
        address: document?.address ?? null,
        family: document?.isFamilyDocument ?? null,
        active: document?.isActive ?? null,
        ambiguous: matches.length > 1,
      },
    };
  }
  return {
    key: row.key,
    kind: row.kind,
    title: row.title,
    takenAt: catalog.at,
    facts: {
      description: row.description,
      needs: row.needs,
      mutates: row.mutates,
      ...(row.package
        ? { packageId: row.package.id, sourcePath: row.package.path, sha256: row.package.sha256 }
        : {}),
    },
  };
}
