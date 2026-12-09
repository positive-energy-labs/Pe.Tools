/**
 * The swatch: the one browsable page of the design system. Everything here is the live thing:
 * token values are read off `:root`, the table is kit `Table` over those same tokens, and the
 * editor lints against a real C#-owned request schema. No fixture world, no second catalogue.
 * Alt+/ teaches every control on it, as on any route.
 */
import { useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";

import { ArtifactFrame } from "@pe/kit/lang/artifact-frame";
import { Button, ButtonGroup } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { Code } from "@pe/kit/lang/code";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@pe/kit/lang/dialog";
import { CodeEditor, type JsonProblem } from "@pe/kit/lang/editor";
import { EmptyState } from "@pe/kit/lang/empty";
import { Input, Label, Textarea } from "@pe/kit/lang/input";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { Provenance, Section } from "@pe/kit/lang/section";
import { SwitchRow } from "@pe/kit/lang/switch";
import { Switcher } from "@pe/kit/lang/switcher";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { ReadCell, Table } from "@pe/kit/table";
import type { Column } from "@pe/kit/table/model";

import { Link } from "#/route/address-link";
import { Revit } from "#/revit";
import type { Dialog as RevitDialog } from "#/revit";

interface Token {
  token: string;
  group: "ground" | "ink" | "hairline" | "meaning" | "viz";
  means: string;
}

const TOKENS: readonly Token[] = [
  { token: "--pe-page", group: "ground", means: "the page itself" },
  { token: "--pe-artifact", group: "ground", means: "a machine-operated object" },
  { token: "--pe-recess", group: "ground", means: "set into an artifact" },
  { token: "--pe-select", group: "ground", means: "selection and focus fill, never a hue" },
  { token: "--pe-ink", group: "ink", means: "values, labels, prose" },
  { token: "--pe-ink-2", group: "ink", means: "annotations, captions, counts" },
  { token: "--pe-ink-mute", group: "ink", means: "locked, dropped, never checked" },
  { token: "--pe-line", group: "hairline", means: "row rules, the frame's edge" },
  { token: "--pe-line-2", group: "hairline", means: "seams, chip edge, focus" },
  { token: "--pe-pea", group: "meaning", means: "Pea's mark" },
  { token: "--pe-pea-ink", group: "meaning", means: "Pea at ink weight" },
  { token: "--pe-alarm", group: "meaning", means: "the world disagrees" },
  { token: "--pe-caution", group: "meaning", means: "stale, unsaved, refused" },
  { token: "--pe-done", group: "meaning", means: "it landed" },
  { token: "--pe-commit", group: "meaning", means: "writes beyond the page" },
  { token: "--pe-nav", group: "meaning", means: "back, forward, out" },
  { token: "--viz-1", group: "viz", means: "series 1" },
  { token: "--viz-2", group: "viz", means: "series 2" },
  { token: "--viz-3", group: "viz", means: "series 3" },
  { token: "--viz-4", group: "viz", means: "series 4" },
  { token: "--viz-5", group: "viz", means: "series 5" },
  { token: "--viz-6", group: "viz", means: "series 6" },
];

const TYPE_TIERS = [
  { tier: "t-display", size: "--type-display-size", face: "display" },
  { tier: "t-head", size: "--type-head-size", face: "display" },
  { tier: "t-title", size: "--type-title-size", face: "body" },
  { tier: "t-prose", size: "--type-prose-size", face: "body" },
  { tier: "t-small", size: "--type-small-size", face: "body" },
] as const;

const MEASURES = ["--item-h", "--control-h", "--rail-h", "--gutter", "--radius"] as const;

/** Live values off `:root`, re-read when the theme flips, so this page cannot drift from `base.css`. */
function useRootValues(names: readonly string[]): Record<string, string> {
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    const read = () => {
      const style = getComputedStyle(document.documentElement);
      setValues(
        Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()])),
      );
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    return () => observer.disconnect();
  }, [names]);
  return values;
}

const ROOT_NAMES = [
  ...TOKENS.map((entry) => entry.token),
  ...TYPE_TIERS.map((entry) => entry.size),
  ...MEASURES,
];

type TokenRow = Token & { value: string };

const TOKEN_COLUMNS: readonly Column<TokenRow>[] = [
  {
    key: "token",
    label: "Token",
    width: "w-44",
    sort: (row) => row.token,
    search: (row) => row.token,
    cell: (row) => (
      <span className="flex items-center gap-2 px-(--item-pad-x)">
        <span
          className="inline-block h-3 w-6 shrink-0 hairline"
          style={{ backgroundColor: `var(${row.token})` }}
        />
        <span className="truncate face-mono">{row.token}</span>
      </span>
    ),
  },
  {
    key: "group",
    label: "Answers",
    width: "w-20",
    sort: (row) => row.group,
    facet: (row) => row.group,
    cell: (row) => <ReadCell value={row.group} />,
  },
  {
    key: "means",
    label: "Means",
    width: "w-64",
    search: (row) => row.means,
    cell: (row) => <span className="block truncate px-(--item-pad-x)">{row.means}</span>,
  },
  {
    key: "value",
    label: "Declared value",
    cell: (row) => <ReadCell value={row.value || "…"} reason="read off :root at render" />,
  },
];

function Tokens({ values }: { values: Record<string, string> }) {
  const rows = useMemo(
    () => TOKENS.map((entry) => ({ ...entry, value: values[entry.token] ?? "" })),
    [values],
  );
  return (
    <Section label="tokens">
      <Provenance>
        base.css owns every value · read off :root · drawn by kit Table (TanStack Table)
      </Provenance>
      <ArtifactFrame label="Design tokens">
        <Table
          label="Design tokens"
          rows={rows}
          columns={TOKEN_COLUMNS}
          rowKey={(row) => row.token}
          maxHeight="22rem"
        />
      </ArtifactFrame>
    </Section>
  );
}

function Type({ values }: { values: Record<string, string> }) {
  return (
    <Section label="type and measure">
      <div className="flex flex-col">
        {TYPE_TIERS.map((entry) => (
          <div key={entry.tier} className="flex items-baseline gap-3 hairline-b py-1">
            <span
              className={`${entry.tier} ${entry.face === "display" ? "face-display" : ""} truncate`}
            >
              Air handler AH-2
            </span>
            <span className="ml-auto shrink-0 t-small face-mono text-ink-mute">
              {entry.tier} · {values[entry.size]}
            </span>
          </div>
        ))}
        <div className="flex items-baseline gap-3 hairline-b py-1">
          <span className="t-small face-mono">1,240 CFM · 0.62 in.wg</span>
          <span className="ml-auto t-small face-mono text-ink-mute">
            face-mono · machine-measured
          </span>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 pt-2">
        {MEASURES.map((name) => (
          <span key={name} className="t-small face-mono">
            {name} <span className="text-ink-mute">{values[name]}</span>
          </span>
        ))}
      </div>
    </Section>
  );
}

const TONES = ["pea", "alarm", "caution", "done", "commit", "nav"] as const;

type Pick = CommandItem & { says: string };
const PICKS: readonly Pick[] = TOKENS.filter((entry) => entry.group === "meaning").map((entry) => ({
  value: entry.token,
  label: entry.token,
  meta: entry.means,
  says: entry.means,
}));

function Primitives() {
  const [mode, setMode] = useState<"table" | "picture">("table");
  const [on, setOn] = useState(true);
  const [pressed, setPressed] = useState(false);
  const [picked, setPicked] = useState<Pick | null>(null);
  const [dialog, setDialog] = useState(false);
  const [name, setName] = useState("AH-2");
  return (
    <Section label="primitives">
      <Provenance>
        @pe/kit over Base UI and cmdk · a route draws controls only through these
      </Provenance>
      <div className="grid gap-x-8 gap-y-5 min-[900px]:grid-cols-2">
        <Specimen name="Button">
          <Button kind="framed" label="Read model" onClick={() => {}}>
            Read model
          </Button>
          <Button kind="quiet" label="Quiet" onClick={() => {}}>
            Quiet
          </Button>
          <Button kind="commit" label="Write to Revit" onClick={() => {}}>
            Write to Revit
          </Button>
          <Button kind="nav" direction="out" label="Open in Revit" onClick={() => {}}>
            Open in Revit
          </Button>
          <Button
            kind="framed"
            label="Refused"
            refusal="no document is open; open one in Revit"
            onClick={() => {}}
          >
            Refused
          </Button>
          <Button label="Search" icon={Search} onClick={() => {}} />
          <ButtonGroup>
            <Button
              kind="framed"
              label="Pressed"
              pressed={pressed}
              onClick={() => setPressed(!pressed)}
            >
              Pressed
            </Button>
            <Button kind="framed" label="Beside" onClick={() => {}}>
              Beside
            </Button>
          </ButtonGroup>
        </Specimen>
        <Specimen name="Switcher · Switch">
          <Switcher
            ariaLabel="View mode"
            value={mode}
            onChange={setMode}
            options={[
              { value: "table", label: "Table", title: "rows and columns" },
              { value: "picture", label: "Picture", title: "the model view" },
            ]}
          />
          <SwitchRow
            label="Show hidden lines"
            says="draws edges behind faces"
            checked={on}
            onCheckedChange={setOn}
          />
        </Specimen>
        <Specimen name="Input · Textarea">
          <Label htmlFor="swatch-name">Mark</Label>
          <div className="w-40">
            <Input
              id="swatch-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="w-64">
            <Textarea placeholder="Note for the receipt" />
          </div>
        </Specimen>
        <Specimen name="Tone · Chip · KeyHint">
          {TONES.map((tone) => (
            <span key={tone} className="t-small face-mono" data-tone={tone}>
              {tone}
            </span>
          ))}
          <FactChip title="measured in Revit">1,240 CFM</FactChip>
          <FactChip tone="caution" title="older than the model">
            stale
          </FactChip>
          <FactChip dashed title="estimated, not measured">
            est. 0.6 in.wg
          </FactChip>
          <KeyHint>Alt+/</KeyHint>
        </Specimen>
        <Specimen name="Outcome">
          <div className="flex w-full flex-col gap-1">
            <OutcomeLine kind="receipt" label="Wrote 12 parameters" says="AH-2, 0.4 s" />
            <OutcomeLine kind="refused" label="Write refused" says="the document is read-only" />
            <OutcomeLine kind="busy" label="Reading model" />
          </div>
        </Specimen>
        <Specimen name="Tooltip · Popover · Dialog">
          <TooltipHint content="a tooltip adds depth; it never rescues an unclear control">
            <span className="t-small hairline-b">hover for depth</span>
          </TooltipHint>
          <Popover>
            <PopoverTrigger render={<Button kind="framed" label="Open popover" />}>
              Popover
            </PopoverTrigger>
            <PopoverContent>
              <p className="max-w-56 p-2 t-small">
                Opens beside its anchor, moves no layout, one open at a time.
              </p>
            </PopoverContent>
          </Popover>
          <Button kind="framed" label="Open dialog" onClick={() => setDialog(true)}>
            Dialog
          </Button>
          <Dialog open={dialog} onOpenChange={setDialog}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Dialog</DialogTitle>
              </DialogHeader>
              <p className="t-small">Esc closes and returns focus to the button that opened it.</p>
            </DialogContent>
          </Dialog>
        </Specimen>
        <Specimen name="Command (cmdk)">
          <div className="w-full">
            <ArtifactFrame label="Meaning tokens">
              <Command
                label="Meaning tokens"
                placeholder="Search meanings"
                groups={[{ key: "meaning", label: "Meaning", items: PICKS }]}
                onPick={setPicked}
                empty="no meaning matches"
                maxHeight="9rem"
              />
            </ArtifactFrame>
            <p className="pt-1 t-small face-mono text-ink-mute">
              picked: {picked ? `${picked.label} · ${picked.says}` : "nothing yet"}
            </p>
          </div>
        </Specimen>
        <Specimen name="Empty · Code">
          <div className="flex w-full flex-col gap-2">
            <EmptyState story="filter" exit="clear the query to see all 22 tokens">
              no token matches
            </EmptyState>
            <Code code={'{ "key": "category-names" }'} lang="json" title="request" />
          </div>
        </Specimen>
      </div>
    </Section>
  );
}

function Specimen({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="t-small face-mono t-upper text-ink-2">{name}</span>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

const SCHEMA_OP = "revit.catalog.loaded-families";

/** The op's own example with one wrong type and one unknown key, so the lint is on the page. */
function miswrite(exampleJson: string | undefined): string {
  let example: Record<string, unknown> = {};
  try {
    const parsed: unknown = exampleJson ? JSON.parse(exampleJson) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) example = { ...parsed };
  } catch {
    example = {};
  }
  const [first] = Object.keys(example);
  return JSON.stringify(
    { ...example, ...(first ? { [first]: 42 } : {}), notAField: true },
    null,
    2,
  );
}

function Editor() {
  const [schema, setSchema] = useState<string>();
  const [text, setText] = useState("{}");
  const [problems, setProblems] = useState<readonly JsonProblem[]>([]);
  useEffect(() => {
    let live = true;
    void import("@pe/host-contracts/catalog").then(({ hostOpCatalog }) => {
      const op = hostOpCatalog.find((entry) => entry.key === SCHEMA_OP);
      if (!live || !op?.requestSchemaJson) return;
      setSchema(op.requestSchemaJson);
      setText(miswrite(op.requestExamples?.[0]?.json));
    });
    return () => {
      live = false;
    };
  }, []);
  return (
    <Section label="editor">
      <Provenance>
        CodeMirror 6 · linted by Ajv against the C#-owned request schema of {SCHEMA_OP} · seeded
        wrong on purpose
      </Provenance>
      <ArtifactFrame
        label="JSON editor"
        head={
          <>
            <span className="t-small t-upper text-ink-2">request</span>
            <span className="t-small face-mono text-ink-mute">{SCHEMA_OP}</span>
            <span
              className="ml-auto t-small face-mono"
              data-tone={problems.length ? "alarm" : undefined}
            >
              {problems.length
                ? `${problems.length} ${problems.length === 1 ? "problem" : "problems"}`
                : "valid"}
            </span>
          </>
        }
      >
        <CodeEditor
          aria-label="Swatch request JSON"
          className="max-h-80 min-h-32 overflow-auto"
          value={text}
          schema={schema}
          onChange={setText}
          onProblems={setProblems}
        />
      </ArtifactFrame>
      <div className="flex flex-col gap-0.5">
        {problems.map((problem) => (
          <span key={`${problem.path}:${problem.message}`} className="t-small face-mono">
            <span data-tone="alarm">{problem.path || "/"}</span> {problem.message}
          </span>
        ))}
      </div>
    </Section>
  );
}

const REVIT_DIALOG: RevitDialog = {
  t: "dialog",
  title: "Family Types",
  w: 420,
  h: 200,
  padding: "12px 12px 10px",
  body: [
    {
      t: "row",
      items: [
        { t: "label", text: "Type name:", w: 70 },
        { t: "field", text: "Standard", drop: true, grow: true },
      ],
    },
    { t: "field", text: "Search parameters", placeholder: true, icon: "search" },
  ],
};

function Facsimile() {
  return (
    <Section label="revit facsimile">
      <Provenance>
        revit.js draws Revit's own windows for tutorials and Pages · deliberately not house style
      </Provenance>
      <div className="flex flex-wrap items-start gap-6">
        <Revit spec={REVIT_DIALOG} />
        <p className="max-w-64 t-small text-ink-2">
          A stand-in for a Revit window, named as one.{" "}
          <Link to="/design-system/revit">Every facsimile window</Link>
        </p>
      </div>
    </Section>
  );
}

export function DesignSystemBody({ ctx: _ctx }: { ctx: unknown }) {
  const values = useRootValues(ROOT_NAMES);
  return (
    <div data-swatch="" className="mx-auto flex w-full max-w-6xl flex-col gap-10 px-6 py-8">
      <header className="flex flex-wrap items-baseline gap-3">
        <h1 className="t-head face-display">Swatch</h1>
        <span className="t-small text-ink-2">
          live tokens, kit primitives, the editor and the Revit facsimile
        </span>
        <span className="ml-auto flex items-center gap-1.5 t-small text-ink-2">
          <KeyHint>Alt+/</KeyHint> teaches every control here
        </span>
      </header>
      <Tokens values={values} />
      <Type values={values} />
      <Primitives />
      <Editor />
      <Facsimile />
    </div>
  );
}
