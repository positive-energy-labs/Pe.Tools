import { useState } from "react";
import { Activity, Play, ArrowRight } from "lucide-react";
import { Button, Switcher } from "@pe/ui/write";
import { Stage, pose } from "./stage";
import { Coverage, Range, Section, Title, useCamera } from "./controls";
import {
  center,
  inspect,
  line,
  link,
  model,
  obstacles,
  solve,
  type Solid,
  type Point,
} from "./garage";

const runs = [
  { name: "Cold", ms: 5829.3, calls: 278261, ram: "+498.0 MiB" },
  { name: "Indexed", ms: 2264.9, calls: 19718, ram: "+129.8 MiB" },
  { name: "Warm", ms: 645.9, calls: 1180, ram: "—" },
  { name: "Host hit", ms: 4, calls: 0, ram: "—" },
];
const stages = [
  [
    "Revit native",
    "Geometry extraction",
    "278,261 calls cold · 19,718 indexed · 1,180 warm",
    "27/27 IFC hits after index · 4 warm context calls",
  ],
  [
    "Segments",
    ".pseg / .pman",
    "Warm SHA-256 matches cold · immutable geometry",
    "Scene export · 11.6 MB PSC1 · host-internal-ft",
  ],
  [
    "HeavyReadCache",
    "spaceScene",
    "Document + freshness + request · verified .bin",
    "Same observedAt · < 4 ms · 0 Revit calls",
  ],
  [
    "Pe.Space.Engine",
    "Triangle BVH",
    "351.7 ms load · 257.7 ms BVH · 23.8 / 768 MiB",
    "Sweep 0.340 / 0.770 ms · Steer 0.570 / 0.991 ms · median / p95",
  ],
  [
    "Scene3D",
    "WebGL delivery",
    "PSC1 v6 · 2,402 elements · 244,007 triangles",
    "No frame timing captured · SVG fixture shown here",
  ],
];
function tree(items: Solid[], depth: number): Solid[] {
  const extremes = (high: boolean) =>
    [0, 1, 2].map((i) =>
      high ? Math.max(...items.map((s) => s.hi[i])) : Math.min(...items.map((s) => s.lo[i])),
    ) as Point;
  const lo = extremes(false),
    hi = extremes(true);
  if (!depth || items.length === 1)
    return [{ name: items.length === 1 ? items[0].name : items.length + " objects", lo, hi }];
  const spans = hi.map((n, i) => n - lo[i]),
    axis = spans.indexOf(Math.max(...spans));
  const sorted = [...items].sort((a, b) => center(a)[axis] - center(b)[axis]);
  const mid = Math.floor(items.length / 2);
  return [...tree(sorted.slice(0, mid), depth - 1), ...tree(sorted.slice(mid), depth - 1)];
}
const world = obstacles();
const sample = solve(line(2), world);
const faults = ["None", "Frame drift", "False clear", "Cache miss", "RAM spike"];
export function Lab() {
  const [bench, measure] = useState("");
  const [step, open] = useState(3),
    [run, choose] = useState(1),
    [depth, expand] = useState(2),
    [node, focus] = useState(0),
    [voxel, resize] = useState(1),
    [fault, inject] = useState("None"),
    [report, record] = useState<string[]>([]),
    [mode, debug] = useState("Voxel");
  const { stage, bar } = useCamera({ ...pose(), yaw: -76, elev: 20 });
  const nodes = tree(world, depth),
    selected = nodes[node];
  const leg = sample.legs.find((l) => l.o === world[0] && l.axis === 0)!;
  const coarse = world.map((o) => ({
    ...o,
    lo: o.lo.map((n) => Math.floor(n / voxel) * voxel) as Point,
    hi: o.hi.map((n) => Math.ceil(n / voxel) * voxel) as Point,
  }));
  const grid = inspect(leg.solid, coarse, 0.25);
  const changed = grid.state !== leg.state;
  const receipt = {
    translation: fault === "Frame drift" ? 1 : 0,
    unloaded: 3,
    clear: fault === "False clear",
    calls: fault === "Cache miss" ? 1 : 0,
    ram: fault === "RAM spike" ? 812 : 23.8,
  };
  const tests: [string, boolean, string][] = [
    [
      "Frame identity",
      receipt.translation === 0,
      fault === "Frame drift" ? "IFC +1 ft" : "host-internal-ft",
    ],
    [
      "Coverage gate",
      !receipt.unloaded || !receipt.clear,
      fault === "False clear" ? "CLEAR with 3 absent" : "UNKNOWN",
    ],
    ["Cache reuse", receipt.calls === 0, fault === "Cache miss" ? "1 Revit call" : "0 Revit calls"],
    ["BVH budget", receipt.ram <= 768, fault === "RAM spike" ? "812 > 768 MiB" : "23.8 MiB"],
    [
      "Beam witness",
      leg.state === "NEAR" && Math.abs(leg.distance - 0.19) < 0.001,
      leg.state + " · " + leg.distance.toFixed(2) + " ft",
    ],
  ];
  function benchmark() {
    const t = performance.now();
    let hits = 0;
    for (let i = 0; i < 500; i++) {
      const path = line(i % 4, undefined, undefined, [
        5 + (i % 22),
        2 + (i % 60) / 5,
        8 + (i % 20) / 5,
      ]);
      if (solve(path, world).hits) hits++;
    }
    measure((performance.now() - t).toFixed(1) + " ms · " + hits + " paths hit");
  }
  const selectedRun = runs[run];
  return (
    <div className="as-page">
      <Title name="Spatial proving lab" icon={<Activity size={20} />}>
        <span className="font-mono">{model}</span>
      </Title>
      <div className="as-lab">
        <div className="as-pipeline" data-ground="recess">
          {stages.map(([name, detail], i) => (
            <Button
              kind="quiet"
              label={name}
              key={name}
              onPress={() => open(i)}
              pressed={step === i}
            >
              <span className="font-mono">0{i + 1}</span>
              <span>
                {name}
                <span className="block text-ink-2">{detail}</span>
              </span>
              {i < 4 && <ArrowRight size={16} />}
            </Button>
          ))}
        </div>
        <div className="as-bar">
          <span className="caps">{stages[step][0]}</span>
          <span>{stages[step][2]}</span>
          <span className="as-grow" />
          <span className="font-mono">{stages[step][3]}</span>
        </div>
        <div className="as-lower">
          <aside className="as-rail" data-ground="artifact">
            <section>
              <Section name="Scene read · ADR 0074">
                <span>2,402 elements · 244,007 triangles</span>
              </Section>
              <div className="as-water as-label">
                <span>Path</span>
                <span>0 → 6 s</span>
                <span>Native ms</span>
                <span>Geometry</span>
                <span>Δ RAM</span>
              </div>
              {runs.map((r, i) => (
                <Button
                  key={i}
                  data-run=""
                  label={r.name}
                  pressed={run === i}
                  kind="quiet"
                  onPress={() => choose(i)}
                >
                  <span className="as-water">
                    <span>{r.name}</span>
                    <span className="as-track">
                      <span style={{ width: r.ms / 60 + "%" }} />
                    </span>
                    <span>{i === 3 ? "< 4" : r.ms.toFixed(1)}</span>
                    <span>{r.calls.toLocaleString("en-US")}</span>
                    <span>{r.ram}</span>
                  </span>
                </Button>
              ))}
              <div className="as-pair">
                <span>vs. cold · {selectedRun.name}</span>
                <span className="font-mono">
                  {run === 3
                    ? "> 99.9% saved"
                    : ((1 - selectedRun.ms / runs[0].ms) * 100).toFixed(1) + "% saved"}{" "}
                  · {(runs[0].calls - selectedRun.calls).toLocaleString("en-US")} fewer calls
                </span>
              </div>
            </section>
            <section>
              <Section name="Link audit">
                <Coverage />
              </Section>
              <div className="as-pair">
                <span>{link}</span>
                <span>85k · loaded</span>
              </div>
              <div className="as-row">
                {["IFC", "Link 2", "Link 3", "Link 4", "Link 5"].map((item, i) => (
                  <span key={i} data-tone={i > 1 ? "caution" : undefined}>
                    {item} {i < 2 ? "✓" : "unloaded"}
                  </span>
                ))}
              </div>
            </section>
            <section>
              <Section name="Regression rehearsal">
                <Button
                  label="Run assertions"
                  icon={<Play size={13} />}
                  kind="commit"
                  onPress={() => record(tests.map((t) => (t[1] ? "PASS" : "FAIL")))}
                />
              </Section>
              <div className="as-row">
                {faults.map((f) => (
                  <Button
                    label={f}
                    key={f}
                    pressed={fault === f}
                    kind="quiet"
                    onPress={() => {
                      inject(f);
                      record([]);
                    }}
                  />
                ))}
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Assertion</th>
                    <th>Simulated input</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {tests.map(([name, , fact], i) => (
                    <tr key={name}>
                      <td>{name}</td>
                      <td>{fact}</td>
                      <td data-tone={report[i] === "FAIL" ? "alarm" : undefined}>
                        {report[i] ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="as-pair">
                <Button label="Time 500 fixture sweeps" onPress={benchmark} />
                <span className="font-mono">{bench || "Browser only"}</span>
              </div>
              <div role="status">
                {report.length
                  ? `${report.filter((v) => v === "PASS").length} / 5 passed · ${fault}`
                  : "Choose a fault or run the baseline"}
              </div>
            </section>
          </aside>
          <div className="as-stack">
            <div className="as-bar">
              {bar}
              <span className="as-grow" />
              <Switcher
                label="Debug overlay"
                value={mode}
                options={["Voxel", "BVH", "Exact"].map((value) => ({ value, label: value }))}
                onChange={debug}
              />
            </div>
            <div className="as-canvas">
              <Stage
                {...stage}
                world={world}
                route={sample}
                wires={mode === "BVH" ? nodes : mode === "Exact" ? [leg.solid] : []}
                cells={mode === "Voxel" ? [coarse[0]] : []}
                selected={mode === "BVH" ? selected.name : leg.o.name}
                marks={[
                  {
                    at: center(mode === "BVH" ? selected : leg.o),
                    text: mode === "BVH" ? selected.name : "W16×40 · #88412",
                  },
                ]}
                quiet={mode === "BVH"}
              />
            </div>
            <div className="as-debug" data-ground="recess">
              <section>
                <Section name="Triangle vs. voxel">
                  <span data-tone={changed ? "caution" : undefined}>
                    {changed ? "Disagreement" : "Agree"}
                  </span>
                </Section>
                <Range
                  name="Cell"
                  value={voxel}
                  min={0.1}
                  max={1.5}
                  step={0.1}
                  change={(n) => {
                    resize(n);
                    debug("Voxel");
                  }}
                />
                <div className="as-pair">
                  <span>
                    Exact · {leg.state} · {leg.distance.toFixed(2)} ft
                  </span>
                  <span>
                    Grid · {grid.state} · {grid.distance.toFixed(2)} ft
                  </span>
                </div>
                <span>
                  Low path · beam underside {leg.o.lo[2]} ft · grid {coarse[0].lo[2].toFixed(2)} ft
                </span>
              </section>
              <section>
                <Section name="Fixture BVH">
                  <span>{nodes.length} nodes at cut</span>
                </Section>
                <Range
                  name="Depth"
                  value={depth}
                  min={0}
                  max={3}
                  unit=""
                  change={(n) => {
                    expand(n);
                    focus(0);
                    debug("BVH");
                  }}
                />
                <div className="as-row">
                  {nodes.map((n, i) => (
                    <Button
                      key={i}
                      label={String(i + 1)}
                      hint={n.name}
                      pressed={node === i}
                      onPress={() => {
                        focus(i);
                        debug("BVH");
                      }}
                    />
                  ))}
                  <span>{selected.name}</span>
                </div>
                <span className="font-mono">
                  {selected.lo.join(" / ")} → {selected.hi.join(" / ")} ft
                </span>
              </section>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
