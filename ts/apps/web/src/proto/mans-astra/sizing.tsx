import { useState } from "react";
import { Button, Input, Empty } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import { ChevronRight, ChevronDown, Fan, Network, SlidersHorizontal } from "lucide-react";
import { isZone, scopeOf, sum, type Adjust, type Unit } from "./fixtures";
import { fmt, getUnit, size, zoneRooms, type Desk } from "./domain";
import { Equipment, Gauges, Line, NumberField, Pick } from "./controls";

const fields = {
  db: "Cool DB °F",
  wb: "Cool WB °F",
  odt: "Source °F",
  winter: "Heat IDT °F",
  sens: "Sensible Btu/h",
  net: "Net Btu/h",
  heat: "Heat Btu/h",
};
function Audit({ d, u }: { d: Desk; u: Unit }) {
  const [key, setKey] = useState<keyof Adjust>("net");
  const original = { ...d.p, ...size(d.p, u).base };
  const o = u.override;
  const [value, setValue] = useState(o?.values.net ?? original.net);
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);
  return (
    <section className="ms-stack">
      <div className="ms-line">
        <h3>Design exceptions</h3>
        <Button
          icon={<SlidersHorizontal size={14} />}
          label="Override"
          pressed={open}
          onPress={() => setOpen(!open)}
        />
      </div>
      {o ? (
        <div className="ms-stack ms-amber" data-tone="caution" data-wash="">
          <h4>
            {o.stale ? "Stale · check new import" : "Override"} · {u.tag}
          </h4>
          {Object.entries(o.values).map(([field, n]) => (
            <Line key={field} label={fields[field as keyof Adjust]}>
              {original[field as keyof Adjust] || "—"} → {n}
            </Line>
          ))}
          <div>{o.reason}</div>
          <div className="ms-line">
            {o.stale && (
              <Button
                label="Confirm basis"
                onPress={() =>
                  d.update(
                    u,
                    { override: { ...o, stale: false } },
                    u.tag + " confirmed at import " + d.p.revision,
                  )
                }
              />
            )}
            <Button
              label="Reset override"
              onPress={() => d.update(u, { override: undefined }, u.tag + " reset · " + o.reason)}
            />
          </div>
        </div>
      ) : (
        <span className="ms-muted">Inherited from project and load preview</span>
      )}
      {open && (
        <>
          <Pick
            name="Override field"
            value={fields[key]}
            choices={Object.values(fields)}
            set={(name) => {
              const k = (Object.keys(fields) as (keyof Adjust)[]).find((k) => fields[k] === name)!;
              setKey(k);
              setValue(o?.values[k] ?? original[k]);
            }}
          />
          <NumberField name="Override value" n={value} set={setValue} step={0.1} />
          <Input
            aria-label="Reason"
            placeholder="Reason required"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            label="Record override"
            refusal={!reason.trim() ? "Describe the design decision" : null}
            onPress={() => {
              const note = fields[key] + " = " + value + " · " + reason.trim();
              d.update(
                u,
                {
                  override: {
                    values: { ...o?.values, [key]: value },
                    reason: [o?.reason, note].filter(Boolean).join(" / "),
                    stale: o?.stale,
                  },
                },
                u.tag + " " + note,
              );
              setReason("");
              setOpen(false);
            }}
          />
        </>
      )}
    </section>
  );
}

function Tree({ d }: { d: Desk }) {
  const { p } = d;
  const [query, filter] = useState("");
  const [only, limit] = useState(false);
  const [fold, toggle] = useState<string[]>([]);
  const [expanded, expand] = useState<string[]>([p.tag]);
  const [room, pick] = useState("");
  const matches = (u: Unit) =>
    (!only || u.override) &&
    [u.tag, u.name, u.rating.model, ...zoneRooms(p, u.tag).map((r) => r.id)]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase());
  const visible = p.units.filter(matches);
  function row(u: Unit) {
    const children = p.units.filter((c) => c.parent === u.tag && matches(c));
    const rooms = zoneRooms(p, u.tag);
    const parent = !!children.length;
    const open = parent ? !fold.includes(u.tag) : expanded.includes(u.tag);
    const list = parent ? fold : expanded;
    const set = parent ? toggle : expand;
    const net = size(p, u).gauges[1].value;
    return (
      <div key={u.tag}>
        <div
          className={"ms-branch " + (u.parent ? "ms-indent" : "")}
          aria-selected={p.tag === u.tag}
        >
          {parent || rooms.length ? (
            <Button
              kind="quiet"
              label={"Expand " + u.tag}
              aria-expanded={open}
              iconOnly
              icon={open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              onPress={() =>
                set(list.includes(u.tag) ? list.filter((t) => t !== u.tag) : [...list, u.tag])
              }
            />
          ) : (
            <span />
          )}
          <button className="ms-tree-row" onClick={() => d.select(u.tag)}>
            <span className="font-mono">{u.tag}</span>
            <span>{u.name}</span>
            <span data-tone={u.override ? "caution" : undefined}>
              {u.override ? "◆" : u.estimate ? "≈" : ""}
            </span>
            <span className="font-mono">{fmt(net, 2)}</span>
          </button>
        </div>
        {open && children.map(row)}
        {open &&
          rooms.map((r) => (
            <div key={r.id}>
              <button
                className="ms-room"
                aria-pressed={room === r.id}
                onClick={() => {
                  pick(room === r.id ? "" : r.id);
                  d.select(u.tag);
                }}
              >
                <span>
                  {r.estimate ? "≈ " : ""}
                  {r.id}
                </span>
                <span>{r.supply} cfm</span>
              </button>
              {room === r.id && (
                <div className="ms-room font-mono">
                  SA {r.supply} · RA {r.ret} · EA {r.exhaust} · OA {r.oa}
                </div>
              )}
            </div>
          ))}
      </div>
    );
  }
  return (
    <aside data-ground="recess" className="ms-tree">
      <div className="ms-stack ms-pad">
        <div className="ms-line">
          <h3>Systems</h3>
          <span>
            {visible.length} / {p.units.length}
          </span>
          <Button label="Overrides" pressed={only} onPress={() => limit(!only)} />
        </div>
        <Input
          type="search"
          aria-label="Find equipment"
          value={query}
          onChange={(e) => filter(e.target.value)}
          placeholder="Find mark, model or room   /"
        />
        <div className="ms-line ms-label">
          <span>Mark / Space</span>
          <span>Net ×</span>
        </div>
      </div>
      <div className="ms-scroll" data-scroll="">
        {visible.length ? (
          p.units
            .filter((u) => !u.parent && (matches(u) || visible.some((c) => c.parent === u.tag)))
            .map(row)
        ) : (
          <>
            <Empty story="filter" exit="Clear the filters to see all marks">
              No matching equipment
            </Empty>
            <Button
              label="Clear filters"
              onPress={() => {
                filter("");
                limit(false);
              }}
            />
          </>
        )}
      </div>
      <div className="ms-pad">
        <span data-tone="caution">◆ Override</span>　≈ Allocated load · demo terminals
      </div>
    </aside>
  );
}

export function Sizing({ d }: { d: Desk }) {
  const { p } = d,
    u = getUnit(p, p.tag);
  const s = size(p, u);
  const plant = u.parent ? getUnit(p, u.parent) : u;
  const roll = size(p, plant);
  const set = u.override?.values;
  const rooms = zoneRooms(p, u.tag);
  return (
    <div className="ms-a">
      <Tree d={d} />
      <main className="ms-scroll ms-sheet" data-scroll="">
        <div className="ms-line">
          <div>
            <div className="ms-label">
              {scopeOf(u)}　/　{u.parent || "Central & standalone"}
            </div>
            <h2>
              {u.tag}　{u.name}
            </h2>
          </div>
          {u.override && (
            <span data-tone="caution">◆ {u.override.stale ? "Stale override" : "Override"}</span>
          )}
          <Fan size={24} />
        </div>
        <Equipment key={u.tag} d={d} u={u} />
        <div className="ms-line ms-note">
          <span>Outdoor {set?.odt ?? p.odt}°F</span>
          <span>
            Indoor {set?.db ?? p.db} / {set?.wb ?? p.wb}°F
          </span>
          <span>
            Heat {p.heatWb ?? p.heatDb}°F {p.austin ? "WB" : "DB"} → {set?.winter ?? p.winter}°F
          </span>
        </div>
        <Gauges d={d} u={u} />
        {isZone(u) && (
          <section className="ms-stack">
            <div className="ms-line">
              <h3>Party load</h3>
              <span>
                {u.people} guests · +{fmt(p.partySens * u.people)} sensible
              </span>
            </div>
            <Slider
              label="Guest count"
              min={0}
              max={Math.max(40, u.people)}
              value={u.people}
              onValueChange={(people) => d.update(u, { people })}
            />
          </section>
        )}
        <section>
          <div className="ms-line">
            <h3>{s.children.length ? "Connected equipment" : "Airflow · CFM"}</h3>
            {s.estimate && <span data-tone="caution">Includes allocations</span>}
          </div>
          {s.children.length ? (
            s.children.map((c) => (
              <Line
                key={c.tag}
                label={
                  <Button
                    kind="quiet"
                    label={c.tag + " · " + c.name}
                    onPress={() => d.select(c.tag)}
                  />
                }
              >
                {fmt(c.rating.net * c.qty)} net cap
              </Line>
            ))
          ) : (
            <>
              <Line label="Manual J design">{fmt(s.l.cfm || NaN)}</Line>
              <Line label="Fan selection">{fmt(u.rating.fan * u.qty || NaN)}</Line>
              <Line label="Supply · RHVAC grouping · demo">
                {rooms.length ? fmt(sum(rooms, (r) => r.supply)) : "—"}
              </Line>
            </>
          )}
        </section>
      </main>
      <aside className="ms-scroll ms-sheet" data-ground="artifact" data-scroll="">
        <div className="ms-line">
          <h3>System impact</h3>
          <Network size={16} />
        </div>
        {roll.children.length > 0 ? (
          <section className="ms-stack">
            <div className="ms-line">
              <Button label={plant.tag} onPress={() => d.select(plant.tag)} />
              <span>
                {plant.qty} × {plant.rating.model}
              </span>
            </div>
            <Line label="Children">{roll.children.length}</Line>
            <Line label="Net load · Btu/h">{fmt(roll.l.net)}</Line>
            <Line label="Heating load">{fmt(roll.l.heat)}</Line>
            <Line label="Connected net capacity">
              {fmt(sum(roll.children, (c) => c.rating.net * c.qty))}
            </Line>
            {p.austin && <Line label="Nominal connection">{fmt(roll.connected, 2)}</Line>}
            <Line label="Heat capacity ÷ load">{fmt(roll.gauges[2].value, 2)}</Line>
            {roll.estimate && (
              <span className="ms-muted">Rollup includes estimated child loads</span>
            )}
          </section>
        ) : (
          <Line label={u.rating.model}>× {u.qty}</Line>
        )}
        <Audit d={d} key={u.tag} u={u} />
        <section>
          <h3>Decision history</h3>
          {p.history.length ? (
            p.history.map((n, i) => (
              <div className="ms-note" key={i}>
                {n}
              </div>
            ))
          ) : (
            <div className="ms-muted">Project seed · no local decisions</div>
          )}
        </section>
      </aside>
    </div>
  );
}
