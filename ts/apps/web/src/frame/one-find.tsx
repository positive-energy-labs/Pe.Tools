/**
 * ONE FIND, shared by the frame's find (find.tsx) and the bare `/find` page Pe.App pre-warms in its
 * overlay (frozen wire, one-surface-20261208). It keeps every bit of state in memory: the overlay
 * drops `pe.op` from any URL but exactly `/find`.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  documentKeySchema,
  openFenceSchema,
  type Capability,
  type CapabilityCatalog,
} from "@pe/host-contracts/agent";
import { emptyListSearch, type ListSearch } from "@pe/host-contracts/agent/list-search";
import { Palette, useCollection, type Node } from "@pe/ui/list";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { previousOf, useResourceReading } from "#/host/environment-state";
import { findOp, findPage, runOp, type FindOp, type FindTarget } from "./run-op";

/** One Find's four Revit groups; a facet chip is the address's one `group` pill. */
const FACETS = ["Commands", "Views", "Families", "Elements"] as const;
const groups = [
  "Waiting on you",
  "Recent views",
  ...FACETS,
  "Subject",
  "Actions",
  "Places",
  "Tools",
  "Documents",
  "Pea",
  "Desk and session",
];
export type FindRow = {
  key: string;
  group: string;
  title: string;
  sub?: string | null;
  aside?: string;
  /** A state mark drawn where `aside` would be. */
  mark?: ReactNode;
  /** Words the fuzzy match reads beside the title. */
  words?: string;
  near?: number;
  refusal?: string | null;
} & ({ open(): void; op?: never } | { op: FindOp; open?: never });
type Item = FindRow | { key: string; head: string };
const isHead = (item: Item): item is { key: string; head: string } => "head" in item;
const facetOf = (query: ListSearch) => query.pills.find((pill) => pill.field === "group")?.value;

/**
 * The bare `/find` page Pe.App pre-warms in its overlay (frozen wire, one-surface-20261208). All
 * state stays in memory: the overlay drops `pe.op` from any URL but exactly `/find`.
 */
const findShow = z.object({
  kind: z.literal("pe.find.show"),
  seq: z.number(),
  docKey: documentKeySchema.nullable(),
  session: z.string().min(1).nullable(),
  fence: openFenceSchema.nullable(),
});

export function BareFind() {
  const [shown, setShown] = useState<z.infer<typeof findShow> | null>(null);
  const [query, setQuery] = useState<ListSearch>(emptyListSearch);
  useEffect(() => {
    const page = findPage();
    if (!page) return;
    const hear = ({ data }: { data: unknown }) => {
      const show = findShow.safeParse(data);
      if (!show.success) return;
      setQuery(emptyListSearch());
      setShown(show.data);
    };
    page.addEventListener("message", hear);
    page.postMessage({ kind: "pe.find.ready" });
    return () => page.removeEventListener("message", hear);
  }, []);
  return (
    <main className="flex h-dvh min-h-0 flex-col bg-(--page) p-1">
      <OneFind
        label="Find in Revit"
        target={
          shown?.docKey ? { key: shown.docKey, fence: shown.fence, session: shown.session } : null
        }
        show={shown?.seq ?? 0}
        query={query}
        onQuery={setQuery}
        onEscape={() => findPage()?.postMessage({ kind: "pe.focus-return" })}
        // In Revit the overlay already closed on admission; a browser tab stays.
        onDone={() => {}}
      />
    </main>
  );
}

/**
 * ONE FIND: the palette over the caller's rows plus Revit's Commands, Views, Families and Elements,
 * in groups, matched fuzzily (list's palette mode). An empty query shows recent views; a facet chip
 * narrows to its group. Enter runs the top row; a Revit row runs its verb through `runOp`, and a
 * refusal stays on the sheet. The address is the host-contracts/agent list search.
 */
export function OneFind(props: {
  label: string;
  target: FindTarget | null;
  rows?: readonly FindRow[];
  /** Bumped on every show: selects the field and clears the last refusal. */
  show: number;
  query: ListSearch;
  onQuery: (query: ListSearch) => void;
  onEscape: () => void;
  onDone: () => void;
}) {
  const { target, query, show } = props;
  const text = query.keywords.trim();
  const facet = facetOf(query);
  const [notice, setNotice] = useState<FindNotice | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setNotice(null);
    const input = box.current?.querySelector("input");
    input?.focus({ preventScroll: true });
    input?.select();
  }, [show]);
  const choose = (group?: string) =>
    props.onQuery({ ...query, pills: group ? [{ field: "group", op: "=", value: group }] : [] });
  const revit = useRevitRows(target, show, text, !facet || facet === "Elements");
  const familyCount = revit.snapshot?.familyTypeCount;
  const placeMatchingFamilies: FindRow = {
    key: "action:place-matching-families",
    group: "Families",
    title: "Place matching families",
    sub:
      familyCount == null
        ? null
        : `${familyCount} loaded family type${familyCount === 1 ? "" : "s"}`,
    words: "family families type place matching",
    open: () => {
      setNotice(null);
      props.onQuery({
        ...emptyListSearch(),
        pills: [{ field: "group", op: "=", value: "Families" }],
      });
      box.current?.querySelector("input")?.focus({ preventScroll: true });
    },
  };
  const rows = [
    ...(props.rows ?? []),
    ...(target && text ? [placeMatchingFamilies] : []),
    ...(text || facet ? [...revit.commands, ...(revit.snapshot?.rows ?? [])] : revit.recent),
    ...revit.elements,
  ].toSorted((a, b) => (b.near ?? 0) - (a.near ?? 0));
  // A pasted link's row stands alone; every other row sits under its group's head.
  const nodes: Node<Item>[] = [
    ...rows
      .filter((row) => !groups.includes(row.group))
      .map((row) => ({ key: row.key, item: row })),
    ...groups.flatMap((group) => {
      const children = rows
        .filter((row) => row.group === group)
        .map((row) => ({ key: row.key, item: row }));
      return children.length ? [{ key: group, item: { key: group, head: group }, children }] : [];
    }),
  ];
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const said = notice ?? revit.snapshot?.notice ?? revit.commandsNotice;
  const pick = async (row: FindRow) => {
    if (row.open) return row.open();
    const outcome = await row.op(target);
    switch (outcome.outcome) {
      case "ok":
        props.onDone();
        return;
      case "refused":
        setNotice({ kind: "refused", message: outcome.error.message });
        return;
      case "failed":
      case "unknown":
        setNotice({ kind: "error", message: outcome.error.message });
        return;
    }
  };
  const of = useCollection<Item>({
    nodes,
    mode: "fuzzy",
    // A head never matches by its own label, so the groups keep their order.
    text: (item) => (isHead(item) ? "" : `${item.title} ${item.words ?? ""}`),
    fields: [
      { id: "group", label: "Group", of: (item) => (isHead(item) ? item.head : item.group) },
    ],
    query,
    onQuery: (next) => (props.onQuery(next), setNotice(null)),
    refused: (item) => (isHead(item) ? null : (item.refusal ?? null)),
    onPick: (key) => {
      const row = byKey.get(key);
      if (row) void pick(row);
    },
  });
  return (
    <div
      ref={box}
      className="flex min-h-0 flex-col"
      // The rows let Escape through; a facet chip holding focus closes the same way.
      onKeyDown={(event) => event.key === "Escape" && !event.defaultPrevented && props.onEscape()}
    >
      <Palette
        of={of}
        label={props.label}
        search={{ label: props.label, placeholder: "Type to find" }}
        row={(item) =>
          isHead(item)
            ? { title: item.head }
            : {
                title: item.title,
                sub: item.sub,
                meta:
                  item.mark ??
                  (item.aside?.startsWith("Ctrl+") ? <kbd>{item.aside}</kbd> : item.aside),
              }
        }
        empty={
          <Empty story="scope" exit="Type to find">
            Nothing to open
          </Empty>
        }
      >
        {said && <OutcomeLine kind={said.kind} text={said.message} />}
        <div className="flex flex-wrap items-center gap-1 px-1" role="group" aria-label="Show only">
          {FACETS.map((group) => (
            <Button
              key={group}
              kind="quiet"
              label={`Show only ${group}`}
              pressed={facet === group}
              onPress={() => choose(facet === group ? undefined : group)}
            >
              {group}
            </Button>
          ))}
          <span className="ml-auto text-ink-2">
            <kbd>Enter</kbd> opens · <kbd>Esc</kbd> closes
          </span>
        </div>
      </Palette>
    </div>
  );
}

/**
 * Revit's rows for one document: the catalog snapshot cached for the document's open lifetime
 * across mount/unmount so reopening browser Find avoids repeat catalog fetches (W1-P1), recent views on
 * every show, elements per query. Without a document there are none.
 */
type FindNotice = { kind: "refused" | "error"; message: string };
type SnapshotRows = {
  scope: string;
  rows: FindRow[];
  notice: FindNotice | null;
  familyTypeCount: number | null;
};
const snapshotCache = new Map<string, SnapshotRows>();
const snapshotFlight = new Map<string, Promise<SnapshotRows>>();

function cachedSnapshot(scope: string, target: FindTarget): Promise<SnapshotRows> {
  const hit = snapshotCache.get(scope);
  if (hit) return Promise.resolve(hit);
  const active = snapshotFlight.get(scope);
  if (active) return active;
  const flight = readSnapshot(scope, target)
    .then((next) => {
      if (!next.notice) {
        if (snapshotCache.size >= 16) {
          const oldest = snapshotCache.keys().next().value;
          if (oldest !== undefined) snapshotCache.delete(oldest);
        }
        snapshotCache.set(scope, next);
      }
      return next;
    })
    .finally(() => {
      snapshotFlight.delete(scope);
    });
  snapshotFlight.set(scope, flight);
  return flight;
}

function useRevitRows(
  target: FindTarget | null,
  show: number,
  text: string,
  searchElements: boolean,
) {
  const key = target?.key;
  const session = target?.session ?? null;
  const scope = key
    ? JSON.stringify([
        key,
        session,
        target?.fence?.incarnationId,
        target?.fence?.openId,
        target?.fence?.keyEpoch,
      ])
    : null;
  type Rows = { scope: string; show: number; rows: FindRow[] };
  const [snapshot, setSnapshot] = useState<SnapshotRows | null>(() =>
    scope ? (snapshotCache.get(scope) ?? null) : null,
  );
  const [recent, setRecent] = useState<Rows | null>(null);
  const [elements, setElements] = useState<(Rows & { text: string }) | null>(null);
  useEffect(
    () =>
      guarded((live) => {
        if (!scope || !key) return;
        const hit = snapshotCache.get(scope);
        if (hit) {
          setSnapshot(hit);
          return;
        }
        void cachedSnapshot(scope, { key, session, fence: null }).then(
          (next) => live() && setSnapshot(next),
        );
      }),
    [scope, key, session],
  );
  useEffect(
    () =>
      guarded((live) => {
        if (!scope || !key) return;
        void readRecent({ key, session, fence: null }).then(
          (rows) => live() && setRecent({ scope, show, rows }),
        );
      }),
    [scope, key, session, show],
  );
  useEffect(() => {
    if (!scope || !key || !searchElements || (text.length < 2 && !/^\d$/.test(text))) return;
    let current = true;
    // A pause between keys sends one search, not one per key.
    const timer = setTimeout(() => {
      void readElements({ key, session, fence: null }, text).then(
        (rows) => current && setElements({ scope, show, text, rows }),
      );
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [scope, key, session, show, text, searchElements]);
  const commands = useRevitCommands(key, session);
  return {
    commands: commands.rows,
    commandsNotice: commands.notice,
    snapshot: snapshot?.scope === scope ? snapshot : null,
    recent: recent?.scope === scope && recent.show === show ? recent.rows : [],
    elements:
      elements?.scope === scope && elements.show === show && elements.text === text
        ? elements.rows
        : [],
  };
}

/** An effect body that can tell whether it is still current; its cleanup retires it. */
function guarded(run: (live: () => boolean) => unknown) {
  let on = true;
  run(() => on);
  return () => {
    on = false;
  };
}

async function readSnapshot(scope: string, target: FindTarget): Promise<SnapshotRows> {
  const [browser, families] = await Promise.all([
    runOp("revit.catalog.project-browser", { view: "Items", budget: { maxEntries: 5000 } }, target),
    runOp(
      "revit.catalog.loaded-families",
      { projection: { view: "Full" }, budget: { maxEntries: 5000 } },
      target,
    ),
  ]);
  const failed = [browser, families].find((read) => !read.ok);
  return {
    scope,
    familyTypeCount: families.ok ? families.result.summary.totalTypes : null,
    notice:
      failed && !failed.ok
        ? {
            kind: failed.outcome === "refused" ? "refused" : "error",
            message: failed.error.message,
          }
        : null,
    rows: [
      ...(browser.ok ? browser.result.items : []).flatMap(
        ({ handle: { elementId, label }, browserPath }) =>
          elementId ? [viewRow("Views", elementId, label, browserPath.pathLabel)] : [],
      ),
      ...(families.ok ? families.result.families : []).flatMap((family) =>
        family.types.map(
          (type): FindRow => ({
            key: `family:${type.typeId}`,
            group: "Families",
            title: `${family.familyName}: ${type.typeName}`,
            sub: family.categoryName,
            words: "family type place",
            op: findOp("revit.apply.family.place", { symbolId: type.typeId }),
          }),
        ),
      ),
    ],
  };
}

/**
 * Revit's ribbon commands from the host's capability catalogue, the same rows Pea finds. The host
 * reads Revit's internal command list under the catalogue's own provenance (D-015); the browser
 * never calls it directly, so `/call` refusing an internal op never reaches this lane.
 */
function useRevitCommands(key: string | undefined, session: string | null) {
  const reading = useResourceReading<CapabilityCatalog>(
    key ? { kind: "capabilities", doc: key, ...(session ? { session } : {}) } : null,
  );
  const catalog = previousOf(reading);
  const status = catalog?.sources["Revit commands"];
  const notice: FindNotice | null =
    reading.state === "failed"
      ? { kind: "error", message: reading.message }
      : status?.state === "unknown"
        ? { kind: "error", message: status.reason }
        : null;
  const rows = (catalog?.capabilities ?? []).flatMap((row) =>
    row.kind === "revit" ? [commandRow(row)] : [],
  );
  return { rows, notice };
}

/** A `revit:<commandId>` capability row as One Find's Commands row. */
function commandRow(row: Capability): FindRow {
  const commandId = row.key.slice("revit:".length);
  // The projection's `finds` is the ribbon path then the shortcut; the path is already `sub`.
  const shortcut = row.finds?.find((word) => word !== row.description);
  return {
    key: `command:${commandId}`,
    group: "Commands",
    title: row.title,
    sub: row.description,
    aside: shortcut,
    words: "command",
    refusal: row.availability?.state === "unavailable" ? (row.availability.reason ?? null) : null,
    op: findOp("revit.apply.command.execute", { commandId }),
  };
}

async function readRecent(target: FindTarget) {
  const read = await runOp("revit.context.recent-views", {}, target);
  const views = read.ok ? read.result.views : [];
  return views.map((view) => viewRow("Recent views", view.viewId, view.title, view.viewType));
}

async function readElements(target: FindTarget, text: string) {
  const read = await runOp(
    "revit.resolve.references",
    {
      referenceText: text,
      handleKinds: ["Element"],
      maxResults: 8,
      compact: true,
    },
    target,
  );
  return (read.ok ? read.result.candidates : []).flatMap(({ handle, label }): FindRow[] =>
    handle.elementId
      ? [
          {
            key: `element:${handle.elementId}`,
            group: "Elements",
            title: label,
            sub: handle.categoryName,
            // The resolver matched on more than the label; the query it answered keeps the row.
            words: text,
            op: findOp("revit.context.navigate", { elementIds: [handle.elementId] }),
          },
        ]
      : [],
  );
}

const viewRow = (group: string, viewId: number, title: string, sub: string): FindRow => ({
  key: `${group}:${viewId}`,
  group,
  title,
  sub,
  words: "view sheet schedule open",
  op: findOp("revit.context.navigate", { viewId }),
});
