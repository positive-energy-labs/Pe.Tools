import { browserAddress, useAddressVisit } from "#/route/address-transport";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@pe/kit/lang/button";
import { Command } from "@pe/kit/lang/command";
import { EmptyState } from "@pe/kit/lang/empty";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { OpenControlScope } from "#/machine/context";
import { admittedDestination, locationLabel } from "#/navigation/model";
import { isUnseen } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor, useFace } from "#/shell/desk";
import { useShellLine, type ShellLine } from "#/shell/line-scope";
import { usePlaceVerbs } from "#/shell/kernel-scope";
import { groupedRuns, runTitle } from "#/shell/register";
import { recentRefusal, useDeskReadings, useRevitLaunch } from "./desk/model";
import { RowState, useOpenRegisterRow } from "./register-rows";
import { familyTypes, findOp, findPage, runFindOp, runOp, type FindOp } from "./run-op";

/** One Find's four Revit groups, each a plain facet chip. */
const FACETS = ["Commands", "Views", "Families", "Elements"] as const;
type Facet = (typeof FACETS)[number];
const groups = [
  "Link",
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
  words?: string;
  near?: number;
  refusal?: string | null;
} & ({ open(): void; op?: never } | { op: FindOp; open?: never });

export function RegisterFind() {
  const { state } = useShellLine();
  return (
    state.find && (
      <OpenControlScope>
        <Find request={state.find} />
      </OpenControlScope>
    )
  );
}

function Find({ request }: { request: NonNullable<ShellLine["state"]["find"]> }) {
  const line = useShellLine();
  const verbs = usePlaceVerbs(line.route);
  const [query, setQuery] = useState(request.text);
  const [select, setSelect] = useState(0);
  useEffect(() => {
    setQuery(request.text);
    setSelect((n) => n + 1);
  }, [request]);
  const go = useDestination();
  const visit = useAddressVisit();
  const face = useFace();
  const desk = useDeskDoor();
  const openRun = useOpenRegisterRow(line.closeFind);
  const { sessions, idle, recents } = useDeskReadings();
  const { run, outcome, say } = useRevitLaunch(sessions);
  const { href: here, origin, pathname, search, hash } = browserAddress();
  const text = query.trim();
  const link = !/\s/.test(text) && /^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(text);
  const destination = link ? admittedDestination(text, origin) : null;
  const currentLink = pathname + search + hash;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(here);
      say({ kind: "receipt", label: "Copied this link" });
    } catch {
      say({ kind: "refused", label: "Use Ctrl+C to copy the selected link." });
    }
  };
  const opening = (change: () => void) => {
    line.closeFind();
    change();
  };
  const documents = line.allDocuments.filter(
    ({ key }) => line.allDocuments.filter((doc) => doc.key === key).length === 1,
  );
  const options: FindRow[] = [
    ...verbs.map(
      (verb): FindRow => ({
        key: `verb:${verb.id}`,
        group: "Actions",
        title: verb.label,
        words: "verb",
        near: 2,
        refusal: verb.refusal,
        open: () => opening(verb.open),
      }),
    ),
    ...(line.subject?.options.map(
      (option): FindRow => ({
        key: `subject:${option.id}`,
        group: "Subject",
        title: option.label,
        aside: line.subject?.chosen.includes(canonicalRouteInput(option.id)) ? "here" : undefined,
        words: line.subject?.noun,
        near: 2,
        open: () => opening(() => line.subject?.choose(option.id)),
      }),
    ) ?? []),
    ...line.places.map(
      ({ tab, name, context, unwritten }): FindRow => ({
        key: `place:${tab.id}`,
        group: "Places",
        title: name,
        sub: context,
        words: "place",
        aside: line.active === tab.id ? "here" : unwritten ? `${unwritten} not written` : undefined,
        near: line.active === tab.id ? 2 : line.document?.key === tab.document ? 1 : 0,
        open: () => line.select(tab),
      }),
    ),
    ...line.allTools.map(({ route, name, needs }): FindRow => {
      const doc = line.document;
      const fits =
        !doc || (needs !== "project" && needs !== "family") || doc.family === (needs === "family");
      return {
        key: `tool:${route}`,
        group: "Tools",
        title: name,
        words: "tool",
        near: fits && doc ? 1 : 0,
        sub: doc ? `Open on ${doc.title}` : null,
        refusal: fits ? null : `${name} needs a ${needs} document.`,
        open: () => line.openTool(route, doc?.key, undefined, "find"),
      };
    }),
    ...documents.map(
      (doc): FindRow => ({
        key: `document:${doc.key}`,
        group: "Documents",
        title: doc.title,
        aside: doc.here ? "here" : undefined,
        words: "document",
        near: doc.here ? 1 : 0,
        open: () => opening(() => line.chooseDocument(doc.key)),
      }),
    ),
    ...line.works.map(
      (work): FindRow => ({
        key: `work:${work.id}`,
        group: "Places",
        title: work.label,
        sub: work.context,
        words: "work",
        aside: work.staged ? `${work.staged} not written` : undefined,
        refusal: work.url ? null : (work.reason ?? "Work has no resume address"),
        open: () => {
          const url = work.url;
          if (url) opening(() => go(url, visit()));
        },
      }),
    ),
    ...groupedRuns(line.register ?? { rows: [] }).flatMap(({ group, rows }) =>
      rows.map(
        (row): FindRow => ({
          key: `run:${row.key}`,
          group: group === "waits" ? "Waiting on you" : "Pea",
          title: runTitle(row),
          sub: row.visibleDetail ?? row.says ?? row.where,
          mark: <RowState row={row} unread={!!line.register && isUnseen(line.register, row)} />,
          words: row.threadId ? "thread run" : "run",
          refusal: row.refusal,
          open: () => openRun(row),
        }),
      ),
    ),
    ...line.directory
      .filter((thread) => !line.register?.rows.some((row) => row.key === `thread:${thread.id}`))
      .map((thread): FindRow => {
        const url = thread.url;
        return {
          key: `thread:${thread.id}`,
          group: "Pea",
          title: thread.label,
          sub: thread.context,
          words: "thread",
          refusal: url ? null : (thread.reason ?? "This thread has no address"),
          open: () => {
            if (url) opening(() => go(url, visit()));
          },
        };
      }),
    ...line.revits.map(
      (revit): FindRow => ({
        key: `revit:${revit.id}`,
        group: "Desk and session",
        title: `Restart or stop ${revit.title}`,
        sub: "Manage this session on the desk",
        open: () => opening(() => desk?.reveal(revit.id)),
      }),
    ),
    {
      key: "desk",
      group: "Desk and session",
      title: "Desk",
      aside: "Ctrl+.",
      open: () => opening(() => desk?.toggle()),
    },
    {
      key: "tutorial",
      group: "Desk and session",
      title: "Tutorial",
      open: () => opening(() => void face.toggle("tutorial")),
    },
    ...idle.map(
      (year): FindRow => ({
        key: `start:${year}`,
        group: "Desk and session",
        title: `Start Revit ${year}`,
        open: () => run("start", year),
      }),
    ),
    ...recents.map(
      (recent): FindRow => ({
        key: `recent:${recent.path}`,
        group: "Documents",
        title: recent.title,
        sub: recent.path,
        words: "recent document",
        refusal: recentRefusal(recent),
        open: () => run("open", recent.lastYear, recent.selector),
      }),
    ),
  ];
  const held = destination === currentLink;
  const linkRow: FindRow = {
    key: "link",
    group: "Link",
    title: destination
      ? `${held ? "This Place" : "Open"} · ${locationLabel(new URL(destination, origin).pathname)}`
      : "This link does not open here",
    sub: destination ?? text,
    refusal: destination ? null : "Use a link to a page in this app.",
    open: () => (held ? void copy() : destination && opening(() => go(destination, visit()))),
  };
  return (
    // A light scrim, not `bg-scrim`: the find is a glance over the work, not a modal taking it away.
    <div
      className="absolute inset-0 z-modal flex items-start justify-center bg-[color-mix(in_srgb,var(--pe-scrim)_28%,transparent)] px-4"
      onPointerDown={(event) => event.target === event.currentTarget && line.closeFind()}
    >
      <section
        role="dialog"
        aria-modal
        aria-label="Find across the app"
        className="flex max-h-[calc(100%-3rem)] w-[min(40rem,100%)] flex-col overflow-hidden rounded-b-md bg-(--pe-page) p-1 shadow-modal"
      >
        {(outcome || !link) && (
          <div className="flex min-h-(--item-h) items-center gap-2 px-2 t-small text-ink-2">
            <TooltipHint content={here}>
              <code className="face-mono min-w-0 flex-1 truncate">{here}</code>
            </TooltipHint>
            {outcome ? (
              <OutcomeLine kind={outcome.kind} label={outcome.label} />
            ) : (
              <Button kind="quiet" label="Copy this Place's link" onClick={() => void copy()}>
                Copy link <KeyHint>Ctrl+L</KeyHint>
              </Button>
            )}
          </div>
        )}
        <OneFind
          label="Find across the app"
          placeholder="Find a Place, tool, document, thread, Revit view, or paste a link"
          docKey={line.document?.key ?? null}
          rows={link ? [linkRow] : options}
          ranked={!link}
          show={select}
          query={query}
          onQuery={(value) => {
            setQuery(value);
            say(null);
          }}
          onEscape={line.closeFind}
          onDone={line.closeFind}
        />
      </section>
    </div>
  );
}

/**
 * The bare `/find` page Pe.App pre-warms in its overlay (frozen wire, one-surface-20261208). All
 * state stays in memory: the overlay drops `pe.op` from any URL but exactly `/find`.
 */
export function BareFind() {
  const [shown, setShown] = useState({ seq: 0, docKey: null as string | null });
  const [query, setQuery] = useState("");
  useEffect(() => {
    const page = findPage();
    if (!page) return;
    const hear = ({ data }: { data: unknown }) => {
      const show = data as { kind?: unknown; seq?: number; docKey?: string | null };
      if (show?.kind !== "pe.find.show") return;
      setQuery("");
      setShown({ seq: show.seq ?? 0, docKey: show.docKey ?? null });
    };
    page.addEventListener("message", hear);
    page.postMessage({ kind: "pe.find.ready" });
    return () => page.removeEventListener("message", hear);
  }, []);
  return (
    <main className="flex h-dvh min-h-0 flex-col bg-(--pe-page) p-1">
      <OneFind
        label="Find in Revit"
        placeholder="Find a command, view, family, or element"
        docKey={shown.docKey}
        show={shown.seq}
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
 * ONE FIND: the command list over the caller's rows plus Revit's Commands, Views, Families and
 * Elements. Empty query shows recent views; a facet chip narrows to its groups. Enter on a Revit row
 * runs its verb through `runOp`; a refusal stays on the sheet.
 */
export function OneFind(props: {
  label: string;
  placeholder: string;
  docKey: string | null;
  rows?: readonly FindRow[];
  /** False keeps the caller's rows as given (a pasted link). */
  ranked?: boolean;
  /** Bumped on every show: clears facets and the last refusal, and selects the field. */
  show: number;
  query: string;
  onQuery: (query: string) => void;
  onEscape: () => void;
  onDone: () => void;
}) {
  const { docKey, query, show } = props;
  const text = query.trim();
  const [facets, setFacets] = useState<ReadonlySet<Facet>>(new Set());
  const [refusal, setRefusal] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setFacets(new Set());
    setRefusal(null);
    const input = box.current?.querySelector("input");
    input?.focus({ preventScroll: true });
    input?.select();
  }, [show]);
  const revit = useRevitRows(docKey, show, text);
  const narrowed = (rows: readonly FindRow[]) =>
    facets.size ? rows.filter((row) => facets.has(row.group as Facet)) : rows;
  const rows =
    props.ranked === false
      ? (props.rows ?? [])
      : rank(
          narrowed([...(props.rows ?? []), ...(text || facets.size ? revit.all : revit.recent)]),
          text,
        );
  const cap = text ? 8 : 5;
  const pick = async (row: FindRow) => {
    if (row.open) return row.open();
    const outcome = await runFindOp(row.op, docKey);
    if (outcome.ok) props.onDone();
    else setRefusal(outcome.error.message);
  };
  return (
    <div
      ref={box}
      className="flex min-h-0 flex-col gap-1"
      // The list handles its own Escape; this one is for a facet chip holding focus.
      onKeyDown={(event) => event.key === "Escape" && props.onEscape()}
    >
      <Command<FindRow & { value: string; label: string }>
        label={props.label}
        placeholder={props.placeholder}
        query={query}
        onQueryChange={(value) => {
          props.onQuery(value);
          setRefusal(null);
        }}
        onEscape={props.onEscape}
        onPick={(row) => void pick(row)}
        empty={
          <EmptyState
            story={text ? "filter" : "scope"}
            exit={text ? "Try fewer words" : "Type to find"}
          >
            {text ? `Nothing matches “${text}”` : "Nothing to open"}
          </EmptyState>
        }
        groups={groups.map((group) => ({
          key: group,
          label: group === "Link" ? "" : group,
          items: rows
            .filter((row) => row.group === group)
            .slice(0, cap)
            .map((row) => ({
              ...row,
              value: row.key,
              label: row.title,
              aside: row.sub ?? undefined,
              meta:
                row.mark ??
                (row.aside?.startsWith("Ctrl+") ? <KeyHint>{row.aside}</KeyHint> : row.aside),
            })),
        }))}
      />
      {(refusal ?? revit.refusal) && (
        <OutcomeLine kind="refused" label={(refusal ?? revit.refusal)!} />
      )}
      <div className="flex flex-wrap items-center gap-1 px-1" role="group" aria-label="Show only">
        {FACETS.map((facet) => (
          <Button
            key={facet}
            kind="quiet"
            label={`Show only ${facet}`}
            pressed={facets.has(facet)}
            onClick={() =>
              setFacets((on) => {
                const next = new Set(on);
                if (!next.delete(facet)) next.add(facet);
                return next;
              })
            }
          >
            {facet}
          </Button>
        ))}
        <span className="ml-auto t-small text-ink-2">
          <KeyHint>Enter</KeyHint> opens · <KeyHint>Esc</KeyHint> closes
        </span>
      </div>
    </div>
  );
}

/**
 * Revit's rows for one document: the catalog snapshot once per document, recent views on every
 * show, elements per query. Without a document there are none.
 */
function useRevitRows(docKey: string | null, show: number, text: string) {
  type Rows = { doc: string; text?: string; rows: FindRow[]; refusal?: string | null };
  const [snapshot, setSnapshot] = useState<Rows | null>(null);
  const [recent, setRecent] = useState<Rows | null>(null);
  const [elements, setElements] = useState<Rows | null>(null);
  useEffect(
    () =>
      guarded(
        (live) => docKey && void readSnapshot(docKey).then((next) => live() && setSnapshot(next)),
      ),
    [docKey],
  );
  useEffect(
    () =>
      guarded(
        (live) => docKey && void readRecent(docKey).then((next) => live() && setRecent(next)),
      ),
    [docKey, show],
  );
  useEffect(
    () =>
      guarded((live) =>
        // A pause between keys sends one search, not one per key.
        setTimeout(
          () =>
            docKey &&
            text.length > 1 &&
            live() &&
            void readElements(docKey, text).then((next) => live() && setElements(next)),
          150,
        ),
      ),
    [docKey, text],
  );
  const mine = (rows: Rows | null) => (rows?.doc === docKey ? rows : null);
  return {
    all: [
      ...(mine(snapshot)?.rows ?? []),
      ...(mine(elements)?.text === text ? elements!.rows : []),
    ],
    recent: mine(recent)?.rows ?? [],
    refusal: mine(snapshot)?.refusal ?? null,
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

async function readSnapshot(doc: string) {
  const [commands, browser, families] = await Promise.all([
    runOp("revit.read.commands.list", {}, doc),
    runOp("revit.catalog.project-browser", { view: "Items", budget: { maxEntries: 5000 } }, doc),
    runOp(
      "revit.catalog.loaded-families",
      { projection: { view: "Full" }, budget: { maxEntries: 5000 } },
      doc,
    ),
  ]);
  const failed = [commands, browser, families].find((read) => !read.ok);
  return {
    doc,
    refusal: failed && !failed.ok ? failed.error.message : null,
    rows: [
      ...(commands.ok ? commands.result.rows : []).map(
        (row): FindRow => ({
          key: `command:${row.id}`,
          group: "Commands",
          title: row.title,
          sub: row.path,
          aside: row.shortcut ?? undefined,
          words: "command",
          op: findOp("revit.apply.command.execute", { commandId: row.id }),
        }),
      ),
      ...(browser.ok ? browser.result.items : []).flatMap(
        ({ handle: { elementId, label }, browserPath }) =>
          elementId ? [viewRow("Views", elementId, label, browserPath.pathLabel)] : [],
      ),
      ...(families.ok ? families.result.families : []).flatMap((family) =>
        familyTypes(family).map(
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

async function readRecent(doc: string) {
  const read = await runOp("revit.context.recent-views", {}, doc);
  const views = read.ok ? read.result.views : [];
  return {
    doc,
    rows: views.map((view) => viewRow("Recent views", view.viewId, view.title, view.viewType)),
  };
}

async function readElements(doc: string, text: string) {
  const request = {
    referenceText: text,
    handleKinds: ["Element" as const],
    maxResults: 8,
    compact: true,
  };
  const read = await runOp("revit.resolve.references", request, doc);
  const rows = (read.ok ? read.result.candidates : []).flatMap(({ handle, label }): FindRow[] =>
    handle.elementId
      ? [
          {
            key: `element:${handle.elementId}`,
            group: "Elements",
            title: label,
            sub: handle.categoryName,
            words: "element select",
            op: findOp("revit.context.navigate", { elementIds: [handle.elementId] }),
          },
        ]
      : [],
  );
  return { doc, text, rows };
}

const viewRow = (group: string, viewId: number, title: string, sub: string): FindRow => ({
  key: `${group}:${viewId}`,
  group,
  title,
  sub,
  words: "view sheet schedule open",
  op: findOp("revit.context.navigate", { viewId }),
});

/** Require every query word. A title prefix leads, followed by word starts, then infixes. */
function rank(rows: readonly FindRow[], text: string) {
  const query = text.toLowerCase().split(/\s+/).filter(Boolean);
  return rows
    .flatMap((row) => {
      const title = row.title.toLowerCase();
      const words = [title, row.sub, row.words, row.group].join(" ").toLowerCase();
      const scores = query.map((word) =>
        title.startsWith(word)
          ? 8
          : title.split(/\W+/).some((part) => part.startsWith(word))
            ? 6
            : words.split(/\W+/).some((part) => part.startsWith(word))
              ? 4
              : words.includes(word)
                ? 1
                : 0,
      );
      return scores.includes(0)
        ? []
        : [{ row, score: scores.reduce<number>((sum, score) => sum + score, 0) }];
    })
    .sort((a, b) => (query.length ? b.score - a.score : 0) || (b.row.near ?? 0) - (a.row.near ?? 0))
    .map(({ row }) => row);
}
