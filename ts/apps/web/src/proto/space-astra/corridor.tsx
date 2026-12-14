import { useMemo, useState } from "react";
import { Button, Switcher } from "@pe/ui/write";
import { Route, BoxSelect, RotateCcw, TriangleAlert } from "lucide-react";
import {
  line,
  options,
  from,
  to,
  obstacles,
  solve,
  clamp,
  tone,
  center,
  type Point,
  type Result,
} from "./garage";
import { Stage, full } from "./stage";
import { Coverage, Range, Section, Title, useCamera } from "./controls";

function Profile({ result }: { result: Result }) {
  const points = [result.legs[0].a, ...result.legs.map((l) => l.b)];
  const project = ([x, y, z]: Point) => [x * 2, 24 - y * 0.9 - (z - 10) * 4];
  return (
    <svg width="66" height="32" aria-hidden="true">
      <path d="M3 25H63M3 6H63" stroke="var(--line-2)" strokeDasharray="2 2" />
      <polyline
        points={points.map((x) => project(x).join(",")).join(" ")}
        fill="none"
        stroke="var(--viz-1)"
        strokeWidth="2.5"
      />
      {points.map((x, i) => (
        <circle key={i} cx={project(x)[0]} cy={project(x)[1]} r="2" fill="var(--viz-1)" />
      ))}
    </svg>
  );
}
const initial = {
  start: from,
  goal: to,
  via: undefined as Point | undefined,
  index: 0,
  width: 24,
  height: 12,
  clearance: 3,
  reserve: undefined as Point | undefined,
};
const limits = (p: Point, min = 4, max = 28): Point =>
  [clamp(p[0], min, max), clamp(p[1], 1, 15), clamp(p[2], 2, 13)].map(
    (v) => Math.round(v * 100) / 100,
  ) as Point;
export function Corridor() {
  const [edit, set] = useState(initial),
    [active, select] = useState("Steer"),
    [axis, plane] = useState("Plan"),
    [target, pick] = useState(""),
    [placing, place] = useState(false),
    [revision, advance] = useState(0),
    [token, bind] = useState(0),
    [top, slice] = useState(14),
    [compare, show] = useState(false);
  const { stage, bar } = useCamera();
  const stale = token !== revision;
  const { index, width, height, clearance, start, goal, via, reserve } = edit;
  const world = useMemo(() => obstacles(revision % 2 === 1, reserve), [revision, reserve]);
  const clip = useMemo(() => ({ ...full, top }), [top]);
  const point = via ?? options[index].via;
  const selected = world.find((o) => o.name === target);
  const samples = options.map((_, i) =>
    solve(
      line(i, start, goal, i === index ? via : undefined),
      world,
      width / 12,
      height / 12,
      clearance / 12,
    ),
  );
  const current = samples[index],
    closest = current.nearest;
  function patch(next: Partial<typeof edit>) {
    if (!stale) set((e) => ({ ...e, ...next }));
  }
  const handles = [
    { label: "SA-7", at: start, onMove: (p: Point) => patch({ start: limits(p, 1, 3.8) }) },
    { label: "EX-7", at: goal, onMove: (p: Point) => patch({ goal: limits(p, 28.2, 31) }) },
    { label: "Steer", at: point, onMove: (p: Point) => patch({ via: limits(p) }) },
    ...(reserve
      ? [{ label: "Keep-out", at: reserve, onMove: (p: Point) => patch({ reserve: limits(p) }) }]
      : []),
  ].map((h) => ({ ...h, select: () => select(h.label) }));
  const focus = handles.find((h) => h.label === active) ?? handles[2];
  const [x, y, z] = focus.at;
  const reset = () => {
    set(initial);
    select("Steer");
    pick("");
    place(false);
    advance(0);
    bind(0);
    slice(14);
    plane("Plan");
    show(false);
  };
  return (
    <div className="as-page">
      <Title name="Corridor routing" icon={<Route size={19} />}>
        <Coverage />
        <Button label="Reset" icon={<RotateCcw size={13} />} kind="quiet" onPress={reset} />
      </Title>
      <div className="as-corridor">
        <div className="as-stack">
          <div className="as-bar">
            {bar}
            <span className="as-grow" />
            <Button label="Ghost original" pressed={compare} onPress={() => show(!compare)} />
            <Button
              label={reserve ? "Remove keep-out" : placing ? "Cancel placement" : "Place keep-out"}
              pressed={placing}
              icon={<BoxSelect size={15} />}
              refusal={stale ? "Solve again first" : undefined}
              onPress={() => {
                if (reserve) {
                  patch({ reserve: undefined });
                  select("Steer");
                } else place(!placing);
              }}
            />
          </div>
          <div className="as-canvas">
            <Stage
              {...stage}
              world={world}
              route={current}
              handles={stale || placing ? [] : handles.filter((h) => h.at[2] <= top)}
              lift={axis === "Lift"}
              selected={target}
              pick={pick}
              clip={clip}
              ghost={compare ? solve(line(0), world) : undefined}
              placing={
                placing
                  ? (at) => {
                      patch({ reserve: limits(at) });
                      select("Keep-out");
                      place(false);
                    }
                  : undefined
              }
              wires={stale ? [obstacles(token % 2 === 1)[2], world[2]] : []}
              marks={
                selected
                  ? [{ at: center(selected), text: selected.name, offset: [30, -65] }]
                  : [
                      { at: center(world[0]), text: "W16×40", offset: [-35, -57] },
                      { at: center(world[2]), text: "CT-4", offset: [15, -70] },
                    ]
              }
            />
            <div className="as-caption">
              <span className="caps">
                {placing
                  ? "Click to set a 3 × 3 × 4 ft volume"
                  : stale
                    ? "Steering paused"
                    : top < point[2]
                      ? "Steer above cut · raise cut height"
                      : axis === "Lift"
                        ? "Drag Steer to change height"
                        : "Drag Steer to reroute"}
              </span>
              <span className="text-ink-2">Orbit · Shift pan · Wheel zoom</span>
            </div>
          </div>
          <div className="as-bar" data-ground="artifact">
            <Switcher
              label="Drag plane"
              value={axis}
              options={["Plan", "Lift"].map((value) => ({ value, label: value }))}
              onChange={plane}
            />
            <span className="font-mono" aria-live="polite">
              {focus.label}　{x.toFixed(2)} / {y.toFixed(2)} / {z.toFixed(2)} ft
            </span>
            <span className="as-grow" />
            <Range name="Cut height" value={top} min={3} max={14} step={0.25} change={slice} />
          </div>
          <div className="as-edit" data-ground="recess">
            <section>
              <Section name="Duct envelope" />
              <Range
                name="Width"
                value={width}
                min={8}
                max={48}
                step={2}
                unit="in"
                disabled={stale}
                change={(width) => patch({ width })}
              />
              <Range
                name="Height"
                value={height}
                min={6}
                max={36}
                step={2}
                unit="in"
                disabled={stale}
                change={(height) => patch({ height })}
              />
              <Range
                name="Clearance"
                value={clearance}
                min={0}
                max={12}
                unit="in"
                disabled={stale}
                change={(clearance) => patch({ clearance })}
              />
            </section>
            <section>
              <Section name={focus.label}>
                <div className="as-row">
                  {handles.slice(0, 3).map((h) => (
                    <Button
                      kind="quiet"
                      key={h.label}
                      label={h.label}
                      pressed={focus === h}
                      onPress={h.select}
                    />
                  ))}
                </div>
              </Section>
              <Range
                name="East"
                min={focus === handles[0] ? 1 : focus === handles[1] ? 28.2 : 4}
                max={focus === handles[0] ? 3.8 : focus === handles[1] ? 31 : 28}
                step={0.05}
                value={x}
                change={(n) => focus.onMove([n, y, z])}
                disabled={stale}
              />
              <Range
                name="North"
                min={1}
                max={15}
                step={0.05}
                value={y}
                change={(n) => focus.onMove([x, n, z])}
                disabled={stale}
              />
              <Range
                name="Elevation"
                min={2}
                max={13}
                step={0.05}
                value={z}
                change={(n) => focus.onMove([x, y, n])}
                disabled={stale}
              />
            </section>
            <section>
              <Section name="Pe.Space.Engine">
                <span>Simulated</span>
              </Section>
              <div className="as-pair">
                <span>ADR steer · median / p95</span>
                <span className="font-mono">0.570 / 0.991 ms</span>
              </div>
              <div className="as-pair">
                <span>
                  World {revision + 41} · token {token + 41}
                </span>
                <span data-tone={stale ? "alarm" : undefined}>
                  {stale ? "409 stale" : "0 Revit calls"}
                </span>
              </div>
              {stale ? (
                <div className="as-row">
                  <span>Old + new bounds invalidated</span>
                  <Button kind="commit" label="Solve again" onPress={() => bind(revision)} />
                </div>
              ) : (
                <Button
                  label="Simulate model delta"
                  onPress={() => {
                    advance(revision + 1);
                    place(false);
                  }}
                />
              )}
            </section>
          </div>
        </div>
        <aside data-ground="artifact" className="as-rail">
          <section>
            <Section name="Route options">
              <span className="font-mono">SA-7 → EX-7</span>
            </Section>
            {samples.map((r, i) => (
              <Button
                key={i}
                kind="quiet"
                label={options[i].name}
                pressed={index === i}
                data-option=""
                refusal={stale ? "Solve again first" : undefined}
                onPress={() => {
                  patch({ index: i, via: undefined });
                  select("Steer");
                }}
              >
                <span className="font-mono text-ink-2">0{i + 1}</span>
                <Profile result={r} />
                <span className="as-option-name">
                  {options[i].name}
                  {i === index && via ? " *" : ""}
                  <span className="text-ink-2">
                    {r.bends} bends · {r.changes} lifts
                  </span>
                </span>
                <span className="font-mono">
                  {r.length.toFixed(1)} ft
                  <span data-tone={tone(r.nearest.state)}>
                    {r.hits ? r.hits + " HIT" : r.nearest.distance.toFixed(2) + " gap"}
                  </span>
                </span>
              </Button>
            ))}
          </section>
          <section>
            <Section name="Observed sweep">
              <span className="font-mono" data-tone={tone(closest.state)}>
                {current.hits} HIT
              </span>
            </Section>
            <div className="as-pair">
              <span>Minimum gap</span>
              <span className="as-measure" data-tone={tone(closest.state)}>
                {closest.distance.toFixed(2)} ft
              </span>
            </div>
            {current.legs.map((l, i) => (
              <Button
                data-leg=""
                kind="quiet"
                key={i}
                pressed={l.o.name === target}
                label={"Segment " + (i + 1) + " · " + l.o.name}
                onPress={() => pick(l.o.name)}
              >
                <span>{i + 1}</span>
                <span>{l.o.name.split(" ·")[0]}</span>
                <span>{l.distance.toFixed(2)} ft</span>
                <span data-tone={tone(l.state)}>{l.state}</span>
              </Button>
            ))}
            <div className="as-pair">
              <span>{selected?.name ?? closest.o.name}</span>
              <span className="font-mono">
                {closest.face >= 0 && !selected ? "Face " + closest.face : "12 triangles"}
              </span>
            </div>
          </section>
          <section>
            <div className="as-row" data-tone="caution">
              <TriangleAlert size={16} />{" "}
              <span>Placement blocked · {stale ? "expired token" : "incomplete coverage"}</span>
            </div>
            <p className="text-ink-2">{world.length} obstacle envelopes · 2 of 5 links loaded</p>
          </section>
        </aside>
      </div>
    </div>
  );
}
