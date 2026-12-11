/**
 * The swatch: the executable design authority (AGENTS.md "Product surfaces"). One grid per `@pe/ui`
 * family, each specimen the family's own export in every face, tone and state, live. Alt+/ lists the
 * families as manual regions. The Revit facsimile has its own page. Tactile controls and the grid
 * live in their own files (`tactile.tsx`, `grid.tsx`); this file draws their family regions.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import * as editor from "@pe/ui/editor";
import { Code, JsonEditor, stringify, type Problem } from "@pe/ui/editor";
import * as grid from "@pe/ui/grid";
import * as ground from "@pe/ui/ground";
import { colorOf, setTheme, useScheme, useTheme, type Theme, type Token } from "@pe/ui/ground";
import * as list from "@pe/ui/list";
import { List, Menu, Palette, Scroll, Table, useCollection, type Node } from "@pe/ui/list";
import * as overlay from "@pe/ui/overlay";
import { Dialog, Floater, Popover, Subject, useHint } from "@pe/ui/overlay";
import * as pane from "@pe/ui/pane";
import { ArtifactFrame, Loading, Pane, Provenance, Section, Split } from "@pe/ui/pane";
import * as tactile from "@pe/ui/tactile";
import * as teach from "@pe/ui/teach";
import { Key, Select, SelectionBox, SubjectText, mark, type Rung } from "@pe/ui/teach";
import * as write from "@pe/ui/write";
import {
  Button,
  Cell,
  Chip,
  Empty,
  Input,
  OutcomeLine,
  Switch,
  Switcher,
  Textarea,
  ValueDiff,
} from "@pe/ui/write";
import { Link } from "#/route/address-link";
import { GridSpecimen } from "./grid";
import { TactileSpecimens } from "./tactile";

/** How each ground token draws; no list holds a name ground lacks (`satisfies`). */
const DRAWN = {
  fill: [
    "page",
    "artifact",
    "recess",
    "desk",
    "scrim",
    "on",
    "ink",
    "ink-2",
    "ink-mute",
    "edge",
    "line",
    "line-2",
    "line-dim",
    "line-2-dim",
    "select",
    "hover",
    "indirect",
    "press",
    "pea",
    "alarm",
    "caution",
    "done",
    "commit",
    "viz-1",
    "viz-2",
    "viz-3",
    "viz-4",
    "viz-5",
    "viz-6",
    "shade",
    "lift",
    "cast-near",
    "cast-far",
    "contact",
    "inset",
  ],
  shadow: ["shadow-raised", "shadow-sunk", "shadow-float", "shadow-modal", "shadow-well"],
  radius: ["radius"],
  dash: ["dash-seam", "dash-reference", "dash-void"],
  value: ["motion-control", "motion-release", "ease-settle"],
} as const satisfies Record<string, readonly Token[]>;
type Listed = (typeof DRAWN)[keyof typeof DRAWN][number];
/** And none ground has is missing: an unlisted token makes this `never`, which fails to compile below. */
const ALL = Object.entries(DRAWN).flatMap(([draw, names]) =>
  names.map((token) => ({ token, draw: draw as keyof typeof DRAWN })),
) as Exclude<Token, Listed> extends never ? { token: Listed; draw: keyof typeof DRAWN }[] : never;
const TONES = ["alarm", "caution", "done", "pea", "commit"] as const;
const GROUNDS = ["page", "artifact", "recess", "desk"] as const;
const RUNGS: readonly Rung[] = ["selected", "hover", "cited", "lit", "landed"];
const FAMILIES = { ground, overlay, list, pane, write, teach, editor, tactile, grid };
type Export = { family: string; name: string };

function Swab({ token, draw }: (typeof ALL)[number]) {
  useScheme(); // a scheme flip re-reads the computed value
  const v = `var(--${token})`;
  const look = {
    fill: { backgroundColor: v },
    shadow: { boxShadow: v },
    radius: { borderRadius: v },
  };
  return (
    <div className="flex items-center gap-2">
      {draw === "dash" ? (
        <svg viewBox="0 0 32 8" className="h-4 w-8 shrink-0 stroke-current">
          <line x1="0" y1="4" x2="32" y2="4" strokeDasharray={v} />
        </svg>
      ) : (
        <span className="size-6 shrink-0 border border-line" style={look[draw as "fill"]} />
      )}
      <span className="min-w-0 truncate font-mono">{token}</span>
      <span className="ml-auto truncate font-mono text-ink-2">
        {draw === "fill"
          ? colorOf(token)
          : getComputedStyle(document.documentElement).getPropertyValue(`--${token}`)}
      </span>
    </div>
  );
}

/** One family: a manual region (Alt+/) holding its specimens as a grid of sections. */
const Family = (p: { name: string; says: string; wide?: boolean; children: ReactNode }) => (
  <section
    {...{ "data-teach": p.name, "aria-label": p.name, "aria-description": p.says }}
    className="grid gap-gutter"
  >
    <h2 className="text-head">
      {p.name} <span className="text-small text-ink-2">{p.says}</span>
    </h2>
    <div
      className={
        p.wide
          ? "grid gap-y-4"
          : "grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-x-6 gap-y-4"
      }
    >
      {p.children}
    </div>
  </section>
);
const Row = ({ children }: { children: ReactNode }) => (
  <div className="flex flex-wrap items-center gap-2">{children}</div>
);

function Ground() {
  const theme = useTheme();
  return (
    <Family name="ground" says="tokens, type ladder, ink, tones, planes, control state">
      <Section label="theme">
        <Switcher<Theme>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={["light", "dark", "auto"].map((t) => ({ value: t as Theme, label: t }))}
        />
      </Section>
      <Section label="type ladder">
        {(["display", "head", "title", "prose", "small"] as const).map((rung) => (
          <p key={rung} className={`text-${rung} truncate`}>
            {rung} · Air handler AH-2
          </p>
        ))}
        <p className="font-mono">mono · 1,240 CFM</p>
        <p className="font-serif">serif · Newsreader</p>
        <p className="caps">caps</p>
        <p className="italic">italic</p>
      </Section>
      <Section label="ink and hairlines">
        <p>ink</p>
        <p className="text-ink-2">ink-2</p>
        <p className="text-ink-mute">ink-mute</p>
        <p className="border-b border-line">border-line</p>
        <p className="border-b border-line-2">border-line-2</p>
      </Section>
      <Section label="tones · wash">
        {TONES.map((tone) => (
          <Row key={tone}>
            <span data-tone={tone}>{tone}</span>
            <span data-tone={tone} data-wash className="px-1">
              {tone} wash
            </span>
          </Row>
        ))}
      </Section>
      <Section label="planes">
        {GROUNDS.map((g) => (
          <div key={g} data-ground={g} className="border-b border-line p-2">
            {g} <span className="text-ink-2">ink-2 on {g}</span>
          </div>
        ))}
      </Section>
      <Section label="control state">
        <Row>
          <span aria-selected="true" className="px-1">
            selected
          </span>
          <span aria-pressed="true" className="px-1">
            pressed
          </span>
          <span aria-current="page" className="px-1">
            current
          </span>
          <span data-damage="drift" className="px-1">
            damage
          </span>
          <button type="button" className="px-1">
            Tab here: focus
          </button>
        </Row>
      </Section>
      <Section label="tokens">
        {ALL.map((t) => (
          <Swab key={t.token} {...t} />
        ))}
      </Section>
    </Family>
  );
}

function Overlay() {
  return (
    <Family name="overlay" says="popover, hover card, held, dialog, hint, subject, floater">
      <Section label="popover">
        <Row>
          <Popover label="Click popover" trigger={(t) => <Button label="click" {...t} />}>
            <p className="max-w-56 p-2">Opens beside its anchor; Escape or a press away closes.</p>
          </Popover>
          <Popover label="Hover card" hover trigger={(t) => <Button label="hover card" {...t} />}>
            <p className="max-w-56 p-2">Opens on hover; a press pins it.</p>
          </Popover>
          <Popover label="Held popover" held trigger={(t) => <Button label="held" {...t} />}>
            <p className="max-w-56 p-2">Held: only Escape or its trigger closes it.</p>
          </Popover>
        </Row>
      </Section>
      <Section label="dialog">
        <Button label="Open dialog" {...{ commandfor: "swatch-dialog", command: "show-modal" }} />
        <Dialog id="swatch-dialog" heading="Dialog" dismiss="any">
          <p>Opens by id; Escape or a press on the scrim closes and returns focus.</p>
          <Input aria-label="first field takes focus" placeholder="first field" />
        </Dialog>
      </Section>
      <Section label="hint">
        <Row>
          <Button label="hinted" hint="a short word" />
          <Button label="Search" iconOnly icon="⌕" />
          <span {...useHint("a hint on a span")} className="border-b border-line-2">
            span hint
          </span>
        </Row>
      </Section>
      <Section label="subject">
        <Subject>
          <span className="border border-line px-1">the subject</span>
        </Subject>
      </Section>
      <Section label="floater">
        <div className="relative h-40 border border-line [container:field/size]">
          <Floater
            corner="br"
            label="Legend"
            resize={{ key: "pe.swatch.floater", min: [120, 60], max: [280, 140] }}
          >
            <p className="p-2">Pane-corner furniture</p>
          </Floater>
        </div>
      </Section>
    </Family>
  );
}

function List_() {
  const exports = useMemo<Node<Export>[]>(
    () =>
      Object.entries(FAMILIES).map(([family, ns]) => ({
        key: family,
        item: { family, name: family },
        children: Object.keys(ns).map((name) => ({
          key: `${family}.${name}`,
          item: { family, name },
        })),
      })),
    [],
  );
  const flat = useMemo(() => exports.flatMap((f) => f.children ?? []), [exports]);
  const tree = useCollection({
    nodes: exports,
    text: (e) => e.name,
    selection: "many",
    closed: ["editor"],
    refused: (e) => (e.name === "themeBoot" ? "boot script text, not a component" : null),
    marks: (e) => ({ damage: e.name === "overlayOpen" ? "drawn as damage" : null }),
    onPick: () => {},
  });
  const table = useCollection({
    nodes: flat,
    text: (e) => `${e.family} ${e.name}`,
    fields: [
      { id: "family", label: "Family", of: (e: Export) => e.family },
      { id: "name", label: "Export", of: (e: Export) => e.name },
    ],
    onPick: () => {},
  });
  const [picked, setPicked] = useState("nothing yet");
  const menu = useCollection({
    nodes: TONES.map((t) => ({ key: t, item: t })),
    text: (t) => t,
    onPick: setPicked,
  });
  const palette = useCollection({
    nodes: flat,
    text: (e) => e.name,
    mode: "fuzzy",
    onPick: setPicked,
  });
  const row = (e: Export) => ({
    title: e.name,
    meta: e.family,
    sub: e.family === "list" ? "a two-line row" : undefined,
  });
  return (
    <Family name="list" says="one collection, four faces: list, table, menu, palette">
      <Section label="list · heads, many, refused, damage">
        <Scroll className="h-64">
          <List of={tree} label="Exports by family" row={row} search />
        </Scroll>
      </Section>
      <Section label="table · press a head to sort">
        <Scroll className="h-64">
          <Table
            of={table}
            label="Every export"
            columns={[
              { field: "family", cell: (e) => e.family },
              { field: "name", cell: (e) => e.name },
              { field: "letters", cell: (e) => e.name.length, align: "end" },
            ]}
          />
        </Scroll>
      </Section>
      <Section label="menu · palette">
        <Row>
          <Menu
            of={menu}
            label="Tones"
            row={(t) => ({ title: t, lead: <span data-tone={t}>●</span> })}
            trigger={(t) => <Button label="menu" {...t} />}
          />
          <Button label="palette" {...{ commandfor: "swatch-palette", command: "show-modal" }} />
          <span className="text-ink-2">picked: {picked}</span>
        </Row>
        <Palette id="swatch-palette" of={palette} label="Find an export" row={row} />
      </Section>
      <Section label="empty stories">
        <Empty story="scope" exit="open a document">
          nothing in scope
        </Empty>
        <Empty story="filter" exit="clear the search">
          no rows match
        </Empty>
      </Section>
    </Family>
  );
}

function Pane_() {
  return (
    <Family name="pane" says="split, pane, artifact frame, section, provenance, busy">
      <Section label="split · panes">
        <div className="flex h-64">
          <Split
            axis="row"
            sized={{ side: "end", px: 140 }}
            startSide={{ floor: 120 }}
            endSide={{ floor: 80, fold: "side" }}
            start={
              <Pane
                title="Pane"
                help="a pane with a rail"
                actions={<Button kind="quiet" label="act" />}
              >
                <Provenance>where the numbers came from</Provenance>
              </Pane>
            }
            end={
              <Pane title="Busy" ground="recess">
                <Loading />
                busy sweeps the top edge
              </Pane>
            }
          />
        </div>
      </Section>
      <Section label="artifact frame · a long head truncates">
        <ArtifactFrame
          label="artifact"
          head={<span>1 problem · a long head names the first one</span>}
        >
          <p className="p-gutter">a machine-operated object</p>
        </ArtifactFrame>
      </Section>
    </Family>
  );
}

const settle = (ms = 600) => new Promise((r) => setTimeout(r, ms));

function Write() {
  const [pressed, setPressed] = useState(false);
  const [on, setOn] = useState(true);
  const [mode, setMode] = useState<"table" | "picture">("table");
  const [cfm, setCfm] = useState<unknown>("1240");
  return (
    <Family name="write" says="armed button, outcome, cell, inputs, switches, chips">
      <Section label="button kinds">
        <Row>
          <Button kind="quiet" label="quiet" />
          <Button kind="framed" label="framed" />
          <Button kind="commit" label="commit" />
          <Button label="pressed" pressed={pressed} onPress={() => setPressed(!pressed)} />
          <Button label="busy" busy />
          <Button label="refused" refusal="no document is open" />
        </Row>
        <Row>
          <Button nav="back" label="back" />
          <Button nav="forward" label="forward" />
          <Button nav="out" label="out" />
          <Button label="icon" icon="⌕" />
        </Row>
      </Section>
      <Section label="named · outcome lands in its slot">
        <Row>
          <Button
            name="--pe.swatch.ok"
            label="write"
            act={async () => (await settle(), { kind: "ok", text: "written" })}
          />
        </Row>
        <Row>
          <Button
            name="--pe.swatch.refuse"
            label="refuse"
            act={async () => (
              await settle(),
              { kind: "refused", text: "the document is read-only" }
            )}
          />
        </Row>
        <Row>
          <Button
            name="--pe.swatch.plan"
            label="plan"
            plan={() => ({
              sentence: "Write 2 parameters to AH-2.",
              rows: ["CFM 1,200 → 1,240", "ESP 0.5 → 0.62"],
              apply: async () => (await settle(), { kind: "ok", text: "applied" }),
            })}
          />
        </Row>
      </Section>
      <Section label="outcome line">
        <OutcomeLine kind="ok" text="Wrote 12 parameters" />
        <OutcomeLine kind="refused" text="Write refused" detail="the document is read-only" />
        <OutcomeLine kind="error" text="Revit did not answer" detail="timeout after 30 s" />
        <OutcomeLine kind="advisory" text="3 values are estimates" />
        <OutcomeLine kind="busy" text="Reading model" />
        <OutcomeLine kind="ok" text="staged by Pea" by="pea" />
      </Section>
      <Section label="cell">
        <Cell
          label="CFM"
          value={cfm}
          unit="CFM"
          commit={async (v) => (
            await settle(),
            Number.isNaN(+String(v)) ? { kind: "refused", text: "not a number" } : setCfm(v)
          )}
        />
        <Cell label="staged" value="0.62" unit="in.wg" staged="human" commit={() => {}} />
        <Cell label="Pea staged" value="0.6" staged="pea" commit={() => {}} />
        <Cell label="locked" value="AH-2" locked="the mark is Revit's" commit={() => {}} />
        <Cell label="drift" value="0.5" model="0.12" staged="human" commit={() => {}} />
        <ValueDiff from={null} to="1,240" />
      </Section>
      <Section label="inputs · switches">
        <Input aria-label="Mark" defaultValue="AH-2" />
        <Textarea aria-label="Note" placeholder="Note for the receipt" />
        <Switch
          label="Show hidden lines"
          says="draws edges behind faces"
          checked={on}
          act={async (next) => (await settle(), setOn(next))}
          row
        />
        <Switch label="refused" checked={false} refusal="the view is locked" act={() => {}} />
        <Switcher
          label="View mode"
          value={mode}
          onChange={setMode}
          options={[
            { value: "table", label: "Table", hint: "rows and columns" },
            { value: "picture", label: "Picture" },
          ]}
        />
      </Section>
      <Section label="chips">
        <Row>
          <Chip>1,240 CFM</Chip>
          {TONES.slice(0, 4).map((tone) => (
            <Chip key={tone} tone={tone as "alarm"} hint={tone}>
              {tone}
            </Chip>
          ))}
          <Chip dashed hint="estimated, not measured">
            est. 0.6 in.wg
          </Chip>
        </Row>
      </Section>
    </Family>
  );
}

function Teach() {
  const word = ({ id }: { id: string }) => ({
    mark: mark(`swatch:${id}`, null),
    name: id === "a" ? "AH-2" : null,
    kind: "duct",
  });
  return (
    <Family
      name="teach"
      says="keys, Revit verbs, subject words, reach rungs; Alt+/ opens the manual"
    >
      <Section label="keys">
        <Row>
          <Key chord="Mod+K" />
          <Key chord="Alt+/" />
          <Key pointer="drag" keys={["Shift"]} />
          <SelectionBox />
          <Select />
        </Row>
      </Section>
      <Section label="subject text">
        <p>
          <SubjectText
            parts={[
              "Supply from ",
              { id: "a" },
              " runs through ",
              { id: "b" },
              " and back to ",
              { id: "a" },
            ]}
            word={word}
          />
        </p>
      </Section>
      <Section label="reach rungs">
        <Row>
          {RUNGS.map((r) => (
            <span key={r} {...mark(`swatch:${r}`, r)} className="px-1">
              {r}
            </span>
          ))}
        </Row>
      </Section>
    </Family>
  );
}

const SCHEMA_OP = "revit.catalog.loaded-families";

/** The op's own example with one wrong type and one unknown key, so the lint is on the page. */
function miswrite(exampleJson: string | undefined): string {
  let example: Record<string, unknown> = {};
  try {
    const parsed: unknown = exampleJson ? JSON.parse(exampleJson) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) example = { ...parsed };
  } catch {}
  const [first] = Object.keys(example);
  return stringify({ ...example, ...(first ? { [first]: 42 } : {}), notAField: true });
}

function Editor() {
  const [schema, setSchema] = useState<string>();
  const [text, setText] = useState("{}");
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  useEffect(() => {
    void import("@pe/host-contracts/catalog").then(({ hostOpCatalog }) => {
      const op = hostOpCatalog.find((entry) => entry.key === SCHEMA_OP);
      setSchema(op?.requestSchemaJson ?? undefined);
      setText(miswrite(op?.requestExamples?.[0]?.json));
    });
  }, []);
  return (
    <Family
      name="editor"
      says={`JSON editor linted by ${SCHEMA_OP}'s C#-owned schema, read-only code`}
    >
      <Section label="json editor · seeded wrong">
        <ArtifactFrame
          label="request"
          head={
            <span data-tone={problems.length ? "alarm" : undefined}>
              {problems.length} problems
            </span>
          }
        >
          <JsonEditor
            aria-label="Swatch request JSON"
            className="max-h-80 min-h-32 overflow-auto"
            value={text}
            schema={schema}
            onChange={setText}
            onProblems={setProblems}
          />
        </ArtifactFrame>
        {problems.map((p) => (
          <p key={`${p.path}:${p.message}`} className="font-mono">
            <span data-tone="alarm">{p.path || "/"}</span> {p.message}
          </p>
        ))}
      </Section>
      <Section label="code">
        <ArtifactFrame>
          <Code
            code={stringify({ key: SCHEMA_OP, request: { categories: ["Ducts"] } })}
            lang="json"
            title="request"
          />
        </ArtifactFrame>
        <ArtifactFrame>
          <Code
            code={"Revit did not answer.\nTimeout after 30 s."}
            lang="plaintext"
            tone="caution"
            wrap
            head="copy"
          />
        </ArtifactFrame>
      </Section>
    </Family>
  );
}

export function Swatch() {
  return (
    <div data-swatch="" className="mx-auto flex w-full max-w-288 flex-col gap-10 px-6 py-8">
      <header className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-display">Swatch</h1>
        <span className="text-ink-2">every @pe/ui family, live</span>
        <span className="ml-auto text-ink-2">
          <Key chord="Alt+/" /> lists the families ·{" "}
          <Link to="/design-system/revit">Revit facsimile windows</Link>
        </span>
      </header>
      <Ground />
      <Overlay />
      <List_ />
      <Pane_ />
      <Write />
      <Teach />
      <Editor />
      <Family
        name="tactile"
        says="popover, dialog, drawer, combobox, menu, slider, sortable: in place, controlled"
      >
        <TactileSpecimens />
      </Family>
      <Family
        name="grid"
        says="virtualized 2D grid: keys, ranges, TSV clipboard, Host commit, refusal, drift, Pea"
        wide
      >
        <GridSpecimen />
      </Family>
    </div>
  );
}
