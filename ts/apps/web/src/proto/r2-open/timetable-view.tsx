/**
 * View 1 · Timetable (Fable A + Neon A/C fusion).
 *
 * Left: Document-first board (`Open now / Recent / Autodesk Cloud / New from template / .rfa Library`)
 * where every closed row already predicts its target (`→ you-25`, `→ starts 2026`, `→ you-25 · unsynced work?`).
 * Right: Launch Sentence Ticket over the 5-state facet grammar (`ask | hazard | set | default | na`),
 * inline FacetMenu popover pickers, 1-click refusal quick-fixes, expandable `all 9 flags` table,
 * live `pe-revit` CLI preview, and direct `/proto-r2-sheet` & `/proto-r2-family` links for open docs.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, useKeys } from "@pe/ui/write";
import {
  answer,
  cloudTree,
  planOpen,
  runnable,
  sessionLabel,
  type CloudNode,
  type Facet,
  type OpenAsk,
  type OpenDoc,
  type OpenPlan,
  type QuickFix,
  type Session,
  type Source,
  type World,
} from "./model.ts";
import { Cli, DocDetail, DocStateWord, FacetMenu, Plate, RefusalNote } from "./parts.tsx";
import { useDesk } from "./store.tsx";

type Row =
  | { kind: "head"; label: string }
  | { kind: "doc"; doc: OpenDoc; session: Session }
  | { kind: "source"; source: Source };

const ORIGIN = {
  local: "disk",
  cloud: "cloud",
  template: "template",
  library: "library",
} as const;

function platformOf(world: World, source: Source): ReactNode {
  const plan = planOpen(world, { source: source.key, into: { kind: "auto" } });
  if (plan.already)
    return <span className="font-strong">open in {sessionLabel(plan.already.session)}</span>;
  const blocked = plan.refusals.find((r) => /year|newer|unread/.test(r.code));
  if (blocked)
    return (
      <span data-tone="caution">
        {blocked.code === "doc.saved-year-unread" ? "choose a Revit" : "no Revit new enough"}
      </span>
    );
  const asks = plan.facets.filter((f) => f.state === "ask");
  return (
    <>
      {plan.target.kind === "reuse"
        ? `→ ${sessionLabel(plan.target.session)}`
        : plan.target.kind === "start"
          ? `→ starts ${plan.target.year}`
          : ""}
      {asks.length > 0 && (
        <span data-tone="caution"> · {asks.map((f) => f.label.toLowerCase()).join(", ")}?</span>
      )}
    </>
  );
}

function nodesOf(world: World): Node<Row>[] {
  const src =
    (prefix: string) =>
    (source: Source): Node<Row> => ({
      key: `${prefix}:${source.key}`,
      item: { kind: "source", source },
    });
  const head = (key: string, label: string, children: Node<Row>[]): Node<Row> => ({
    key,
    item: { kind: "head", label },
    children,
  });
  const cloud = (n: CloudNode | Source): Node<Row> =>
    "depth" in n ? head(n.key, n.label, n.children.map(cloud)) : src("cloud")(n);

  const openDocs = world.docs
    .map((doc) => {
      const session = world.sessions.find((s) => s.key === doc.session);
      return session ? { doc, session } : null;
    })
    .filter((entry): entry is { doc: OpenDoc; session: Session } => entry !== null);

  const recent = world.sources.filter(
    (s) =>
      s.lastOpened &&
      s.origin !== "library" &&
      !world.docs.some((d) => d.source === s.key && !d.acquisition),
  );
  const cloudNodes = cloudTree(world.sources).map(cloud);
  const templates = world.sources.filter((s) => s.origin === "template");
  const library = world.sources.filter((s) => s.origin === "library" || s.ext === "rfa");

  const groups: Node<Row>[] = [];
  if (openDocs.length > 0) {
    groups.push(
      head(
        "open",
        `Open now (${openDocs.length})`,
        openDocs.map(({ doc, session }) => ({
          key: `doc:${doc.openId}`,
          item: { kind: "doc", doc, session },
        })),
      ),
    );
  }
  if (recent.length > 0) {
    groups.push(head(`recent`, `Recent (${recent.length})`, recent.map(src("recent"))));
  }
  if (cloudNodes.length > 0) {
    groups.push(head("cloud", "Autodesk Cloud", cloudNodes));
  }
  if (templates.length > 0) {
    groups.push(head("templates", "New from template", templates.map(src("tpl"))));
  }
  if (library.length > 0) {
    groups.push(head("library", `.rfa Library (${library.length})`, library.map(src("lib"))));
  }
  return groups;
}

function LaunchSentence({
  plan,
  choose,
}: {
  plan: OpenPlan;
  choose: (f: Facet, value: string) => void;
}) {
  const f = (key: Facet["key"]) => plan.facets.find((x) => x.key === key)!;
  const live = (key: Facet["key"]) => f(key).state !== "na" && f(key).state !== "default";
  const word = (key: Facet["key"]) => <FacetMenu f={f(key)} onChoose={(v) => choose(f(key), v)} />;
  const tail = (["detach", "upgrade", "unsynced", "links", "wait"] as const).filter(live);

  return (
    <div className="r2o-sentence text-title">
      {plan.source.origin === "template" ? "Start a new document from " : "Open "}
      <span className="font-strong">{plan.source.title}</span> in {word("into")}
      {live("posture") && <>, {word("posture")}</>}
      {live("addins") && <>, with {word("addins")}</>}
      {live("window") && <>, {word("window")}</>}
      {tail.map((key) => (
        <span key={key}>, {word(key)}</span>
      ))}
      .
    </div>
  );
}

function LaunchTicket({
  source,
  ask,
  onAsk,
  onDropAsk,
  onOpenCockpit,
}: {
  source: Source;
  ask: OpenAsk;
  onAsk: (next: OpenAsk) => void;
  onDropAsk: (sourceKey: string) => void;
  onOpenCockpit: (sessionKey: string) => void;
}) {
  const desk = useDesk();
  const [showAll, setShowAll] = useState(false);
  const plan = planOpen(desk.world, ask);
  const choose = (f: Facet, value: string) => onAsk(answer(plan.ask, f.key, value));
  const quiet = plan.facets.filter((f) => f.state === "default" && f.key !== "into");
  const na = plan.facets.filter((f) => f.state === "na");

  const run = () => {
    desk.open(plan);
    onDropAsk(source.key);
  };

  useKeys([{ chord: "Mod+Enter", label: "Open document", run: () => runnable(plan) && run() }]);

  const handleQuickFix = (fix: QuickFix) => {
    if (fix.kind === "cockpit" && fix.sessionKey) {
      onOpenCockpit(fix.sessionKey);
    } else if (fix.kind === "facet" && fix.key && fix.value !== undefined) {
      onAsk(answer(plan.ask, fix.key, fix.value));
    }
  };

  if (plan.already) {
    return <DocDetail doc={plan.already.doc} onOpenCockpit={onOpenCockpit} />;
  }

  return (
    <div className="r2o-stack">
      <p className="m-0 truncate font-mono text-small text-ink-2" data-hint={source.selector}>
        {source.selector}
      </p>

      <LaunchSentence plan={plan} choose={choose} />

      <p className="m-0 text-ink-2">
        <span className="caps text-small">because</span> {plan.targetWhy}
        {plan.target.kind === "reuse" &&
          plan.target.session.custody === "observed" &&
          " · this adopts it"}
      </p>

      {quiet.length > 0 && (
        <div className="r2o-defaults">
          <span className="caps text-small text-ink-2">defaults</span>
          {quiet.map((f) => (
            <FacetMenu key={f.key} f={f} onChoose={(v) => choose(f, v)} />
          ))}
        </div>
      )}

      {plan.refusals.map((r) => (
        <RefusalNote key={r.code} r={r} onQuickFix={handleQuickFix} />
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          kind="commit"
          label={plan.target.kind === "start" ? `Start Revit ${plan.target.year} and open` : "Open"}
          refusal={plan.refusals[0]?.says ?? null}
          onPress={run}
        />
        <span className="font-mono text-small text-ink-2">Ctrl+Enter</span>
        <span className="ml-auto">
          <Button
            kind="quiet"
            label={showAll ? "hide flags" : `all ${plan.facets.length} flags`}
            pressed={showAll}
            onPress={() => setShowAll((v) => !v)}
          />
        </span>
      </div>

      <Cli text={plan.cli} />

      {showAll && (
        <table className="r2o-flags">
          <tbody>
            {plan.facets.map((f) => (
              <tr key={f.key} data-r2o-state={f.state}>
                <th>{f.label}</th>
                <td>
                  {f.state === "na" ? (
                    <span className="text-ink-2">does not apply</span>
                  ) : (
                    <FacetMenu f={f} onChoose={(v) => choose(f, v)} />
                  )}
                </td>
                <td className="text-ink-2">{f.why}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {!showAll && na.length > 0 && (
        <p className="m-0 text-small text-ink-2">
          {na.length} flags do not apply here ({na.map((f) => f.label.toLowerCase()).join(", ")}).
        </p>
      )}
    </div>
  );
}

export function TimetableView({
  selectedSourceKey,
  onSelectSourceKey,
  askOfSource,
  onAsk,
  onDropAsk,
  onOpenCockpit,
}: {
  selectedSourceKey: string;
  onSelectSourceKey: (key: string) => void;
  askOfSource: (sourceKey: string) => OpenAsk;
  onAsk: (next: OpenAsk) => void;
  onDropAsk: (sourceKey: string) => void;
  onOpenCockpit: (sessionKey: string) => void;
}) {
  const desk = useDesk();
  const { world } = desk;

  const defaultPick = useMemo(() => {
    if (world.mode === "live" && world.docs[0]) return `doc:${world.docs[0].openId}`;
    if (world.sources.some((s) => s.key === selectedSourceKey)) {
      const openDoc = world.docs.find((d) => d.source === selectedSourceKey && !d.acquisition);
      if (openDoc) return `doc:${openDoc.openId}`;
      const src = world.sources.find((s) => s.key === selectedSourceKey)!;
      if (src.origin === "library") return `lib:${src.key}`;
      if (src.origin === "template") return `tpl:${src.key}`;
      if (src.lastOpened) return `recent:${src.key}`;
      return `cloud:${src.key}`;
    }
    if (world.docs[0]) return `doc:${world.docs[0].openId}`;
    if (world.sources[0]) return `recent:${world.sources[0].key}`;
    return "";
  }, [world, selectedSourceKey]);

  const [pick, setPick] = useState<string>(defaultPick);

  useEffect(() => {
    // Re-anchor selection cleanly when toggling between Live Machine and Fixture worlds
    setPick(defaultPick);
  }, [world.mode, defaultPick]);

  const nodes = useMemo(() => nodesOf(world), [world]);

  const handlePick = (nextKey: string) => {
    setPick(nextKey);
    const sep = nextKey.indexOf(":");
    if (sep > 0) {
      const kind = nextKey.slice(0, sep);
      const id = nextKey.slice(sep + 1);
      if (kind === "doc") {
        const d = world.docs.find((x) => x.openId === id);
        if (d) onSelectSourceKey(d.source);
      } else if (["recent", "cloud", "tpl", "lib"].includes(kind)) {
        onSelectSourceKey(id);
      }
    }
  };

  const of = useCollection<Row>({
    nodes,
    text: (r) =>
      r.kind === "head"
        ? r.label
        : r.kind === "doc"
          ? `${r.doc.title} ${sessionLabel(r.session)} ${r.session.year}`
          : `${r.source.title} ${r.source.where} ${r.source.ext} ${r.source.savedYear ?? ""}`,
    selection: "one",
    selected: pick ? new Set([pick]) : new Set(),
    onPick: handlePick,
    closed: ["cloud"],
  });

  const renderRow = (r: Row) =>
    r.kind === "head"
      ? { title: r.label }
      : r.kind === "doc"
        ? {
            lead: <Plate year={r.session.year} />,
            title: r.doc.title,
            meta: (
              <span className="r2o-cols">
                <span className="truncate">
                  {r.doc.active ? "in front" : "behind"} · {r.doc.window}
                </span>
                <span className="truncate font-strong">{sessionLabel(r.session)}</span>
                <span className="truncate">
                  {r.session.dialogs.length > 0 ? (
                    <span data-tone="alarm" className="font-strong">
                      waiting on a dialog
                    </span>
                  ) : (
                    <DocStateWord doc={r.doc} />
                  )}
                </span>
              </span>
            ),
          }
        : {
            lead: r.source.savedYear ? (
              <Plate year={r.source.savedYear} ghost />
            ) : (
              <span className="r2o-plate r2o-dashed font-mono">R??</span>
            ),
            title: (
              <>
                {r.source.title}
                <span className="text-ink-2">.{r.source.ext}</span>
              </>
            ),
            meta: (
              <span className="r2o-cols">
                <span className="truncate">
                  {ORIGIN[r.source.origin]}
                  {r.source.workshared ? " · workshared" : ""}
                </span>
                <span className="truncate">{platformOf(world, r.source)}</span>
                <span className="truncate">
                  {r.source.lastOpened ?? r.source.familyCategory ?? "not opened yet"}
                </span>
              </span>
            ),
          };

  const sep = pick.indexOf(":");
  const kind = sep > 0 ? pick.slice(0, sep) : "";
  const id = sep > 0 ? pick.slice(sep + 1) : "";
  const doc = kind === "doc" ? world.docs.find((d) => d.openId === id) : undefined;
  const source = ["recent", "cloud", "tpl", "lib"].includes(kind)
    ? world.sources.find((s) => s.key === id)
    : undefined;

  if (world.mode === "live" && nodes.length === 0) {
    return (
      <div className="grid flex-1 place-content-center justify-items-center gap-3 p-6">
        <Empty
          story="scope"
          exit="Start Revit on this machine, or switch to Fixture mode to explore all scenarios."
        >
          No live Revit sessions or MRU recents detected ({desk.census.readingState}).
        </Empty>
        <Button kind="commit" label="Switch to Fixture" onPress={() => desk.setMode("fixture")} />
      </div>
    );
  }

  return (
    <Split
      id="proto-r2-open-timetable"
      axis="row"
      sized={{ side: "end", px: 470, max: 620 }}
      startSide={{ floor: 420 }}
      endSide={{ floor: 360 }}
      ground="recess"
      start={
        <Pane
          id="r2-open-board"
          title="Documents & Places"
          body="flush"
          help="Open documents, Revit recents, Autodesk Cloud, templates, and .rfa library. Press / to filter."
        >
          <List
            of={of}
            label="Documents and places"
            row={renderRow}
            search={{ label: "Filter documents", placeholder: "name, project, folder, year…" }}
            empty={
              <Empty story="scope" exit="Clear search or switch to Fixture mode.">
                No matching documents.
              </Empty>
            }
          />
        </Pane>
      }
      end={
        <Pane
          id="r2-open-ticket"
          title={doc ? "Open Place" : source ? "Launch Ticket" : "Select a document"}
          help="Plain-English Launch Sentence over the 5-state facet engine with live pe-revit CLI preview."
        >
          {doc ? (
            <DocDetail doc={doc} onOpenCockpit={onOpenCockpit} />
          ) : source ? (
            <LaunchTicket
              key={source.key}
              source={source}
              ask={askOfSource(source.key)}
              onAsk={onAsk}
              onDropAsk={onDropAsk}
              onOpenCockpit={onOpenCockpit}
            />
          ) : (
            <Empty story="scope" exit="Pick a document row on the left.">
              Nothing picked.
            </Empty>
          )}
        </Pane>
      }
    />
  );
}
