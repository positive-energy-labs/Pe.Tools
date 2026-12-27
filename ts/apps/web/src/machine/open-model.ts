import type { CapabilityRecent, MachineSession } from "@pe/host-contracts/agent";

type HeldModel = NonNullable<MachineSession["documents"]>[number];

interface DocRow {
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly selector: string;
  readonly cloud: boolean;
  readonly savedYear: number | null;
  readonly savedYearFailure: string | null;
  readonly lastYear: number | null;
  readonly openIn: { readonly session: MachineSession; readonly document: HeldModel } | null;
}

const docSelectorOf = (recent: CapabilityRecent): string =>
  !recent.isCloud
    ? recent.path
    : recent.region && recent.projectGuid && recent.modelGuid
      ? `cld://${recent.region}/{${recent.projectGuid}}p/{${recent.modelGuid}}${encodeURIComponent(recent.title)}.rvt`
      : recent.path.startsWith("cld:")
        ? recent.path
        : `recent:${recent.title}`;

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

function cloudIdentity(value: {
  path?: string | null;
  region?: string | null;
  projectGuid?: string | null;
  modelGuid?: string | null;
}): string | null {
  const path = /^cld:\/\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(value.path ?? "");
  const guid = (segment: string | undefined) => segment?.match(/^\{([^}]+)\}/)?.[1] ?? segment;
  const region = value.region ?? path?.[1];
  const project = value.projectGuid ?? guid(path?.[2]);
  const model = value.modelGuid ?? guid(path?.[3]);
  return region && project && model
    ? JSON.stringify([region, project, model].map((part) => part.toLowerCase()))
    : null;
}

export function modelRows(
  sessions: readonly MachineSession[],
  recents: readonly CapabilityRecent[],
): DocRow[] {
  const held = sessions.flatMap((session) =>
    (session.documents ?? []).map((document) => ({ session, document })),
  );
  const claimed = new Set<(typeof held)[number]>();
  const rows: DocRow[] = [];
  for (const recent of recents) {
    const identity = recent.isCloud ? cloudIdentity(recent) : null;
    if (
      rows.some((row) =>
        identity ? identity === cloudIdentity({ path: row.selector }) : same(row.path, recent.path),
      )
    )
      continue;
    const open =
      held.find((entry) =>
        identity
          ? identity ===
            cloudIdentity({
              path: entry.document.key.modelPath,
              region: entry.document.key.cloudRegion,
              projectGuid: entry.document.key.cloudProjectGuid,
              modelGuid: entry.document.key.cloudModelGuid,
            })
          : same(entry.document.key.modelPath, recent.path),
      ) ?? null;
    if (open) claimed.add(open);
    rows.push({
      key: recent.path,
      title: recent.title,
      path: recent.path,
      selector: docSelectorOf(recent),
      cloud: recent.isCloud,
      savedYear: recent.savedYear,
      savedYearFailure: null,
      lastYear: recent.year,
      openIn: open,
    });
  }
  for (const entry of held)
    if (!claimed.has(entry) && entry.document.key.modelPath)
      rows.push({
        key: entry.document.key.modelPath,
        title: entry.document.key.title ?? entry.document.key.modelPath,
        path: entry.document.key.modelPath,
        selector: entry.document.key.modelPath,
        cloud: Boolean(entry.document.key.cloudModelGuid),
        savedYear: null,
        savedYearFailure: null,
        lastYear: null,
        openIn: entry,
      });
  return rows;
}

export type Recents = { result?: { recents?: CapabilityRecent[] } };
