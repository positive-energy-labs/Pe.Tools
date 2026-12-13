/**
 * B · Bench. One family, anatomy first: the family is a drawing you can read, with a parts rail
 * on the left (connectors, toggles, geometry), the part's wiring on the right, and the
 * capture → validate → plan → build → verify line along the bottom as five always-visible stations.
 *
 * On trial: does a drawn family plus "what is wired to what" make connectors, toggles and
 * geometry legible to someone who is not a BIM manager? Sibling of D (the fleet).
 * Stand-ins: the host (stations settle after a beat), the `look` views (spec drawings, not Revit
 * renders) and the load-test warnings (derived from the spec's own findings).
 */
import { useMemo, useState, type ReactNode } from "react";
import { JsonEditor, type Problem } from "@pe/ui/editor";
import { List, Scroll, useCollection, type Node } from "@pe/ui/list";
import { Pane, Section, Split, Surface } from "@pe/ui/pane";
import { Button, Cell, Chip, Empty, Switch, Switcher } from "@pe/ui/write";
import {
  connectorName,
  evaluate,
  gateOfPlane,
  mentionedIn,
  paramRef,
  type Connector,
  type Finding,
} from "./model";
import { useQuery } from "./nav";
import { Drawing, ProvMark } from "./parts";
import { hostBeat, useFoundry, type Sel, type SlicePart } from "./store";
import { Evidence, accept } from "./variant-a";

interface Part {
  readonly label: string;
  readonly sub?: string;
  readonly sel?: NonNullable<Sel>;
  readonly notes?: number;
  readonly blocking?: boolean;
}

const CONNECTOR_SCHEMA = JSON.stringify({
  type: "object",
  required: ["domain", "systemType", "on"],
  additionalProperties: false,
  properties: {
    domain: { enum: ["Duct", "Pipe", "Electrical"] },
    systemType: {
      enum: [
        "SupplyAir",
        "ReturnAir",
        "ExhaustAir",
        "OtherAir",
        "Sanitary",
        "SupplyHydronic",
        "ReturnHydronic",
        "PowerBalanced",
        "PowerUnBalanced",
      ],
    },
    on: { type: "string", description: "The reference plane (or line end) the connector sits on." },
    at: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
    shape: { enum: ["Rectangular", "Round", "Oval"] },
    width: { type: "string", pattern: "^(param:.+|-?[0-9.]+(in|ft))$" },
    height: { type: "string", pattern: "^(param:.+|-?[0-9.]+(in|ft))$" },
    diameter: { type: "string", pattern: "^(param:.+|-?[0-9.]+(in|ft))$" },
    flowDirection: { enum: ["In", "Out", "Bidirectional"] },
    flowConfiguration: { enum: ["Preset", "Calculated", "System"] },
    lossMethod: { enum: ["NotDefined", "SpecificLoss", "Coefficient"] },
    stub: { type: "string" },
    associate: { type: "object", additionalProperties: { type: "string", pattern: "^param:.+" } },
  },
});

export function VariantBench() {
  const f = useFoundry();
  const { spec } = f;
  const yesNo = Object.entries(spec.parameters).filter(([, d]) => d.dataType === "YesNo");
  const toggles = yesNo.filter(([, d]) => !d.formula);
  const notesOf = (kind: string, id: string) =>
    f.findings.filter((x) => x.subject.kind === kind && x.subject.id === id);

  const nodes: Node<Part>[] = useMemo(() => {
    const leaf = (key: string, item: Part): Node<Part> => ({ key, item });
    const note = (list: readonly Finding[]) => ({
      notes: list.length,
      blocking: list.some((x) => x.blocking),
    });
    return [
      {
        key: "connectors",
        item: { label: "Connectors" },
        children: Object.entries(spec.connectors).map(([id, c]) =>
          leaf(`connector:${id}`, {
            label: connectorName(id, c),
            sub: `${c.domain.toLowerCase()} · ${c.flowDirection?.toLowerCase() ?? "load"}`,
            sel: { kind: "connector", id },
            ...note(notesOf("connector", id)),
          }),
        ),
      },
      {
        key: "toggles",
        item: { label: "Toggles" },
        children: toggles.map(([id]) =>
          leaf(`toggle:${id}`, {
            label: id,
            sub: f.instance[id] ? "Yes" : "No",
            sel: { kind: "toggle", id },
          }),
        ),
      },
      {
        key: "geometry",
        item: { label: "Geometry" },
        children: [
          ...Object.entries(spec.forms).map(([id, form]) =>
            leaf(`form:${id}`, {
              label: id.replaceAll("-", " "),
              sub: paramRef(form.visible) ? "optional" : form.kind.toLowerCase(),
              sel: { kind: "form", id },
            }),
          ),
          ...Object.keys(spec.nested).map((id) =>
            leaf(`nested:${id}`, {
              label: id.replaceAll("-", " "),
              sub: "nested",
              sel: { kind: "nested", id },
            }),
          ),
        ],
      },
    ];
    // The rail re-reads when findings or toggle states change.
  }, [spec, f.findings, f.instance]);

  const rail = useCollection<Part>({
    nodes,
    text: (p) => `${p.label} ${p.sub ?? ""}`,
    selection: "one",
    selected: new Set(f.sel ? [`${f.sel.kind}:${f.sel.id}`] : []),
    marks: (p) => ({ damage: p.blocking ? "blocking finding" : null }),
    onPick: (key) => {
      const [kind, ...rest] = key.split(":");
      f.setSel({ kind, id: rest.join(":") } as NonNullable<Sel>);
    },
  });

  const [view, setView] = useQuery("view", "both");
  const sel = f.sel;
  const draw = (v: "plan" | "front") => (
    <Drawing
      env={f.env()}
      view={v}
      selParam={sel?.kind === "param" ? sel.id : null}
      selConnector={sel?.kind === "connector" ? sel.id : null}
      evidence={(p) => f.evidence(p)}
      text={(p) => f.text(p)}
      onParam={(id) => f.setSel({ kind: "param", id })}
      onConnector={(id) => f.setSel({ kind: "connector", id })}
    />
  );

  return (
    <Surface>
      <div className="flex min-h-0 flex-1 flex-col gap-gutter p-gutter">
        <Split
          id="pf-bench-rail"
          axis="row"
          sized={{ side: "start", px: 250, max: 360 }}
          startSide={{ fold: "Parts", floor: 200 }}
          start={
            <Pane
              title={spec.family.name}
              body="flush"
              scroll="clip"
              actions={
                <Switcher
                  label="Family"
                  value={f.specId}
                  onChange={f.setSpecId}
                  options={[
                    { value: "hcb", label: "HCB", hint: "Magic Aire HCB · cut sheet attached" },
                    {
                      value: "cap",
                      label: "CAP",
                      hint: "Commercial Aire horizontal · estimates in tooltips",
                    },
                  ]}
                />
              }
            >
              <Scroll className="h-full">
                <List
                  of={rail}
                  label="Family parts"
                  search
                  row={(p) => ({
                    title: p.label,
                    sub: undefined,
                    meta: p.sub,
                    trail: p.notes ? (
                      <Chip tone={p.blocking ? "alarm" : "caution"}>{p.notes}</Chip>
                    ) : undefined,
                    failed: p.blocking,
                  })}
                />
              </Scroll>
            </Pane>
          }
          end={
            <Split
              id="pf-bench-detail"
              axis="row"
              sized={{ side: "end", px: 400, max: 620 }}
              endSide={{ fold: "Part", floor: 300 }}
              start={
                <Pane
                  title="Drawing"
                  body="flush"
                  scroll="clip"
                  actions={
                    <>
                      {toggles.map(([id]) => (
                        <Switch
                          key={id}
                          label={id}
                          checked={!!f.instance[id]}
                          act={(next) => f.setInstance(id, next)}
                        />
                      ))}
                      <Switcher
                        label="Views"
                        value={view as "both" | "plan" | "front"}
                        onChange={(v) => setView(v)}
                        options={[
                          { value: "both", label: "both" },
                          { value: "plan", label: "plan" },
                          { value: "front", label: "face" },
                        ]}
                      />
                    </>
                  }
                >
                  <div
                    data-scroll
                    className="flex h-row shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-gutter"
                  >
                    {f.types.map((t) => (
                      <Button
                        key={t}
                        kind="quiet"
                        label={t}
                        pressed={t === f.type}
                        onPress={() => f.setType(t)}
                      />
                    ))}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col">
                    {view !== "front" && draw("plan")}
                    {view === "both" && <hr className="border-line" />}
                    {view !== "plan" && draw("front")}
                  </div>
                </Pane>
              }
              end={
                <Pane
                  title={
                    sel
                      ? `${sel.kind} · ${sel.kind === "connector" ? connectorName(sel.id, spec.connectors[sel.id] ?? ({ systemType: "" } as Connector)) : sel.id.replaceAll("-", " ")}`
                      : "Gut check"
                  }
                  actions={
                    sel && (
                      <Button
                        kind="quiet"
                        label="Close"
                        hint="back to the gut check"
                        onPress={() => f.setSel(null)}
                      />
                    )
                  }
                >
                  <Detail />
                </Pane>
              }
            />
          }
        />
        <Loop />
      </div>
    </Surface>
  );
}

const Fact = (p: { k: string; children: ReactNode }) => (
  <div className="flex min-h-row items-center gap-2 border-b border-line">
    <span className="w-28 shrink-0 text-ink-2">{p.k}</span>
    <span className="min-w-0 flex-1 truncate">{p.children}</span>
  </div>
);

/** A wired property: the parameter behind it, its value on the active type (editable), its source. */
function Wire({ prop, target }: { prop: string; target: string | undefined }) {
  const f = useFoundry();
  const param = paramRef(target);
  if (!target) return null;
  if (!param)
    return (
      <Fact k={prop}>
        <span className="font-mono">{target}</span>{" "}
        <span data-tone="caution">fixed, not a parameter</span>
      </Fact>
    );
  const def = f.spec.parameters[param];
  const staged = f.staged.get(`${f.type}\u0000${param}`);
  return (
    <div className="flex min-h-row items-center gap-2 border-b border-line">
      <span className="w-28 shrink-0 text-ink-2">{prop}</span>
      <Button
        kind="quiet"
        label={param}
        hint="open this parameter"
        onPress={() => f.setSel({ kind: "param", id: param })}
      />
      <span className="ml-auto flex items-center gap-1">
        <Cell
          label={`${param} on ${f.type}`}
          value={f.text(param)}
          staged={staged?.by}
          locked={
            def?.formula ? `ƒ ${def.formula}` : !def ? "not a parameter of this family" : null
          }
          commit={(v) => {
            const a = accept(param, def, String(v));
            if ("refusal" in a) return { kind: "refused", text: a.refusal! };
            f.stage(f.type, param, a.value, "human");
            return { kind: "ok", text: "staged" };
          }}
        />
        <ProvMark e={f.evidence(param)} quiet />
      </span>
    </div>
  );
}

function Findings({ list }: { list: readonly Finding[] }) {
  if (!list.length) return null;
  return (
    <ul className="grid gap-1">
      {list.map((x) => (
        <li
          key={x.id}
          data-damage={x.blocking || undefined}
          data-tone={x.blocking ? undefined : "caution"}
          className="px-1"
        >
          {x.text}
        </li>
      ))}
    </ul>
  );
}

function SliceEditor({ part, id, schema }: { part: SlicePart; id: string; schema?: string }) {
  const f = useFoundry();
  const current = f.spec[part][id];
  const [text, setText] = useState(() => JSON.stringify(current, null, 2));
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [bad, setBad] = useState(false);
  return (
    <Section
      label="Spec JSON"
      aside={
        <span>
          {bad
            ? "not valid JSON"
            : problems.length
              ? `${problems.length} schema problems`
              : "valid · staged as typed"}
        </span>
      }
    >
      <div data-ground="artifact" className="p-1">
        <JsonEditor
          aria-label={`${id} spec JSON`}
          className="max-h-72 min-h-24 overflow-auto"
          value={text}
          schema={schema}
          onProblems={setProblems}
          onChange={(next) => {
            setText(next);
            try {
              f.setSlice(part, id, JSON.parse(next));
              setBad(false);
            } catch {
              setBad(true);
            }
          }}
        />
      </div>
      {problems.map((p) => (
        <p key={`${p.path}:${p.message}`} className="font-mono">
          <span data-tone="alarm">{p.path || "/"}</span> {p.message}
        </p>
      ))}
    </Section>
  );
}

function Detail() {
  const f = useFoundry();
  const { spec, sel } = f;
  const notesOf = (kind: string, id: string) =>
    f.findings.filter((x) => x.subject.kind === kind && x.subject.id === id);
  const [jump, setJump] = useState(0);
  if (!sel)
    return (
      <div className="grid gap-gutter">
        <Section label="Findings" aside={<span>{f.findings.length}</span>}>
          <ul className="grid">
            {f.findings.map((x) => (
              <li key={x.id} className="flex min-h-row items-center gap-2 border-b border-line">
                <span className="min-w-0 flex-1" data-tone={x.blocking ? "alarm" : undefined}>
                  <span className="font-strong">
                    {x.subject.kind === "connector"
                      ? connectorName(x.subject.id, spec.connectors[x.subject.id]!)
                      : x.subject.id}
                  </span>{" "}
                  {x.text}
                </span>
                {x.subject.kind === "connector" && (
                  <Button
                    kind="quiet"
                    nav="forward"
                    label="open"
                    onPress={() => f.setSel({ kind: "connector", id: x.subject.id })}
                  />
                )}
                {x.subject.kind === "type" && (
                  <Button
                    kind="quiet"
                    nav="forward"
                    label="show"
                    onPress={() => f.setType(x.subject.id)}
                  />
                )}
              </li>
            ))}
          </ul>
        </Section>
        <p className="text-ink-2">
          Computed from the spec. Press a part, a dimension or a connector mark.
        </p>
      </div>
    );
  if (sel.kind === "param")
    return (
      <Evidence param={sel.id} type={f.type} jump={jump} onJump={() => setJump((n) => n + 1)} />
    );
  if (sel.kind === "connector") {
    const c = spec.connectors[sel.id];
    if (!c)
      return (
        <Empty story="scope" exit="pick another part">
          This family has no such connector.
        </Empty>
      );
    const gate = gateOfPlane(spec, c.on);
    return (
      <div className="grid gap-gutter">
        <Findings list={notesOf("connector", sel.id)} />
        <Section label="Is">
          <Fact k="carries">{`${c.domain.toLowerCase()} · ${c.systemType}`}</Fact>
          {c.flowDirection && (
            <Fact k="flow">{`${c.flowDirection.toLowerCase()} · ${c.flowConfiguration?.toLowerCase()}`}</Fact>
          )}
          <Fact k="sits on">
            {c.on}
            {gate && <span className="text-ink-2"> · exists when {gate}</span>}
          </Fact>
          {c.at && <Fact k="centered at">{c.at.join(" × ")}</Fact>}
        </Section>
        <Section label={`Wired to · ${f.type}`}>
          <Wire prop="width" target={c.width} />
          <Wire prop="height" target={c.height} />
          <Wire prop="diameter" target={c.diameter} />
          {Object.entries(c.associate ?? {}).map(([prop, ref]) => (
            <Wire key={prop} prop={prop} target={ref} />
          ))}
        </Section>
        <SliceEditor key={sel.id} part="connectors" id={sel.id} schema={CONNECTOR_SCHEMA} />
      </div>
    );
  }
  if (sel.kind === "toggle") {
    const names = Object.keys(spec.parameters);
    const reads = (formula?: string) => !!formula && mentionedIn(formula, names).has(sel.id);
    const derived = Object.entries(spec.parameters).filter(([, d]) => reads(d.formula));
    const gates = new Set([
      sel.id,
      ...derived.filter(([, d]) => d.dataType === "YesNo").map(([n]) => n),
    ]);
    const forms = Object.entries(spec.forms).filter(([, x]) =>
      gates.has(paramRef(x.visible) ?? ""),
    );
    const dangling = Object.entries(spec.connectors).filter(([, c]) =>
      gates.has(gateOfPlane(spec, c.on) ?? ""),
    );
    return (
      <div className="grid gap-gutter">
        <Switch
          row
          label={sel.id}
          checked={!!f.instance[sel.id]}
          act={(next) => f.setInstance(sel.id, next)}
          says={spec.parameters[sel.id]?.tooltip ?? "instance toggle: each placed unit chooses"}
        />
        <Section label="Shows or hides" aside={<span>{forms.length}</span>}>
          {forms.map(([id, x]) => (
            <Fact key={id} k={id.replaceAll("-", " ")}>
              <span className="font-mono">
                {evaluate(f.env(), paramRef(x.visible)!) ? "shown" : "hidden"}
              </span>
              <span className="text-ink-2"> · when {paramRef(x.visible)}</span>
            </Fact>
          ))}
        </Section>
        <Section label="Left behind when No" aside={<span>{dangling.length}</span>}>
          {dangling.map(([id, c]) => (
            <div
              key={id}
              className="flex min-h-row items-center gap-2 border-b border-line"
              data-tone="caution"
            >
              <span className="min-w-0 flex-1 truncate">
                {connectorName(id, c)} connector on {c.on}
              </span>
              <Button
                kind="quiet"
                nav="forward"
                label="open"
                onPress={() => f.setSel({ kind: "connector", id })}
              />
            </div>
          ))}
          {!dangling.length && <p className="text-ink-2">nothing</p>}
        </Section>
        <Section label={`Re-computes · ${f.type}`} aside={<span>{derived.length}</span>}>
          {derived.map(([name]) => (
            <div key={name} className="flex min-h-row items-center gap-2 border-b border-line">
              <Button
                kind="quiet"
                label={name}
                onPress={() => f.setSel({ kind: "param", id: name })}
              />
              <span className="ml-auto font-mono">{f.text(name)}</span>
            </div>
          ))}
        </Section>
      </div>
    );
  }
  if (sel.kind === "form") {
    const x = spec.forms[sel.id];
    if (!x)
      return (
        <Empty story="scope" exit="pick another part">
          This family has no such form.
        </Empty>
      );
    const planes = [...new Set(x.profile.flatMap((p) => p.curves.map((c) => c.on)))];
    return (
      <div className="grid gap-gutter">
        <Section label="Is">
          <Fact k="kind">{x.kind.toLowerCase()}</Fact>
          <Fact k="sketched on">{x.sketchPlane}</Fact>
          <Fact k="from → to">{`${x.start} → ${x.end}`}</Fact>
          <Fact k="exists">{paramRef(x.visible) ? `when ${paramRef(x.visible)}` : "always"}</Fact>
        </Section>
        <Section label="Edges ride" aside={<span>{planes.length} planes</span>}>
          {planes.map((plane) => {
            const dim = Object.values(spec.dimensions).find(
              (d) => d.label && d.between.includes(plane),
            );
            return (
              <div key={plane} className="flex min-h-row items-center gap-2 border-b border-line">
                <span className="min-w-0 flex-1 truncate">{plane}</span>
                {dim?.label ? (
                  <Button
                    kind="quiet"
                    label={dim.label}
                    hint="the parameter that moves this plane"
                    onPress={() => f.setSel({ kind: "param", id: dim.label! })}
                  />
                ) : (
                  <span className="text-ink-2">fixed</span>
                )}
              </div>
            );
          })}
        </Section>
        <SliceEditor key={sel.id} part="forms" id={sel.id} />
      </div>
    );
  }
  if (sel.kind === "nested") {
    const x = spec.nested[sel.id];
    if (!x)
      return (
        <Empty story="scope" exit="pick another part">
          This family has no such nested family.
        </Empty>
      );
    return (
      <div className="grid gap-gutter">
        <Section label="Is">
          <Fact k="family">{x.family}</Fact>
          <Fact k="hosted on">{x.host}</Fact>
          {x.align.map((a) => (
            <Fact
              key={a.instance}
              k={`its ${a.instance.toLowerCase()}`}
            >{`locked to ${a.to}`}</Fact>
          ))}
        </Section>
        <Section label={`Sized by · ${f.type}`}>
          {Object.entries(x.associate).map(([prop, ref]) => (
            <Wire key={prop} prop={prop} target={ref} />
          ))}
        </Section>
        <SliceEditor key={sel.id} part="nested" id={sel.id} />
      </div>
    );
  }
  return <Verify />;
}

interface Run {
  readonly rev: string;
  readonly text: string;
  readonly tone?: "done" | "caution";
}

/** The five stations, always on screen: each says what it last ran on and whether that is stale. */
function Loop() {
  const f = useFoundry();
  const [runs, setRuns] = useState<Partial<Record<"plan" | "build" | "verify", Run>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const blocking = f.findings.filter((x) => x.blocking);
  const changes = f.staged.size + f.sliceCount;
  const go = async (
    id: "plan" | "build" | "verify",
    ms: number,
    result: () => Omit<Run, "rev">,
  ) => {
    setBusy(id);
    await hostBeat(ms);
    setRuns((r) => ({ ...r, [id]: { rev: f.rev, ...result() } }));
    setBusy(null);
    if (id === "verify") f.setSel({ kind: "verify", id: "receipt" });
  };
  const state = (id: "plan" | "build" | "verify") => {
    const r = runs[id];
    if (!r) return <span className="text-ink-2">not run</span>;
    return r.rev === f.rev ? (
      <span data-tone={r.tone}>{r.text}</span>
    ) : (
      <span data-tone="caution">stale · ran on {r.rev}</span>
    );
  };
  const planFresh = runs.plan?.rev === f.rev;
  const buildFresh = runs.build?.rev === f.rev;
  const stations: [string, ReactNode, ReactNode][] = [
    [
      "Capture",
      <span key="s" className="font-mono">
        {f.specId === "hcb" ? "8f2c1d0" : "41be907"} · fixture
      </span>,
      <span key="b" className="text-ink-2">
        from the firm spec file
      </span>,
    ],
    [
      "Validate",
      <span key="s" data-tone={blocking.length ? "alarm" : "done"}>
        {blocking.length} blocking · {f.findings.length - blocking.length} notes
      </span>,
      <Button key="b" kind="quiet" label="Show findings" onPress={() => f.setSel(null)} />,
    ],
    [
      "Plan",
      state("plan"),
      <Button
        key="b"
        label={`Plan ${changes} ${changes === 1 ? "change" : "changes"}`}
        busy={busy === "plan"}
        onPress={() =>
          go("plan", 400, () => ({ text: `${changes} ops · basis ${f.rev}`, tone: "done" }))
        }
      />,
    ],
    [
      "Build",
      state("build"),
      <Button
        key="b"
        label="Build .rfa"
        busy={busy === "build"}
        refusal={planFresh ? null : "plan first: a build runs one reviewed plan"}
        onPress={() =>
          go("build", 900, () =>
            blocking.length
              ? { text: `built · residue ${blocking.length}`, tone: "caution" }
              : { text: "converged · residue 0", tone: "done" },
          )
        }
      />,
    ],
    [
      "Verify",
      state("verify"),
      <Button
        key="b"
        label="Look + load test"
        busy={busy === "verify"}
        refusal={buildFresh ? null : "build first: verify reads the built .rfa"}
        onPress={() =>
          go("verify", 900, () => {
            const warnings = f.findings.filter(
              (x) => x.id.startsWith("dangle") || x.blocking,
            ).length;
            return {
              text: `4 views · ${warnings} load warnings`,
              tone: warnings ? "caution" : "done",
            };
          })
        }
      />,
    ],
  ];
  return (
    <section
      data-ground="page"
      aria-label="Build line"
      className="pf-loop grid shrink-0 grid-cols-5"
    >
      {stations.map(([label, status, action], i) => (
        <div
          key={label}
          className="pf-station flex min-w-0 flex-col gap-1 border-line px-gutter py-1"
        >
          <p className="flex items-baseline gap-2">
            <span className="font-mono text-ink-2">{i + 1}</span>
            <span className="caps">{label}</span>
          </p>
          <p className="truncate font-mono">{status}</p>
          <div className="flex items-center">{action}</div>
        </div>
      ))}
    </section>
  );
}

/** The verify receipt: four views and the load-test warnings, each honest about being a stand-in. */
function Verify() {
  const f = useFoundry();
  const warnings = f.findings.filter((x) => x.id.startsWith("dangle") || x.blocking);
  const views = [
    ["plan", false],
    ["front", false],
    ["plan", true],
    ["front", true],
  ] as const;
  return (
    <div className="grid gap-gutter">
      <Section
        label="Look"
        aside={
          <Chip dashed hint="family.look returns Revit renders; these are drawn from the spec">
            stand-in views
          </Chip>
        }
      >
        <div className="grid grid-cols-2 gap-1">
          {views.map(([view, mixing]) => (
            <figure key={`${view}${mixing}`} data-ground="artifact" className="flex h-40 flex-col">
              <Drawing
                env={{ ...f.env(), instance: { ...f.instance, "Mixing Box": mixing } }}
                view={view}
                evidence={(p) => f.evidence(p)}
                text={(p) => f.text(p)}
                caption={mixing ? "Mixing Box = Yes" : "Mixing Box = No"}
              />
            </figure>
          ))}
        </div>
      </Section>
      <Section
        label="Load test"
        aside={
          <Chip dashed hint="derived from the spec's own findings, not a Revit load">
            stand-in warnings
          </Chip>
        }
      >
        {warnings.length ? (
          warnings.map((x) => (
            <p
              key={x.id}
              className="flex min-h-row items-center border-b border-line"
              data-tone={x.blocking ? "alarm" : "caution"}
            >
              {x.subject.id}: {x.text}
            </p>
          ))
        ) : (
          <p data-tone="done">loaded into a blank project with no warnings</p>
        )}
      </Section>
    </div>
  );
}
