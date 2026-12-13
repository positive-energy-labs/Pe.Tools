/**
 * D · Manifest (command-first). Type what you want; the bar resolves it to a document and a plan
 * and tells you which words it still needs. Enter stages it as a line on the manifest: a grid
 * whose columns are the SDK flags, so many opens are reviewed, pasted and run together and Pea's
 * lines sit beside yours. Each line is also the exact request, editable as JSON. The live desk is
 * a drawer, and the receipt tape is always in view.
 */
import { useMemo, useState } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import {
  Grid,
  gridRefusalOf,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Pane, Split } from "@pe/ui/pane";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
} from "@pe/ui/tactile";
import { Button, Empty, Input } from "@pe/ui/write";
import { MANIFEST, REQUEST_SCHEMA, type Line } from "./fixtures/manifest.ts";
import {
  answer,
  planOpen,
  runnable,
  type Facet,
  type FlagKey,
  type OpenAsk,
  type OpenPlan,
  type Source,
  type World,
  type Year,
} from "./model.ts";
import { Cli, FixtureMark, RefusalNote, SessionDetail, DocDetail, Tape } from "./parts.tsx";
import { useDesk } from "./store.tsx";

const framed = { "data-control": "framed" } as const;

/* ── The bar's grammar: a document's words, then flag words in any order. ─────────────────────── */

const WORDS: Record<string, (a: OpenAsk) => OpenAsk> = {
  detach: (a) => ({ ...a, detach: true }),
  detached: (a) => ({ ...a, detach: true }),
  attached: (a) => ({ ...a, detach: false }),
  headless: (a) => ({ ...a, window: "headless" }),
  windowed: (a) => ({ ...a, window: "windowed" }),
  upgrade: (a) => ({ ...a, upgrade: true }),
  keep: (a) => ({ ...a, unsynced: "keep" }),
  discard: (a) => ({ ...a, unsynced: "discard" }),
  allow: (a) => ({ ...a, links: "allow" }),
  refuse: (a) => ({ ...a, links: "refuse" }),
  background: (a) => ({ ...a, posture: "background" }),
  foreground: (a) => ({ ...a, posture: "foreground" }),
  private: (a) => ({ ...a, addins: "private" }),
  "all-addins": (a) => ({ ...a, addins: "all" }),
  nowait: (a) => ({ ...a, wait: false }),
};
const NOISE = new Set(["open", "in", "into", "with", "from", "the", "a", "and", "revit"]);

interface Parsed {
  readonly source: Source | null;
  readonly candidates: readonly Source[];
  readonly ask: OpenAsk | null;
  readonly unknown: readonly string[];
}

function parse(text: string, world: World): Parsed {
  const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
  let apply: ((a: OpenAsk) => OpenAsk)[] = [];
  const name: string[] = [];
  let fresh = false;
  for (const t of tokens) {
    const year = /^(20)?(24|25|26)$/.exec(t)?.[2];
    const session = world.sessions.find(
      (s) => s.name === t || `pid${s.pid}` === t || String(s.pid) === t,
    );
    if (t === "new" || t === "start") fresh = true;
    else if (WORDS[t]) apply.push(WORDS[t]!);
    else if (session)
      apply.push((a) => ({ ...a, into: { kind: "session", session: session.key } }));
    else if (year) {
      const y = Number(`20${year}`) as Year;
      const isNew = fresh;
      apply.push((a) => {
        const running = world.sessions.find(
          (s) => s.year === y && s.owner === "you" && s.custody !== "foreign" && !s.dialogs.length,
        );
        return {
          ...a,
          into:
            running && !isNew
              ? { kind: "session", session: running.key }
              : { kind: "start", year: y },
        };
      });
    } else if (!NOISE.has(t)) name.push(t);
  }
  const scored = world.sources
    .map((s) => ({ s, hay: `${s.title} ${s.ext} ${s.where}`.toLowerCase() }))
    .map(({ s, hay }) => ({ s, hits: name.filter((n) => hay.includes(n)).length }))
    .filter((x) => name.length > 0 && x.hits === name.length)
    .map((x) => x.s);
  const source =
    scored.length === 1
      ? scored[0]!
      : (scored.find((s) => s.title.toLowerCase() === name.join(" ")) ?? null);
  const ask = source
    ? apply.reduce((a, f) => f(a), { source: source.key, into: { kind: "auto" } } as OpenAsk)
    : null;
  const unknown = scored.length === 0 ? name : [];
  apply = [];
  return { source, candidates: source ? [] : scored.slice(0, 6), ask, unknown };
}

/** The words a plan still needs, as the bar would accept them. */
const needs = (plan: OpenPlan) =>
  plan.facets
    .filter((f) => f.state === "ask")
    .flatMap((f) =>
      f.key === "upgrade"
        ? ["upgrade"]
        : f.key === "unsynced"
          ? ["keep", "discard"]
          : f.key === "links"
            ? ["allow"]
            : f.key === "into"
              ? ["2024", "2025", "2026"]
              : [],
    );

const sentence = (plan: OpenPlan) =>
  plan.facets
    .filter((f) => f.state !== "na" && (f.state !== "default" || f.key === "into"))
    .map((f) => f.word)
    .join(", ");

/* ── The grid. ──────────────────────────────────────────────────────────────────────────────── */

const FLAG_COLUMNS: readonly { key: FlagKey; label: string; width: number }[] = [
  { key: "into", label: "Revit", width: 200 },
  { key: "posture", label: "Posture", width: 110 },
  { key: "addins", label: "Add-ins", width: 110 },
  { key: "window", label: "Window", width: 100 },
  { key: "detach", label: "Central", width: 100 },
  { key: "upgrade", label: "Upgrade", width: 150 },
  { key: "unsynced", label: "Unsynced", width: 100 },
  { key: "links", label: "Missing links", width: 110 },
  { key: "wait", label: "Wait", width: 110 },
];
type Row = Line & { plan: OpenPlan };
const COLUMNS: readonly GridColumn<Row>[] = [
  { key: "doc", label: "Document", width: 270, pinned: true },
  ...FLAG_COLUMNS.map((c) => ({ ...c, editable: true })),
  { key: "status", label: "Status", width: 300 },
];

const statusOf = (row: Row) =>
  row.done ??
  (row.plan.already
    ? "already open"
    : row.plan.refusals.length
      ? `needs ${
          row.plan.facets
            .filter((f) => f.state === "ask")
            .map((f) => f.label.toLowerCase())
            .join(", ") || row.plan.refusals[0]!.code
        }`
      : "ready");

function Picker({ f, choose }: { f: Facet; choose: (text: string) => void }) {
  return (
    <div className="of-pick" role="listbox" aria-label={f.label}>
      {f.choices.map((c) => (
        <button
          key={c.value}
          type="button"
          role="option"
          aria-selected={c.value === f.value}
          aria-disabled={c.refusal ? true : undefined}
          onClick={() => c.refusal || choose(c.label)}
        >
          <span className="font-strong">{c.label}</span>
          <span
            className={c.refusal ? "" : "text-ink-2"}
            data-tone={c.refusal ? "caution" : undefined}
          >
            {c.refusal ?? c.does}
          </span>
        </button>
      ))}
    </div>
  );
}

/** One line as the exact request: edit the JSON, lint against the schema, then apply it back. */
function Request({ row, apply }: { row: Row; apply: (ask: OpenAsk) => void }) {
  const { world } = useDesk();
  const canon = JSON.stringify(row.plan.request, null, 2);
  const [draft, setDraft] = useState({ of: canon, text: canon });
  const text = draft.of === canon ? draft.text : canon;
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const commit = () => {
    const r = JSON.parse(text) as Record<string, any>;
    const session =
      r.into?.session &&
      world.sessions.find((s) => s.name === r.into.session.id || s.pid === r.into.session.pid);
    apply({
      source: row.ask.source,
      into: r.into?.start
        ? { kind: "start", year: r.into.start.year }
        : session
          ? { kind: "session", session: session.key }
          : { kind: "auto" },
      posture: r.into?.start?.posture,
      addins: r.into?.start?.addins,
      window: r.window,
      detach: r.detach,
      upgrade: r.upgrade,
      unsynced: r.unsynced ?? undefined,
      links: r.links,
      wait: r.wait === false ? false : undefined,
      deadline: r.wait && r.wait.deadlineSeconds !== 120 ? r.wait.deadlineSeconds : undefined,
    });
  };
  let valid = true;
  try {
    JSON.parse(text);
  } catch {
    valid = false;
  }
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <span className="caps text-ink-2">request · open.run</span>
        <span className="ml-auto flex items-center gap-2">
          {problems.length > 0 && (
            <span data-tone="caution">
              {problems.length} schema {problems.length === 1 ? "problem" : "problems"}
            </span>
          )}
          <Button
            label="Apply to line"
            refusal={!valid ? "Not valid JSON." : text === canon ? "Nothing changed." : null}
            onPress={commit}
          />
        </span>
      </div>
      <div className="of-editor">
        <JsonEditor
          aria-label="Open request"
          value={text}
          onChange={(t) => setDraft({ of: canon, text: t })}
          schema={REQUEST_SCHEMA}
          onProblems={setProblems}
        />
      </div>
    </div>
  );
}

function LiveDesk() {
  const { world } = useDesk();
  const [doc, setDoc] = useState<string | null>(null);
  const stuck = world.sessions.filter((s) => s.dialogs.length).length;
  const picked = world.docs.find((d) => d.openId === doc);
  return (
    <Drawer side="right" modal>
      <DrawerTrigger {...framed}>
        Live desk · {world.sessions.length} Revits
        {stuck > 0 && (
          <span data-tone="alarm" className="font-strong">
            {" "}
            · {stuck} waiting on you
          </span>
        )}
      </DrawerTrigger>
      <DrawerContent className="of-desk-drawer">
        <DrawerTitle>Live desk</DrawerTitle>
        <DrawerDescription>Every Revit on this machine and what it holds.</DrawerDescription>
        <div className="grid gap-4 py-2">
          {picked && (
            <div className="of-desk-doc">
              <DocDetail doc={picked} />
              <Button kind="quiet" label="back to the Revits" onPress={() => setDoc(null)} />
            </div>
          )}
          {!picked && world.sessions.map((s) => <SessionDetail key={s.key} s={s} onDoc={setDoc} />)}
        </div>
        <DrawerClose {...framed}>Close</DrawerClose>
      </DrawerContent>
    </Drawer>
  );
}

export function Manifest() {
  const desk = useDesk();
  const { world } = desk;
  const [lines, setLines] = useState<readonly Line[]>(MANIFEST);
  const [text, setText] = useState("");
  const [active, setActive] = useState<string | null>("m1");
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);

  const rows = useMemo<Row[]>(
    () => lines.map((l) => ({ ...l, plan: planOpen(world, l.ask, l.by) })),
    [lines, world],
  );
  const row = rows.find((r) => r.id === active) ?? null;
  const patch = (id: string, ask: OpenAsk) =>
    setLines((all) => all.map((l) => (l.id === id ? { ...l, ask } : l)));

  const parsed = useMemo(() => parse(text, world), [text, world]);
  const preview = parsed.ask ? planOpen(world, parsed.ask) : null;
  const stage = (andRun: boolean) => {
    if (!parsed.ask || !preview) return;
    const id = `m${Date.now()}`;
    const out = andRun && runnable(preview) ? desk.open(preview) : null;
    setLines((all) => [
      ...all,
      { id, ask: parsed.ask!, by: "you", done: out?.kind === "ok" ? "opened" : undefined },
    ]);
    setActive(id);
    setText("");
  };

  const getCell = (r: Row, column: GridColumn<Row>): GridCellData => {
    const pea = r.by === "pea" ? ("pea" as const) : undefined;
    if (column.key === "doc")
      return {
        value: r.plan.source.title,
        hint: r.plan.source.selector,
        stagedBy: pea,
        editable: false,
      };
    if (column.key === "status")
      return { value: statusOf(r), editable: false, hint: r.plan.refusals[0]?.says };
    const f = r.plan.facets.find((x) => x.key === column.key)!;
    if (f.state === "na" || r.done)
      return {
        value:
          f.state === "na" ? "—" : (f.choices.find((c) => c.value === f.value)?.label ?? f.word),
        editable: false,
        hint: r.done ? "This line has run." : f.why,
      };
    return {
      value:
        f.state === "ask"
          ? "? needs answer"
          : (f.choices.find((c) => c.value === f.value)?.label ?? f.word),
      stagedBy: pea ?? (f.state === "set" ? "human" : undefined),
      hint: f.state === "ask" ? `Needs an answer. ${f.why}` : f.why,
      pick: (choose) => <Picker f={f} choose={choose} />,
    };
  };

  const onCommit = (edits: readonly GridCellEdit[]) => {
    const refused: Omit<GridRefusal, "id">[] = [];
    const next = new Map(lines.map((l) => [l.id, l.ask]));
    for (const e of edits) {
      const r = rows.find((x) => x.id === e.rowId)!;
      const f = planOpen(world, next.get(e.rowId)!, r.by).facets.find((x) => x.key === e.columnKey);
      const want = e.value.trim().toLowerCase();
      const choice =
        f?.choices.find((c) => c.label.toLowerCase() === want || c.value.toLowerCase() === want) ??
        f?.choices.find((c) => want && c.label.toLowerCase().startsWith(want));
      const why =
        !f || f.state === "na"
          ? (f?.why ?? "not a flag")
          : !choice
            ? `“${e.value}” is not one of: ${f.choices.map((c) => c.label).join(", ")}`
            : (choice.refusal ?? null);
      if (why || !choice || !f)
        refused.push({
          rowId: e.rowId,
          columnKey: e.columnKey,
          text: e.value,
          reason: why ?? "refused",
        });
      else next.set(e.rowId, answer(next.get(e.rowId)!, f.key, choice.value));
    }
    setLines((all) => all.map((l) => ({ ...l, ask: next.get(l.id) ?? l.ask })));
    setRefusal(gridRefusalOf(refused));
  };

  const ready = rows.filter((r) => !r.done && runnable(r.plan));
  const run = (targets: readonly Row[]) => {
    const done = new Map<string, string>();
    for (const r of targets) {
      const out = desk.open(planOpen(desk.world, r.ask, r.by), r.by);
      if (out.kind === "ok") done.set(r.id, "opened");
    }
    setLines((all) => all.map((l) => (done.has(l.id) ? { ...l, done: done.get(l.id) } : l)));
  };

  return (
    <>
      <header className="of-head">
        <span className="text-title font-strong">Manifest</span>
        <FixtureMark />
        <span className="text-ink-2">
          {rows.length} lines · {ready.length} ready ·{" "}
          {rows.filter((r) => !r.done && !runnable(r.plan)).length} need answers
        </span>
        <span className="ml-auto flex items-center gap-2">
          <LiveDesk />
          <Button
            label="Clear run lines"
            refusal={rows.some((r) => r.done) ? null : "No line has run."}
            onPress={() => setLines((all) => all.filter((l) => !l.done))}
          />
          <Button
            kind="commit"
            label={`Run ${ready.length} ready`}
            refusal={ready.length ? null : "No line is ready."}
            onPress={() => run(ready)}
          />
        </span>
      </header>
      <div className="of-bar" data-ground="page">
        <span className="font-mono text-ink-2">open</span>
        <Input
          aria-label="Open command"
          placeholder="harbor keep · northgate 2026 upgrade · riverside detached headless allow · mechanical template"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) =>
            e.key === "Enter" && (e.preventDefault(), stage(e.ctrlKey || e.metaKey))
          }
          className="font-mono"
        />
        <span className="text-ink-2">Enter stages · Ctrl+Enter runs</span>
        <div className="of-bar-read">
          {!text.trim() ? (
            <span className="text-ink-2">
              A few letters of a document name, then any flag words. The bar says which words it
              still needs.
            </span>
          ) : preview ? (
            <>
              <span>
                <span className="font-strong">{preview.source.title}</span> → {sentence(preview)}
              </span>
              {needs(preview).length > 0 && (
                <span className="flex items-center gap-1">
                  <span data-tone="alarm" className="font-strong">
                    still needs
                  </span>
                  {needs(preview).map((w) => (
                    <button
                      key={w}
                      type="button"
                      {...framed}
                      className="font-mono"
                      onClick={() => setText(`${text.trim()} ${w}`)}
                    >
                      {w}
                    </button>
                  ))}
                </span>
              )}
              {preview.refusals
                .filter((r) => !/unsynced|mismatch|links|unread/.test(r.code))
                .map((r) => (
                  <span key={r.code} data-tone="caution">
                    {r.says}
                  </span>
                ))}
            </>
          ) : parsed.candidates.length ? (
            <span className="flex flex-wrap items-center gap-1">
              <span className="text-ink-2">which one?</span>
              {parsed.candidates.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  {...framed}
                  onClick={() => setText(`${s.title.toLowerCase()} `)}
                >
                  {s.title}
                </button>
              ))}
            </span>
          ) : (
            <span data-tone="caution">No document matches “{parsed.unknown.join(" ")}”.</span>
          )}
        </div>
      </div>
      <div className="of-grid" data-ground="page">
        <Grid
          ariaLabel="Open manifest"
          columns={COLUMNS}
          rows={rows}
          getRowId={(r) => r.id}
          getCell={getCell}
          onCommit={onCommit}
          refusal={refusal}
          isRowLocked={(r) => !!r.done}
          onActiveRowChange={(id) => id && setActive(id)}
          height={Math.min(300, 34 + rows.length * 30 + 12)}
          empty={
            <Empty story="scope" exit="Type a document name in the bar above.">
              The manifest is empty.
            </Empty>
          }
        />
      </div>
      <Split
        id="proto-open-fable-d"
        axis="row"
        sized={{ side: "end", px: 560 }}
        endSide={{ floor: 360 }}
        ground="recess"
        start={
          <Pane title={row ? `Line · ${row.plan.source.title}` : "Line"}>
            {row ? (
              <div className="of-stack">
                <p>
                  {row.by === "pea" && <span data-tone="pea">Pea staged this · </span>}
                  {sentence(row.plan)}
                </p>
                {row.plan.refusals.map((r) => (
                  <RefusalNote key={r.code} r={r} />
                ))}
                <div className="flex items-center gap-2">
                  <Button
                    kind="commit"
                    label="Run this line"
                    refusal={row.done ? "This line has run." : (row.plan.refusals[0]?.says ?? null)}
                    onPress={() => run([row])}
                  />
                  <Button
                    kind="quiet"
                    label="Remove line"
                    onPress={() => setLines((all) => all.filter((l) => l.id !== row.id))}
                  />
                </div>
                <Cli text={row.plan.cli} />
                <Request key={row.id} row={row} apply={(next) => patch(row.id, next)} />
              </div>
            ) : (
              <Empty story="scope" exit="Pick a line in the manifest.">
                No line picked.
              </Empty>
            )}
          </Pane>
        }
        end={
          <Pane title="Tape">
            <Tape />
          </Pane>
        }
      />
    </>
  );
}
