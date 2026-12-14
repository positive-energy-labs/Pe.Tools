import { Input, Button } from "@pe/ui/write";
import { useState, type ReactNode } from "react";
import { catalog, isZone, type Unit } from "./fixtures";
import { fmt, size, type Desk } from "./domain";

export function NumberField({
  name,
  n,
  set,
  min = 0,
  step = 1,
}: {
  name: string;
  n: number;
  set: (n: number) => void;
  min?: number;
  step?: number;
}) {
  const [draft, write] = useState<string>();
  return (
    <div className="ms-field">
      <span>{name}</span>
      <Input
        type="number"
        aria-label={name}
        value={draft ?? n}
        onBlur={() => write(undefined)}
        min={min}
        step={step}
        onChange={(e) => {
          write(e.target.value);
          const x = e.target.valueAsNumber;
          if (Number.isFinite(x) && x >= min) set(step === 1 ? Math.round(x) : x);
        }}
      />
    </div>
  );
}
export function Pick({
  name,
  value,
  choices,
  set,
}: {
  name: string;
  value: string;
  choices: string[];
  set: (s: string) => void;
}) {
  return (
    <select data-control aria-label={name} value={value} onChange={(e) => set(e.target.value)}>
      {choices.map((c) => (
        <option key={c}>{c}</option>
      ))}
    </select>
  );
}
export function ZonePick({ desk: d }: { desk: Desk }) {
  return (
    <Pick
      name="Air system"
      value={d.p.zone}
      choices={d.p.units.filter(isZone).map((u) => u.tag)}
      set={d.select}
    />
  );
}
export function Equipment({ d, u }: { d: Desk; u: Unit }) {
  const options = catalog(u);
  const [manual, setManual] = useState(false);
  const r = u.rating;
  const swapped = r.model !== u.original;
  const db = u.override?.values.db ?? d.p.db,
    wb = u.override?.values.wb ?? d.p.wb;
  const wrongPoint =
    d.p.austin &&
    (d.p.odt !== 100.3 ||
      d.p.heatWb !== 21.8 ||
      d.p.winter !== 70 ||
      db !== (u.tag === "IU-3A" ? 70 : 74) ||
      wb !== (u.tag === "IU-3A" ? 59 : 61.6));
  return (
    <div className="ms-stack">
      <div className="ms-line">
        <div className="ms-grow ms-field">
          <span>Model · {u.manual ? "manual" : r.origin}</span>
          <Pick
            name="Equipment model"
            choices={options.map((o) => o.model)}
            value={r.model}
            set={(model) =>
              d.update(
                u,
                { rating: options.find((o) => o.model === model)!, manual: false },
                u.tag + " selected " + model,
              )
            }
          />
        </div>
        <NumberField name="Qty" min={1} n={u.qty} set={(qty) => d.update(u, { qty })} />
        {isZone(u) && (
          <NumberField name="Party people" n={u.people} set={(people) => d.update(u, { people })} />
        )}
      </div>
      <div className="ms-line">
        <Button
          kind="quiet"
          label="Enter capacities"
          pressed={manual}
          onPress={() => setManual(!manual)}
        />
        {u.manual && (
          <Button
            label="Restore rating"
            onPress={() =>
              d.update(u, { rating: options.find((o) => o.model === r.model)!, manual: false })
            }
          />
        )}
        {d.p.austin && (swapped || wrongPoint) && (
          <span data-tone="caution">Scenario only · rerun DSB at these conditions</span>
        )}
      </div>
      {manual && (
        <div className="ms-fields">
          {(["sens", "net", "heat", "fan"] as const).map((k) => (
            <NumberField
              key={k}
              name={k === "fan" ? "Fan CFM" : k + " Btu/h"}
              n={r[k]}
              step={0.1}
              set={(v) => d.update(u, { rating: { ...r, [k]: v }, manual: true })}
            />
          ))}
        </div>
      )}
    </div>
  );
}
export function Line({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="ms-fact">
      <span>{label}</span>
      <span className="font-mono">{children}</span>
    </div>
  );
}
export function Meter({
  value,
  max = 2,
  low,
  high,
}: {
  value: number;
  max?: number;
  low: number;
  high: number;
}) {
  const pct = (n: number) => Math.max(0, Math.min(100, (n * 100) / max)) + "%";
  return (
    <div className="ms-meter" aria-hidden="true">
      <div style={{ left: pct(low), width: pct(Math.min(max, high) - low) }} />
      {Number.isFinite(value) && (
        <i style={{ left: "clamp(4px, " + pct(value) + ", calc(100% - 4px))" }} />
      )}
      {value > max && <span>›</span>}
    </div>
  );
}
export function Gauges({ d, u }: { d: Desk; u: Unit }) {
  const { low, high } = d.p;
  const s = size(d.p, u);
  return (
    <section>
      <div className="ms-line">
        <h3>Capacity ÷ load</h3>
        <span className="ms-end">
          Firm band {fmt(low, 2)} – {fmt(high, 2)} · review above 1.25
        </span>
      </div>
      <div className="ms-gauge ms-label">
        <span>Btu/h</span>
        <span>Load</span>
        <span>Capacity</span>
        <span>Ratio</span>
        <div className="ms-line">
          <span>0</span>
          <span>1</span>
          <span>2×</span>
        </div>
      </div>
      {s.gauges.map(({ name, cap, load, value }) => (
        <div className="ms-gauge" key={name}>
          <span>{name}</span>
          <span>{fmt(load || NaN)}</span>
          <span>{fmt(cap || NaN)}</span>
          <span data-tone={value < low ? "alarm" : value > high ? "caution" : undefined}>
            {fmt(value, 2)}
          </span>
          {Number.isFinite(value) ? (
            <Meter value={value} low={low} high={high} />
          ) : (
            <span className="ms-muted">{name === "Party" ? "No guests" : "No pair"}</span>
          )}
        </div>
      ))}
      <div className="ms-line ms-note">
        <span>
          Latent → sensible <b>{fmt(s.correction)} Btu/h</b>
        </span>
        <span>
          Auxiliary{" "}
          <b data-tone={s.strips ? "alarm" : undefined}>{u.parent ? s.strips + " kW" : "n/a"}</b>
        </span>
        {u.people > 0 && (
          <span>
            Party net <b>{fmt(s.partyNet)} Btu/h</b>
          </span>
        )}
      </div>
    </section>
  );
}
