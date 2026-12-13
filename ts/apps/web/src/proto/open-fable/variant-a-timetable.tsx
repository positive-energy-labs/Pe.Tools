/**
 * A · Timetable (document-first). One departures board: every document that is open, recent, in
 * the cloud or a template is a row that already says which Revit it would open in. The ticket on
 * the right is the open as one sentence; each SDK flag is a word in it. A flag with no safe answer
 * is a damaged word, a flag you changed is bold, a default is quiet, and flags that cannot apply
 * are listed with their reason. Sessions are the platforms strip across the top.
 */
import { useMemo, useState, type ReactNode } from "react";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, useKeys } from "@pe/ui/write";
import { cloudTree, type CloudNode } from "./fixtures/cloud.ts";
import {
  answer,
  planOpen,
  runnable,
  sessionLabel,
  type Facet,
  type OpenDoc,
  type OpenPlan,
  type Session,
  type Source,
  type World,
} from "./model.ts";
import {
  Cli,
  DialogBlock,
  DocDetail,
  DocStateWord,
  FacetMenu,
  FixtureMark,
  Health,
  LastReceipt,
  Plate,
  RefusalNote,
  SessionDetail,
  StartRevit,
} from "./parts.tsx";
import { useAsks, useDesk } from "./store.tsx";

type Row =
  | { kind: "head"; label: string }
  | { kind: "doc"; doc: OpenDoc; session: Session }
  | { kind: "source"; source: Source };

const ORIGIN = { local: "disk", cloud: "cloud", template: "template" } as const;

/** Where a closed document would open, from the same plan read the ticket uses. */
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
  const recent = world.sources.filter(
    (s) => s.lastOpened && !world.docs.some((d) => d.source === s.key && !d.acquisition),
  );
  return [
    head(
      "open",
      "Open now",
      world.docs.map((doc) => ({
        key: `doc:${doc.openId}`,
        item: { kind: "doc", doc, session: world.sessions.find((s) => s.key === doc.session)! },
      })),
    ),
    head("recent", "Recent", recent.map(src("recent"))),
    head("cloud", "Autodesk cloud", cloudTree(world.sources).map(cloud)),
    head(
      "templates",
      "New from template",
      world.sources.filter((s) => s.origin === "template").map(src("tpl")),
    ),
  ];
}

/** The open, as a sentence. Words in order: where, how, then every hazard that needs an answer. */
function Sentence({ plan, choose }: { plan: OpenPlan; choose: (f: Facet, value: string) => void }) {
  const f = (key: Facet["key"]) => plan.facets.find((x) => x.key === key)!;
  const live = (key: Facet["key"]) => f(key).state !== "na" && f(key).state !== "default";
  const word = (key: Facet["key"]) => <FacetMenu f={f(key)} onChoose={(v) => choose(f(key), v)} />;
  const tail = (["detach", "upgrade", "unsynced", "links", "wait"] as const).filter(live);
  return (
    <div className="of-sentence text-title">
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

function Ticket({ source }: { source: Source }) {
  const desk = useDesk();
  const asks = useAsks();
  const [all, setAll] = useState(false);
  const plan = planOpen(desk.world, asks.of(source.key));
  const choose = (f: Facet, value: string) => asks.put(answer(plan.ask, f.key, value));
  const quiet = plan.facets.filter((f) => f.state === "default" && f.key !== "into");
  const na = plan.facets.filter((f) => f.state === "na");
  const run = () => (desk.open(plan), asks.drop(source.key));
  useKeys([{ chord: "Mod+Enter", label: "Open", run: () => runnable(plan) && run() }]);
  if (plan.already) return <DocDetail doc={plan.already.doc} />;
  return (
    <div className="of-stack">
      <p className="truncate font-mono text-ink-2" data-hint={source.selector}>
        {source.selector}
      </p>
      <Sentence plan={plan} choose={choose} />
      <p className="text-ink-2">
        <span className="caps">because</span> {plan.targetWhy}
        {plan.target.kind === "reuse" &&
          plan.target.session.custody === "observed" &&
          " · this adopts it"}
      </p>
      {quiet.length > 0 && (
        <div className="of-defaults">
          <span className="caps text-ink-2">defaults</span>
          {quiet.map((f) => (
            <FacetMenu key={f.key} f={f} onChoose={(v) => choose(f, v)} />
          ))}
        </div>
      )}
      {plan.refusals.map((r) => (
        <RefusalNote key={r.code} r={r} />
      ))}
      <div className="flex items-center gap-2">
        <Button
          kind="commit"
          label={plan.target.kind === "start" ? `Start Revit ${plan.target.year} and open` : "Open"}
          refusal={plan.refusals[0]?.says ?? null}
          onPress={run}
        />
        <span className="text-ink-2">Ctrl+Enter</span>
        <span className="ml-auto">
          <Button
            kind="quiet"
            label={all ? "hide flags" : `all ${plan.facets.length} flags`}
            pressed={all}
            onPress={() => setAll(!all)}
          />
        </span>
      </div>
      <Cli text={plan.cli} />
      {all && (
        <table className="of-flags">
          <tbody>
            {plan.facets.map((f) => (
              <tr key={f.key} data-of-state={f.state}>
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
      {!all && na.length > 0 && (
        <p className="text-ink-2">
          {na.length} flags do not apply here ({na.map((f) => f.label.toLowerCase()).join(", ")}).
        </p>
      )}
    </div>
  );
}

export function Timetable() {
  const desk = useDesk();
  const { world } = desk;
  const [pick, setPick] = useState<string>("recent:harbor-mep");
  const nodes = useMemo(() => nodesOf(world), [world]);
  const of = useCollection<Row>({
    nodes,
    text: (r) =>
      r.kind === "head"
        ? r.label
        : r.kind === "doc"
          ? `${r.doc.title} ${sessionLabel(r.session)}`
          : `${r.source.title} ${r.source.where} ${r.source.ext} ${r.source.savedYear ?? ""}`,
    selection: "one",
    selected: new Set([pick]),
    onPick: setPick,
    closed: ["cloud"],
  });
  const row = (r: Row) =>
    r.kind === "head"
      ? { title: r.label }
      : r.kind === "doc"
        ? {
            lead: <Plate year={r.session.year} />,
            title: r.doc.title,
            meta: (
              <span className="of-cols">
                <span className="truncate">
                  {r.doc.active ? "in front" : "behind"} · {r.doc.window}
                </span>
                <span className="truncate font-strong">{sessionLabel(r.session)}</span>
                <span className="truncate">
                  {r.session.dialogs.length ? (
                    <span data-tone="alarm" className="font-strong">
                      Revit waiting on a dialog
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
              <span className="of-plate of-dashed font-mono">R??</span>
            ),
            title: (
              <>
                {r.source.title}
                <span className="text-ink-2">.{r.source.ext}</span>
              </>
            ),
            meta: (
              <span className="of-cols">
                <span className="truncate">
                  {ORIGIN[r.source.origin]}
                  {r.source.workshared ? " · workshared" : ""}
                </span>
                <span className="truncate">{platformOf(world, r.source)}</span>
                <span className="truncate">{r.source.lastOpened ?? "never opened here"}</span>
              </span>
            ),
          };

  const [kind, id] = [pick.slice(0, pick.indexOf(":")), pick.slice(pick.indexOf(":") + 1)];
  const doc = kind === "doc" ? world.docs.find((d) => d.openId === id) : undefined;
  const session = kind === "session" ? world.sessions.find((s) => s.key === id) : undefined;
  const source = ["recent", "cloud", "tpl"].includes(kind)
    ? world.sources.find((s) => s.key === id)
    : undefined;

  return (
    <>
      <header className="of-head">
        <span className="text-title font-strong">Open</span>
        <FixtureMark />
        <span className="caps text-ink-2">running</span>
        <div className="of-platforms">
          {world.sessions.map((s) => (
            <button
              key={s.key}
              type="button"
              className="of-platform"
              aria-pressed={pick === `session:${s.key}`}
              data-damage={s.dialogs.length ? "" : undefined}
              onClick={() => setPick(`session:${s.key}`)}
            >
              <Plate year={s.year} />
              <span className="truncate">{sessionLabel(s)}</span>
              <span className="truncate text-ink-2">
                <Health s={{ ...s, op: null }} />
              </span>
            </button>
          ))}
        </div>
        <span className="ml-auto">
          <StartRevit />
        </span>
      </header>
      <Split
        id="proto-open-fable-a"
        axis="row"
        sized={{ side: "end", px: 460 }}
        endSide={{ floor: 360 }}
        ground="recess"
        start={
          <Pane
            title="Documents"
            body="flush"
            help="Every document you can open or already have open. Press / to search."
          >
            <List
              of={of}
              label="Documents"
              row={row}
              search={{ label: "Search documents", placeholder: "name, project, folder, year…" }}
              empty={
                <Empty story="scope" exit="Browse the Autodesk cloud or start from a template.">
                  No documents.
                </Empty>
              }
            />
          </Pane>
        }
        end={
          <Pane
            title={doc ? "Open document" : session ? "Revit" : source ? "Ticket" : "Nothing picked"}
          >
            {doc ? (
              <DocDetail doc={doc} />
            ) : session ? (
              <SessionDetail s={session} onDoc={(openId) => setPick(`doc:${openId}`)} />
            ) : source ? (
              <Ticket key={source.key} source={source} />
            ) : (
              <Empty story="scope" exit="Pick a row on the left.">
                Nothing picked.
              </Empty>
            )}
            {doc && world.sessions.find((s) => s.key === doc.session)?.dialogs.length ? (
              <div className="mt-3">
                <DialogBlock s={world.sessions.find((s) => s.key === doc.session)!} />
              </div>
            ) : null}
          </Pane>
        }
      />
      <LastReceipt />
    </>
  );
}
