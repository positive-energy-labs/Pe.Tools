import { useState } from "react";
import { Button, Switcher } from "@pe/ui/write";
import { ScanLine, Bookmark, ChevronLeft, ChevronRight } from "lucide-react";
import { Stage, pose } from "./stage";
import { Coverage, Range, Title, useCamera } from "./controls";
import {
  box,
  clamp,
  inspect,
  line,
  obstacles,
  solve,
  options,
  tone,
  from,
  to,
  type Point,
} from "./garage";
const world = obstacles();
const stations = Array.from({ length: 105 }, (_, i) => 3 + i * 0.25);
export function Walk() {
  const [x, seek] = useState(9),
    [index, choose] = useState(2),
    [offset, nudge] = useState(0),
    [marks, save] = useState<{ x: number; index: number; offset: number }[]>([]);
  const { stage, bar } = useCamera({ ...pose(), yaw: -68, elev: 25 });
  const base = options[index].via;
  const at: Point = [base[0], base[1], base[2] + offset];
  const route = solve(line(index, from, to, at, false), world);
  const profile = stations.map((st) => {
    const leg = route.legs.find((l) => l.axis === 0 && st >= l.a[0] && st <= l.b[0])!;
    const [, y, z] = leg.a;
    const body = box("Section", st - 0.01, y - 1, z - 0.5, st + 0.01, y + 1, z + 0.5);
    const reading = inspect(body, world, 0.25);
    return { ...reading, st, y, z };
  });
  const here = profile[Math.round((x - 3) * 4)];
  const crossing = world.filter((o) => o.lo[0] <= x && o.hi[0] >= x);
  const move = (n: number) => seek(clamp(n, 3, 29));
  const stamp = { x, index, offset };
  return (
    <div className="as-page">
      <Title name="Walk the run" icon={<ScanLine size={20} />}>
        <Coverage />
        <Switcher
          label="Route"
          value={options[index].name}
          options={options.map((o) => ({ value: o.name, label: o.name }))}
          onChange={(v) => {
            choose(options.findIndex((o) => o.name === v));
            nudge(0);
          }}
        />
      </Title>
      <div className="as-walk">
        <div className="as-split">
          <div className="as-stack">
            <div className="as-bar">
              {bar}
              <span className="as-grow" />
              <span data-tone="pea">Moving section · west to east</span>
            </div>
            <div className="as-canvas">
              <Stage
                {...stage}
                route={route}
                world={world}
                section={x}
                selected={here.o.name}
                marks={[{ at: [x, here.y, here.z], text: "X " + x.toFixed(2) + " ft" }]}
                pick={(name) => {
                  const s = world.find((o) => o.name === name);
                  if (s) move(Math.round((s.lo[0] + s.hi[0]) * 2) / 4);
                }}
              />
            </div>
          </div>
          <section className="as-stack" data-ground="artifact">
            <div className="as-bar">
              <h2 className="text-title">Looking east</h2>
              <span className="as-grow" />
              <span className="font-mono">X = {x.toFixed(2)} ft</span>
              <Button
                label="Pin section"
                icon={<Bookmark size={14} />}
                onPress={() => save([stamp, ...marks].slice(0, 5))}
              />
            </div>
            <svg
              className="as-end"
              viewBox="-35 -20 470 390"
              role="img"
              aria-label="Duct cross-section and obstacles at the selected station"
            >
              {Array.from({ length: 9 }, (_, i) => (
                <g key={i}>
                  <path
                    d={`M${50 * i},0 V350 ` + (i < 8 ? `M0,${i * 50}H400` : "")}
                    stroke="var(--line)"
                  />
                  {i < 8 && (
                    <text x="-10" y={i * 50 + 4} textAnchor="end">
                      {14 - i * 2}′
                    </text>
                  )}
                  <text x={i * 50} y="366" textAnchor="middle">
                    {16 - i * 2}′
                  </text>
                </g>
              ))}
              {crossing.map((o) => (
                <g key={o.name}>
                  <rect
                    x={400 - o.hi[1] * 25}
                    y={350 - o.hi[2] * 25}
                    width={(o.hi[1] - o.lo[1]) * 25}
                    height={(o.hi[2] - o.lo[2]) * 25}
                    stroke="var(--ink-2)"
                    fill="var(--edge)"
                  />
                  <text
                    className="as-tag"
                    x={400 - (o.hi[1] + o.lo[1]) * 12.5}
                    textAnchor="middle"
                    y={344 - o.hi[2] * 25}
                  >
                    {o.name.split(" ·")[0]}
                  </text>
                </g>
              ))}
              <g
                transform={`translate(${400 - here.y * 25} ${350 - here.z * 25})`}
                stroke={here.state === "CLEAR" ? "var(--commit)" : `var(--${tone(here.state)})`}
              >
                <rect
                  x="-31.25"
                  y="-18.75"
                  width="62.5"
                  height="37.5"
                  strokeDasharray="4 2"
                  fill="none"
                />
                <rect
                  x="-25"
                  y="-12.5"
                  width="50"
                  height="25"
                  fill="var(--commit)"
                  strokeWidth="2"
                />
                <text x="0" y="4" textAnchor="middle" fill="var(--page)" stroke="none">
                  SA-7
                </text>
              </g>
            </svg>
            <div className="as-bar">
              <span>{here.o.name}</span>
              <span className="as-grow" />
              <span data-tone={tone(here.state)} className="font-mono">
                {here.state} · {here.distance.toFixed(2)} ft to nearest solid
              </span>
            </div>
          </section>
        </div>
        <div className="as-tape" data-ground="recess">
          <div className="as-row">
            <Button
              icon={<ChevronLeft size={14} />}
              iconOnly
              label="Previous section"
              onPress={() => move(x - 0.25)}
            />
            <span className="as-measure">{x.toFixed(2)} ft</span>
            <Button
              icon={<ChevronRight size={14} />}
              iconOnly
              label="Next section"
              onPress={() => move(x + 0.25)}
            />
            <span>Station · X</span>
            <span className="as-grow" />
            <span>Minimum gap · 3 in target</span>
            <span data-tone="caution">▧ Near</span>
            <span data-tone="alarm">■ Hit</span>
            <span className="as-grow" />
            <Range name="Lift run" value={offset} min={-2} max={2} step={0.05} change={nudge} />
          </div>
          <div className="as-profile">
            {profile.map(({ distance, state, st }) => (
              <button
                type="button"
                aria-label={"Inspect " + st + " ft"}
                key={st}
                aria-pressed={x === st}
                data-tone={tone(state)}
                onClick={() => seek(st)}
                onPointerEnter={(e) => {
                  if (e.buttons === 1) seek(st);
                }}
              >
                <span style={{ height: Math.max(4, Math.min(distance * 36, 100)) + "%" }} />
                {(st - 3) % 2 === 0 && <span>{st}′</span>}
              </button>
            ))}
          </div>
          <div className="as-row">
            <span className="caps">Pinned sections</span>
            {!marks.length && <span>Scrub the gap profile, then pin a crossing to compare</span>}
            {marks.map((m, i) => (
              <Button
                key={i}
                label={options[m.index].name + " · " + m.x + " ft · Δ " + m.offset}
                onPress={() => {
                  seek(m.x);
                  choose(m.index);
                  nudge(m.offset);
                }}
              />
            ))}
            {marks.length > 0 && (
              <Button kind="quiet" label="Clear pins" onPress={() => save([])} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
