import { useState } from "react";
import { Button } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import { Fan, MoveRight } from "lucide-react";
import { balance, fmt, getUnit, plus, zoneRooms, type Desk } from "./domain";
import { isZone, sum, type Room } from "./fixtures";
import { Line, NumberField, Pick, ZonePick } from "./controls";
import { FlowSummary } from "./reconcile";

function Ribbons({
  rooms,
  chosen,
  select,
}: {
  rooms: Room[];
  chosen: Room;
  select: (r: Room) => void;
}) {
  const volume = sum(rooms, (r) => r.supply);
  const ret = sum(rooms, (r) => r.ret);
  const max = Math.max(1, ...rooms.flatMap((r) => [r.supply, r.ret]));
  const spacing = 428 / rooms.length;
  const scale = Math.min(0.15, (spacing * 0.52) / max, 120 / Math.max(volume, ret, 1));
  const y = (i: number) => 66 + spacing * (i + 0.5);
  return (
    <div className="ms-drawing">
      <svg viewBox="0 0 900 560" role="img" aria-label="Supply and return volumes by room in CFM">
        <defs>
          <pattern id="ms-dots" width="18" height="18" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.8" fill="var(--line)" />
          </pattern>
        </defs>
        <rect width="900" height="560" fill="url(#ms-dots)" />
        <g className="ms-label" textAnchor="middle">
          <text x="90" y="36">
            Supply →
          </text>
          <text x="450" y="36">
            Room · airflow residual
          </text>
          <text x="810" y="36">
            → Return
          </text>
        </g>
        {rooms.map((r, i) => {
          const start =
            280 + scale * (sum(rooms.slice(0, i), (x) => x.supply) + r.supply / 2 - volume / 2);
          const end = 280 + scale * (sum(rooms.slice(0, i), (x) => x.ret) + r.ret / 2 - ret / 2);
          return (
            <g key={r.id} opacity={r === chosen ? 1 : 0.45} fill="none">
              <path
                d={`M90 ${start} H128 C225 ${start} 205 ${y(i)} 336 ${y(i)}`}
                stroke="var(--viz-1)"
                strokeWidth={scale * r.supply}
              />
              <path
                d={`M564 ${y(i)} C695 ${y(i)} 675 ${end} 772 ${end} H810`}
                stroke="var(--ink-mute)"
                strokeWidth={scale * r.ret}
              />
              <g stroke="var(--ink-2)" strokeDasharray="3 4">
                <path d={`M295 ${y(i)} h41 M564 ${y(i)} h41`} />
              </g>
            </g>
          );
        })}
        {[90, 810].map((x, i) => (
          <g key={x} transform={`translate(${x} 280)`} textAnchor="middle">
            <rect
              x="-47"
              y="-75"
              width="94"
              height="150"
              fill="var(--page)"
              stroke="var(--ink-2)"
            />
            <Fan x="-20" y="-47" width="40" height="40" stroke="var(--ink)" strokeWidth={1} />
            <text y="23" className="text-title">
              {fmt(i ? ret : volume)}
            </text>
            <text y="43">CFM</text>
          </g>
        ))}
        <text x="450" y="537" textAnchor="middle">
          Ribbon width ∝ CFM　·　room balance includes outdoor air, exhaust and transfer
        </text>
      </svg>
      {rooms.map((r, i) => (
        <button
          key={r.id}
          className="ms-valve"
          aria-pressed={r === chosen}
          onClick={() => select(r)}
          style={{ top: y(i) / 5.6 + "%" }}
        >
          <div>
            {r.estimate ? "≈ " : ""}
            {r.id}
          </div>
          <div className="ms-line font-mono">
            <span>{r.supply} →</span>
            <span data-tone={balance(r) ? "alarm" : "done"}>{plus(balance(r))}</span>
            <span>→ {r.ret}</span>
          </div>
        </button>
      ))}
    </div>
  );
}
export function Air({ d }: { d: Desk }) {
  const [proposal, showProposal] = useState(false);
  const { p } = d,
    u = getUnit(p, p.zone);
  const group = (tag: string) =>
    proposal ? p.rooms.filter((r) => r.zone === tag) : zoneRooms(p, tag);
  const rooms = group(u.tag);
  const [id, choose] = useState("");
  const selected = rooms.find((r) => r.id === id) ?? rooms[0];
  const [locked, lock] = useState(true);
  const others = rooms.filter((r) => r !== selected);
  const total = sum(rooms, (r) => r.supply);
  const adjust = (supply: number) => {
    if (!locked || !others.length) return d.terminal(selected, { supply });
    // Exact integer apportionment, even for the last CFM.
    const rest = total - supply;
    const old = total - selected.supply;
    const divide = (i: number) =>
      Math.round(rest * (old ? sum(others.slice(0, i), (r) => r.supply) / old : i / others.length));
    d.edit({
      rooms: p.rooms.map((r) => {
        const i = others.indexOf(r);
        return r === selected
          ? { ...r, supply }
          : i < 0
            ? r
            : { ...r, supply: divide(i + 1) - divide(i) };
      }),
    });
  };
  const zones = p.units.filter(isZone);
  return (
    <div className="ms-d">
      <main className="ms-map">
        <div className="ms-line ms-pad">
          <h2>Air paths</h2>
          <ZonePick desk={d} />
          <span>
            {u.name} · {u.rating.model}
          </span>
          <Button
            label="Proposed zones"
            pressed={proposal}
            onPress={() => showProposal(!proposal)}
          />
          <span className="ms-end">
            Manual J　{fmt(u.load.cfm)}　/　fan　{fmt(u.rating.fan * u.qty)} CFM
          </span>
        </div>
        <div className="ms-canvas">
          {selected ? (
            <Ribbons rooms={rooms} chosen={selected} select={(r) => choose(r.id)} />
          ) : (
            <p>No rooms in this group · choose a different system</p>
          )}
        </div>
        <div className="ms-strip" data-ground="recess" data-scroll="">
          {zones.map((c) => {
            const delta = sum(group(c.tag), (r) => r.supply) - c.rating.fan * c.qty;
            return (
              <button aria-pressed={c === u} key={c.tag} onClick={() => d.select(c.tag)}>
                <span>{c.tag}</span>
                <span data-tone={delta ? "caution" : "done"}>{plus(delta)}</span>
              </button>
            );
          })}
        </div>
        <span className="ms-pad ms-label">
          {proposal ? "Proposed zones" : "Imported groups"}　/　supply minus fan CFM
        </span>
      </main>
      <aside className="ms-sheet ms-scroll" data-ground="artifact" data-scroll="">
        {selected && (
          <>
            <div>
              <div className="ms-label">Selected terminal · demo</div>
              <h2>{selected.id}</h2>
            </div>
            <div className="ms-line">
              <span>Supply · {selected.supply} CFM</span>
              {others.length > 0 && (
                <Button pressed={locked} label="Hold total" onPress={() => lock(!locked)} />
              )}
            </div>
            <Slider
              label="Redistribute supply"
              min={0}
              step={1}
              max={Math.max(
                1,
                locked && others.length ? total : Math.max(selected.supply, u.rating.fan * 2),
              )}
              value={selected.supply}
              onValueChange={adjust}
            />
            <div className="ms-fields">
              {(["ret", "oa", "exhaust", "transfer"] as const).map((k, i) => (
                <NumberField
                  key={k}
                  name={["Return", "Outdoor", "Exhaust", "Transfer ±"][i]}
                  n={selected[k]}
                  min={k === "transfer" ? -10000 : 0}
                  set={(n) => d.terminal(selected, { [k]: n })}
                />
              ))}
            </div>
            <div className="ms-line">
              <span data-tone={balance(selected) ? "alarm" : "done"}>
                {plus(balance(selected))} CFM residual
              </span>
              <Button
                label="Balance return"
                onPress={() =>
                  d.terminal(selected, { ret: Math.max(0, selected.ret + balance(selected)) })
                }
              />
            </div>
            <section className="ms-stack">
              <h3>Propose zoning</h3>
              <div className="ms-line">
                {selected.system}
                <MoveRight size={16} />
                <Pick
                  name="Proposed zone"
                  value={selected.zone}
                  choices={zones.map((c) => c.tag)}
                  set={(zone) => d.terminal(selected, { zone })}
                />
              </div>
              {selected.zone !== selected.system && (
                <div data-tone="caution">
                  Rerun RHVAC · {proposal ? "proposal shown" : "drawing retains imported grouping"}
                </div>
              )}
              <Line label={"Proposed " + selected.zone + " supply"}>
                {sum(
                  p.rooms.filter((r) => r.zone === selected.zone),
                  (r) => r.supply,
                )}{" "}
                CFM
              </Line>
            </section>
          </>
        )}
        <FlowSummary d={d} proposal={proposal} />
      </aside>
    </div>
  );
}
