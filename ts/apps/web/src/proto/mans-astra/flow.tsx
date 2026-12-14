import { useState } from "react";
import { Button, Input, ValueDiff } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import { ArrowRight, FileText } from "lucide-react";
import { boilers, isZone, scopeOf, sum, type Project } from "./fixtures";
import {
  demand,
  fmt,
  getUnit,
  plus,
  ratio,
  size,
  ventilation,
  zoneRooms,
  type Desk,
} from "./domain";
import { Equipment, Gauges, Line, Meter, NumberField, Pick, ZonePick } from "./controls";
import { Paste } from "./reconcile";

type NumericKey = { [K in keyof Project]: Project[K] extends number ? K : never }[keyof Project];
function Fields({ d, items }: { d: Desk; items: [NumericKey, string, number?, number?][] }) {
  return (
    <div className="ms-fields">
      {items.map(([k, name, min = 0, step = 1]) => (
        <NumberField
          key={k}
          name={name}
          n={d.p[k]}
          set={(n) => d.edit({ [k]: n })}
          min={min}
          step={step}
        />
      ))}
    </div>
  );
}
function Conditions({ d }: { d: Desk }) {
  const { p } = d,
    s = p.scopes.find((s) => s.name === p.scope)!;
  return (
    <>
      <h2>Design conditions</h2>
      <div className="ms-fields">
        <div className="ms-field">
          Station
          <Input
            aria-label="Station"
            value={p.station}
            onChange={(e) => d.edit({ station: e.target.value })}
          />
        </div>
        <div className="ms-field">
          Climate zone
          <Input
            aria-label="Climate zone"
            value={p.climate}
            onChange={(e) => d.edit({ climate: e.target.value })}
          />
        </div>
      </div>
      <Fields
        d={d}
        items={[
          ["odt", "Cool ODT °F", -60, 0.1],
          ["db", "Indoor DB °F", 0, 0.1],
          ["wb", "Indoor WB °F", 0, 0.1],
          ["heatDb", "Heat ODT DB °F", -60, 0.1],
          ["winter", "Heat IDT °F", 0, 0.1],
        ]}
      />
      {p.heatWb !== null && (
        <NumberField
          name="Heat ODT WB °F"
          n={p.heatWb}
          min={-60}
          step={0.1}
          set={(heatWb) => d.edit({ heatWb })}
        />
      )}
      <h3>{s.name} · envelope</h3>
      <div className="ms-fields">
        {(["area", "volume", "ach", "beds"] as const).map((k, i) => (
          <NumberField
            key={k}
            name={["Area sf", "Volume ft³", "ACH50", "Bedrooms"][i]}
            n={s[k]}
            step={k === "ach" ? 0.1 : 1}
            set={(n) =>
              d.edit({ scopes: p.scopes.map((item) => (item === s ? { ...s, [k]: n } : item)) })
            }
          />
        ))}
      </div>
      <h3>Firm assumptions</h3>
      <Fields
        d={d}
        items={[
          ["partySens", "Sensible / guest"],
          ["partyNet", "Net / guest"],
          ["conversion", "Btu/h per kW", 1],
          ["threshold", "Strip deficit Btu/h"],
          ["low", "Ratio floor", 0, 0.01],
          ["high", "Ratio ceiling", 0, 0.01],
        ]}
      />
      {p.high <= p.low && <div data-tone="alarm">Ceiling must exceed floor</div>}
      <p className="ms-note">
        Load Preview omits weather. Confirm the RHVAC design point separately.
      </p>
    </>
  );
}

function Plant({ d }: { d: Desk }) {
  const { p } = d,
    u = getUnit(p, p.zone),
    parent = getUnit(p, u.parent);
  const roll = size(p, parent);
  const b = p.units.find((c) => c.tag === "B-1-2");
  return (
    <>
      <div className="ms-line">
        <h2>{p.austin ? "Multi-head selection" : "Plant scenarios"}</h2>
        <ZonePick desk={d} />
      </div>
      {b ? (
        <>
          <div className="ms-line">
            <h3>Snowmelt · {b.tag}</h3>
            <span data-tone="caution">
              {fmt(demand(b).heat || NaN)} Btu/h · {b.override ? "override" : "no basis"}
            </span>
          </div>
          <div className="ms-scenarios">
            <div className="ms-label">Boilers</div>
            {[1, 2, 3, 4].map((n) => (
              <span key={n}>{n} ×</span>
            ))}
            {boilers.map((r) => (
              <div className="ms-contents" key={r.model}>
                <div>
                  {r.model}
                  <div className="ms-muted">{fmt(r.heat)} each</div>
                </div>
                {[1, 2, 3, 4].map((qty) => {
                  const v = ratio(r.heat * qty, demand(b).heat);
                  return (
                    <button
                      key={qty}
                      aria-label={r.model + " × " + qty}
                      aria-pressed={b.rating.model === r.model && b.qty === qty}
                      onClick={() =>
                        d.update(
                          b,
                          { qty, rating: r, manual: false },
                          qty + " × " + r.model + " snowmelt",
                        )
                      }
                    >
                      <span data-tone={!Number.isFinite(v) ? undefined : v < 1 ? "alarm" : "done"}>
                        {fmt(v, 2)}×
                      </span>
                      <Meter value={v} max={1.6} low={1} high={1.25} />
                      <span>{fmt(qty * r.heat)}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          <div className="ms-line">
            <NumberField
              name="NDW180 count"
              min={1}
              n={parent.qty}
              set={(qty) => d.update(parent, { qty })}
            />
            <div className="ms-grow">
              <Line label="WWHP + boiler heating · Btu/h">
                {fmt(roll.cap.heat + b.rating.heat * b.qty)}
              </Line>
              <Line label="Combined peak ratio">
                {b.override
                  ? fmt((roll.cap.heat + b.rating.heat * b.qty) / (roll.l.heat + demand(b).heat), 2)
                  : "—"}
              </Line>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="ms-line">
            {p.units
              .filter((c) => !c.parent)
              .map((c) => (
                <Button
                  label={c.tag}
                  key={c.tag}
                  pressed={parent.tag === c.tag}
                  onPress={() => d.select(size(p, c).children[0].tag)}
                />
              ))}
          </div>
          <Line label={parent.rating.model + " · nominal connection"}>
            {fmt(roll.connected, 2)}
          </Line>
          {roll.children.map((c) => (
            <Line
              key={c.tag}
              label={
                <Button
                  label={c.tag + " · " + c.name}
                  pressed={u.tag === c.tag}
                  onPress={() => d.select(c.tag)}
                />
              }
            >
              {fmt(c.rating.nominal * c.qty)} nominal
            </Line>
          ))}
        </>
      )}
      <h3>
        {u.tag} · {u.name}
      </h3>
      <Equipment d={d} key={u.tag} u={u} />
      <Gauges d={d} u={u} />
    </>
  );
}

function Vent({ d }: { d: Desk }) {
  const { p } = d,
    v = ventilation(p);
  const [space, choose] = useState("Cleremont bar");
  const room = p.rooms.find((r) => r.id === space);
  const zoneAir = room ? (room.load.area * p.areaRate + p.barPeople * p.personRate) / p.ez : v.bar;
  const proposed = room?.oa ?? p.barFlow;
  return (
    <>
      <div className="ms-line">
        <h2>Outdoor air</h2>
        <Pick
          name="Ventilation strategy"
          value={p.ventMode}
          choices={["Balanced ERV", "Balanced HRV", "Continuous exhaust", "Intermittent"]}
          set={(ventMode) => d.edit({ ventMode })}
        />
      </div>
      <div className="ms-line">
        <span>Dwelling · ventilation worksheet basis</span>
        <Button
          label="Use Main House area & beds"
          onPress={() => d.edit({ ventArea: p.scopes[0].area, ventBeds: p.scopes[0].beds })}
        />
      </div>
      <Fields
        d={d}
        items={[
          ["ventArea", "Floor area sf", 1],
          ["ventBeds", "Bedrooms"],
          ["occupants", "People"],
          ["delivered", "System 1 CFM"],
          ["latent", "Latent gain Btu/h"],
        ]}
      />
      {p.austin && (
        <span className="ms-note">
          Osuri schedule · 7,605 sf and six people · six bedrooms assumed for the 150 CFM row
        </span>
      )}
      <Slider
        label="System 1 flow"
        min={0}
        max={Math.max(800, p.delivered)}
        step={5}
        value={p.delivered}
        onValueChange={(delivered) => d.edit({ delivered })}
      />
      <Line label="2021 IRC M1505.4.3 · continuous">{fmt(v.irc)} CFM</Line>
      <Line label="ASHRAE 62.2-2016 · 7.5P + 0.03A">{fmt(v.ash, 2)} CFM</Line>
      <Line
        label={p.ventMode === "Intermittent" ? "Intermittent · 2×" : "Continuous · governing rate"}
      >
        {fmt(v.required, 2)} CFM
      </Line>
      <Line label="System 1 margin">
        <span data-tone={p.delivered >= v.required ? "done" : "alarm"}>
          {fmt(p.delivered - v.required, 2)} CFM
        </span>
      </Line>
      <Line label="RHVAC · misc. return latent credit">{fmt(-0.5 * p.latent, 1)} Btu/h</Line>
      <div className="ms-line">
        <h3>ASHRAE 62.1 · space scenario</h3>
        <Pick
          name="Commercial space"
          value={space}
          choices={["Cleremont bar", ...p.rooms.map((r) => r.id)]}
          set={choose}
        />
      </div>
      {room && (
        <Line label="RHVAC area · check occupancy and rates">{fmt(room.load.area || NaN)} sf</Line>
      )}
      <Fields
        d={d}
        items={[
          ...(!room ? [["barArea", "Area sf"] as [NumericKey, string]] : []),
          ["barPeople", "Occupants"],
          ["personRate", "CFM/person", 0, 0.1],
          ["areaRate", "CFM/sf", 0, 0.01],
          ["ez", "Effectiveness", 0.01, 0.1],
          ...(!room ? [["barFlow", "Bar OA CFM"] as [NumericKey, string]] : []),
        ]}
      />
      {room && (
        <NumberField name="Space OA CFM" n={room.oa} set={(oa) => d.terminal(room, { oa })} />
      )}
      <Line label="(Rp × people + Ra × area) ÷ Ez">
        <span
          data-tone={room && !room.load.area ? "caution" : zoneAir > proposed ? "alarm" : "done"}
        >
          {room && !room.load.area
            ? "Missing room area"
            : fmt(zoneAir, 2) + " required / " + proposed + " CFM"}
        </span>
      </Line>
      <h3>Specialty loads · scenarios</h3>
      <Fields
        d={d}
        items={[
          ["sauna", "Sauna kW", 0, 0.1],
          ["maxTemp", "A/V limit °F"],
          p.solveCfm ? ["avHeat", "A/V Btu/h"] : ["closetCfm", "A/V CFM"],
        ]}
      />
      <Line label="Sauna · 15% to space">{fmt(v.sauna, 1)} Btu/h</Line>
      <div className="ms-line">
        <Button
          label={p.solveCfm ? "Solve heat" : "Solve CFM"}
          onPress={() => d.edit({ solveCfm: !p.solveCfm })}
        />
        <span>A/V · 1.08 × CFM × ΔT · room {p.db}°F</span>
        <span className="font-mono">
          {Number.isFinite(v.av)
            ? fmt(v.av, 1) + (p.solveCfm ? " CFM" : " Btu/h")
            : "Increase temperature limit"}
        </span>
      </div>
    </>
  );
}
function Preview({ d }: { d: Desk }) {
  const { p } = d,
    u = getUnit(p, p.tag),
    s = size(p, u);
  const rooms = zoneRooms(p, u.tag);
  return (
    <>
      <div className="ms-line">
        <h2>Revit parameter preview</h2>
        <Pick
          name="Preview Mark"
          value={u.tag}
          choices={p.units.map((u) => u.tag)}
          set={d.select}
        />
      </div>
      <div className="ms-note">Proposed instance values · simulated document · no writes</div>
      <Line label="Mark · PE_Parent">
        {u.tag} · {u.parent || "—"}
      </Line>
      <Line label="Type">
        <ValueDiff from={u.original} to={u.rating.model} />
      </Line>
      {s.gauges.map((g, i) => (
        <Line
          key={g.name}
          label={"PE_" + ["Sensible", "Net", "Heat", "Party"][i] + " · Load / Cap / Ratio"}
        >
          {fmt(g.load || NaN)} / {fmt(g.cap || NaN)} / {fmt(g.value, 2)}
        </Line>
      ))}
      <Line label="PE_Auxiliary_kW">{u.parent ? s.strips : "—"}</Line>
      {u.override && (
        <span data-tone="caution">
          {u.override.stale ? "Stale · " : ""}
          {u.override.reason}
        </span>
      )}
      {rooms.map((r) => (
        <section key={r.id}>
          <h3>{r.id}</h3>
          {r.zone !== r.system && (
            <div data-tone="alarm">
              Resolve Zone {r.zone} ↔ {r.system}
            </div>
          )}
          <Line label="Space.DesignCoolingLoad">{fmt(r.load.net)} Btu/h</Line>
          <Line label="Space.DesignHeatingLoad">{fmt(r.load.heat)} Btu/h</Line>
          <Line label="Space.DesignSupplyAirflow">{r.load.cfm} CFM</Line>
          <Line label="Actual supply · read only">
            {r.supply} CFM · Δ {plus(r.supply - r.load.cfm)}
          </Line>
        </section>
      ))}
    </>
  );
}
function Basis({ d }: { d: Desk }) {
  const { p } = d,
    s = p.scopes.find((c) => c.name === p.scope)!;
  const units = p.units.filter((c) => isZone(c) && scopeOf(c) === p.scope);
  const v = ventilation(p);
  const o = units.length === 1 ? units[0].override?.values : undefined;
  return (
    <aside className="ms-scroll ms-sheet" data-ground="artifact" data-scroll="">
      <div className="ms-line">
        <h3>
          <FileText size={16} /> Basis of Design
        </h3>
        <Pick
          name="BoD scope"
          value={s.name}
          choices={p.scopes.map((s) => s.name)}
          set={(scope) => d.edit({ scope })}
        />
      </div>
      <section className="ms-paper" data-ground="page">
        <div className="ms-label">Mechanical　/　{p.austin ? "Osuri" : "Chadds Ford"}</div>
        <h2>{s.name}</h2>
        <Line label="Weather station">
          {p.station} · {p.climate}
        </Line>
        <Line label="Cooling DB → DB/WB">
          {o?.odt ?? p.odt} → {o?.db ?? p.db}/{o?.wb ?? p.wb}°F
        </Line>
        <Line label="Heating DB → IDT">
          {p.heatDb} → {p.winter}°F
        </Line>
        <Line label="Area / bedrooms">
          {fmt(s.area || NaN)} sf / {s.beds}
        </Line>
        <Line label="Volume">{fmt(s.volume || NaN)} ft³</Line>
        <Line label="Envelope · ACH50">{s.ach || "—"}</Line>
        <Line label="CFM50">{fmt((s.volume * s.ach) / 60 || NaN)}</Line>
        <h4>Air systems · {units.length} in scope</h4>
        {units.length > 0 ? (
          <>
            <Line label="Net load">{fmt(sum(units, (u) => demand(u).net))} Btu/h</Line>
            <Line label="Heating load">{fmt(sum(units, (u) => demand(u).heat))} Btu/h</Line>
            <Line label="Net capacity">{fmt(sum(units, (u) => u.qty * u.rating.net))} Btu/h</Line>
            <Line label="Selected fans">{fmt(sum(units, (u) => u.qty * u.rating.fan))} CFM</Line>
          </>
        ) : (
          <span>No linked equipment</span>
        )}
        {units.some((u) => u.estimate) && <p data-tone="caution">Includes allocated loads</p>}
        {s.name === "Main House" && (
          <>
            <h4>{p.ventMode} · whole dwelling</h4>
            <Line label={"Required · " + fmt(p.ventArea) + " sf"}>{fmt(v.required, 2)} CFM</Line>
            <Line label="System 1">{p.delivered} CFM</Line>
            <Line label="Sauna · scenario">{fmt(v.sauna)} Btu/h</Line>
          </>
        )}
        {s.name === "A/V Closet" && (
          <Line label="A/V scenario">
            {fmt(v.av, 1)} {p.solveCfm ? "CFM" : "Btu/h"}
          </Line>
        )}
      </section>
      <div className="ms-muted">
        Fixture calculation · verify design points, room bindings and local code before issue.
      </div>
    </aside>
  );
}
const steps = ["Conditions", "Import & diff", "Selection", "Ventilation", "Revit preview"];
export function Flow({ d }: { d: Desk }) {
  const [step, go] = useState(2);
  return (
    <div className="ms-c">
      <nav data-ground="recess">
        {steps.map((s, i) => (
          <button key={s} aria-pressed={step === i} onClick={() => go(i)}>
            <span className="font-mono">0{i + 1}</span> {s} {i < 4 && <ArrowRight size={14} />}
          </button>
        ))}
      </nav>
      <div className="ms-c-body">
        <main className="ms-sheet ms-scroll" key={step + "-" + d.p.austin} data-scroll="">
          {step === 0 ? (
            <Conditions d={d} />
          ) : step === 1 ? (
            <>
              <div className="ms-line">
                <h2>RHVAC import</h2>
                <ZonePick desk={d} />
              </div>
              <Paste key={d.p.zone} d={d} />
            </>
          ) : step === 2 ? (
            <Plant d={d} />
          ) : step === 3 ? (
            <Vent d={d} />
          ) : (
            <Preview d={d} />
          )}
        </main>
        <Basis d={d} />
      </div>
    </div>
  );
}
