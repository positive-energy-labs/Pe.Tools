import type { MachineSession } from "@pe/agent-contracts";
import type { RecentDocument } from "@pe/host-contracts/pe-revit-contract";

type HeldModel = NonNullable<MachineSession["documents"]>[number];

interface DocRow {
  readonly key: string;
  readonly title: string;
  readonly path: string;
  /** The SDK `doc open` source: local path, or the exact `cld://` identity. */
  readonly selector: string;
  readonly cloud: boolean;
  readonly savedYear: number | null;
  readonly savedYearFailure: string | null;
  /** The Revit year whose recents list it, when one does. */
  readonly lastYear: number | null;
  readonly openIn: { readonly session: MachineSession; readonly document: HeldModel } | null;
}

/**
 * The SDK's `doc open` source for one MRU row: the local path, or the exact `cld://` identity when
 * Revit.ini carries it. Never a bare title when identity exists — substring matching refused
 * `…ProjectA_R25` because the title prefixes its detached clones (field, 2026-09-01).
 */
const docSelectorOf = (recent: RecentDocument): string =>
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
  path: string | null;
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
  recents: readonly RecentDocument[],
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
          ? identity === cloudIdentity(entry.document)
          : same(entry.document.path, recent.path),
      ) ?? null;
    if (open) claimed.add(open);
    rows.push({
      key: recent.path,
      title: recent.title,
      path: recent.path,
      selector: docSelectorOf(recent),
      cloud: recent.isCloud,
      savedYear: recent.savedYear,
      savedYearFailure: recent.savedYearFailure,
      lastYear: recent.year,
      openIn: open,
    });
  }
  for (const entry of held)
    if (!claimed.has(entry) && entry.document.path)
      rows.push({
        key: entry.document.path,
        title: entry.document.title ?? entry.document.path,
        path: entry.document.path,
        selector: entry.document.path,
        cloud: entry.document.persistence === "cloud",
        savedYear: null,
        savedYearFailure: null,
        lastYear: null,
        openIn: entry,
      });
  return rows;
}

/** The patch bay's picks: a jack, a socket, and the free socket's shape. Nothing is derived. */
interface LaunchDraft {
  /** A discovered row key, or a pasted source the table does not list. */
  readonly doc: string | null;
  /** A session key (`keyOf`), "new" for the free socket, or null: nothing patched yet. */
  readonly target: string | null;
  /** The free socket's year; null takes the default for the picked document. */
  readonly year: number | null;
  readonly owner: "you" | "pea";
  readonly addins: "on" | "off";
  /** The cable adapter: open detached from central (workshared and cloud models). */
  readonly detach: boolean;
  readonly links: "refuse" | "allow";
}

export const EMPTY_DRAFT: LaunchDraft = {
  doc: null,
  target: null,
  year: null,
  owner: "you",
  addins: "on",
  detach: false,
  links: "refuse",
};

export type Recents = { result?: { recents?: RecentDocument[] } };
