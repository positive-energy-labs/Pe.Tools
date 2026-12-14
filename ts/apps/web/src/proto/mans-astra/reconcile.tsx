import { useState } from "react";
import { Button, Textarea, Input } from "@pe/ui/write";
import { ArrowRightLeft, ClipboardPaste, Wind, Boxes } from "lucide-react";
import {
  applyImport,
  balance,
  fmt,
  getUnit,
  parse,
  plus,
  serialize,
  zoneRooms,
  type Desk,
} from "./domain";
import { isZone, sum, type Room } from "./fixtures";
import { Line, Pick, ZonePick } from "./controls";

export function Paste({ d }: { d: Desk }) {
  const { p } = d,
    u = getUnit(p, p.zone);
  const sample = serialize(p, u);
  const [text, set] = useState(sample);
  const diff = parse(p, text);
  const problems = [...diff.errors, ...diff.issues, ...diff.changes];
  const revised = () =>
    set(
      sample
        .split("\n")
        .map((s, i) => {
          const a = s.split("\t");
          if (i === 1) {
            a[7] = String(u.load.net + 500);
            a[6] = String(u.load.lat + 500);
            a[11] = String(u.load.cfm + 40);
          }
          return a.join("\t");
        })
        .join("\n"),
    );
  return (
    <div className="ms-stack ms-paste">
      <div className="ms-line">
        <span>Load Preview · TSV</span>
        <Button label="Try revision" onPress={revised} />
        <Button label="Current" kind="quiet" onPress={() => set(sample)} />
      </div>
      <Textarea
        spellCheck={false}
        aria-label="RHVAC paste"
        value={text}
        onChange={(e) => set(e.target.value)}
      />
      <div className="ms-line">
        <span>
          {diff.systems.size} {diff.systems.size === 1 ? "system" : "systems"} · {diff.rooms.size}{" "}
          spaces
        </span>
        <Button
          label="Import matched"
          kind="commit"
          refusal={
            diff.errors.length || !diff.systems.size
              ? "Fix the paste or include a known equipment Mark"
              : null
          }
          onPress={() =>
            d.edit(
              applyImport(p, diff),
              "Import " + (p.revision + 1) + " · " + (diff.changes.join(", ") || "loads unchanged"),
            )
          }
        />
      </div>
      {problems.length ? (
        problems.map((s, i) => (
          <div key={i} data-tone={diff.errors.includes(s) ? "alarm" : "caution"}>
            {s}
          </div>
        ))
      ) : (
        <span className="ms-muted">No changes in matched rows</span>
      )}
      {diff.absent.length > 0 && (
        <details>
          <summary>{diff.absent.length} marks outside paste · retained</summary>
          {diff.absent.join(", ")}
        </details>
      )}
      <div className="ms-muted">
        Revision {p.revision} · {p.history[0] ?? "project excerpt"}
      </div>
    </div>
  );
}
function FlowBar({ n, max }: { n: number; max: number }) {
  return (
    <div className="ms-bar">
      <i style={{ width: Math.min(100, (n * 100) / max) + "%" }} />
    </div>
  );
}
export function FlowSummary({ d, proposal = false }: { d: Desk; proposal?: boolean }) {
  const u = getUnit(d.p, d.p.zone);
  const placed = d.p.rooms.filter((r) => r.zone === u.tag);
  const rooms = proposal ? placed : zoneRooms(d.p, u.tag);
  const fan = u.rating.fan * u.qty,
    actual = sum(rooms, (r) => r.supply),
    design = u.load.cfm;
  const max = Math.max(fan, actual, design, 1);
  return (
    <div className="ms-stack">
      {[design, fan, actual].map((n, i) => (
        <div key={i}>
          <Line
            label={
              ["RHVAC", "Selected fan", proposal ? "Proposed supply" : "Supply · RHVAC group"][i]
            }
          >
            {fmt(n)} cfm
          </Line>
          <FlowBar n={n} max={max} />
        </div>
      ))}
      <div data-tone={fan !== design ? "alarm" : "done"}>
        {fan !== design ? "Update ManJ Airflows · " + plus(fan - design) : "Fan matches Manual J"}
      </div>
      {(!proposal && placed.some((r) => r.system !== r.zone)) ||
      (!proposal && rooms.some((r) => r.system !== r.zone)) ? (
        <Line label="Revit zone · demo">
          <span data-tone="caution">{fmt(sum(placed, (r) => r.supply))} cfm</span>
        </Line>
      ) : null}
      <Line label="Supply − fan">{plus(actual - fan)} cfm</Line>
      <Line label="Room residual">{plus(sum(rooms, balance))} cfm</Line>
    </div>
  );
}
function Neutral({ r }: { r: Room }) {
  const v = balance(r);
  return (
    <div className="ms-neutral" data-tone={v ? "alarm" : "done"}>
      <span>{plus(v)}</span>
      <div>
        <i
          style={{
            left: v < 0 ? undefined : "50%",
            right: v < 0 ? "50%" : undefined,
            width: Math.min(50, Math.abs(v)) + "%",
          }}
        />
      </div>
    </div>
  );
}
function Balancer({ d }: { d: Desk }) {
  const rooms = zoneRooms(d.p, d.p.zone);
  const [issuesOnly, set] = useState(false);
  const visible = issuesOnly
    ? rooms.filter((r) => r.zone !== r.system || balance(r) || r.supply !== r.load.cfm)
    : rooms;
  const names = {
    supply: "Supply",
    ret: "Return",
    oa: "Outdoor",
    exhaust: "Exhaust",
    transfer: "Transfer",
  };
  return (
    <section className="ms-sheet ms-scroll" data-scroll="">
      <div className="ms-line">
        <h2>Terminal balance</h2>
        <span>Supply + outdoor + transfer − return − exhaust · CFM</span>
        <Button pressed={issuesOnly} label="Differences only" onPress={() => set(!issuesOnly)} />
        <Button
          label="Match room design"
          onPress={() =>
            d.edit(
              {
                rooms: d.p.rooms.map((r) => (rooms.includes(r) ? { ...r, supply: r.load.cfm } : r)),
              },
              d.p.zone + " · proposed supply from RHVAC",
            )
          }
        />
      </div>
      <div className="ms-balance ms-label">
        {["Space", "Manual J", "CFM/sf", "Btu/h/sf", ...Object.values(names), "Residual", ""].map(
          (s) => (
            <span key={s}>{s}</span>
          ),
        )}
      </div>
      {visible.map((r) => (
        <div className="ms-balance" key={r.id}>
          <span>
            {r.estimate ? "≈ " : ""}
            {r.id}
            {r.zone !== r.system && <span data-tone="alarm"> ↔ {r.zone}</span>}
          </span>
          <span>{r.load.cfm}</span>
          <span>{fmt(r.supply / r.load.area, 2)}</span>
          <span>{fmt(r.load.net / r.load.area, 1)}</span>
          {(Object.keys(names) as (keyof typeof names)[]).map((k) => (
            <Input
              key={k}
              aria-label={names[k] + " " + r.id}
              type="number"
              value={r[k]}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (k === "transfer" || n >= 0) d.terminal(r, { [k]: n });
              }}
            />
          ))}
          <Neutral r={r} />
          <Button
            label="Neutralize"
            onPress={() => d.terminal(r, { transfer: r.transfer - balance(r) })}
          />
        </div>
      ))}
      {!visible.length && (
        <div>
          {issuesOnly
            ? "No differences · clear the filter to see every room"
            : "No rooms imported for this system"}
        </div>
      )}
      <div className="ms-line ms-note">
        <span>≈ Allocated room · terminals are simulated · positive transfer enters the room</span>
        <span>Unpaired transfer {plus(sum(rooms, (r) => r.transfer))} CFM</span>
      </div>
    </section>
  );
}
export function Reconcile({ d }: { d: Desk }) {
  const { p } = d,
    u = getUnit(p, p.zone),
    rooms = zoneRooms(p, u.tag);
  const choices = p.units.filter(isZone);
  return (
    <div className="ms-b">
      <div className="ms-line ms-pad" data-ground="recess">
        <h2>Source reconciliation</h2>
        <ZonePick desk={d} />
        <span>{u.name}</span>
        <div className="ms-line ms-end">
          {choices
            .filter((c) => c.load.cfm !== c.rating.fan * c.qty)
            .slice(0, 4)
            .map((c) => (
              <Button key={c.tag} label={c.tag + " · fan Δ"} onPress={() => d.select(c.tag)} />
            ))}
        </div>
      </div>
      <div className="ms-truths">
        <section className="ms-scroll ms-pad ms-stack" data-ground="artifact" data-scroll="">
          <h3>
            <Boxes size={16} /> Revit · demo
          </h3>
          <Line label="Parent">{u.parent}</Line>
          <Line label="Mark">{u.tag}</Line>
          <Line label="Placed type">{u.original}</Line>
          <div className="ms-label">Space → zone</div>
          {rooms.map((r) => (
            <div key={r.id} className="ms-line">
              <span data-tone={r.zone !== u.tag ? "alarm" : undefined}>{r.id}</span>
              <Pick
                name={"Zone " + r.id}
                choices={choices.map((c) => c.tag)}
                value={r.zone}
                set={(zone) => d.terminal(r, { zone })}
              />
            </div>
          ))}
        </section>
        <section className="ms-scroll ms-pad ms-stack" data-scroll="">
          <h3>
            <ClipboardPaste size={16} /> RHVAC · Manual J
          </h3>
          <Paste key={u.tag} d={d} />
        </section>
        <section className="ms-scroll ms-pad ms-stack" data-ground="artifact" data-scroll="">
          <h3>
            <ArrowRightLeft size={16} /> {p.austin ? "DSB" : "Catalog"} · selection
          </h3>
          <div className="font-mono">{u.rating.model}</div>
          <span>
            {u.manual ? "Manual" : u.rating.origin} · {u.qty} selected
          </span>
          {(["sens", "net", "heat"] as const).map((k) => (
            <Line key={k} label={k + " Btu/h"}>
              {fmt(u.rating[k] * u.qty, 1)}
            </Line>
          ))}
          <Line label="Design fan">{fmt(u.rating.fan * u.qty)} CFM</Line>
          {u.rating.model !== u.original && <div data-tone="caution">Type differs from Revit</div>}
          {u.override && (
            <span data-tone="caution">
              {u.override.stale ? "Stale override · " : "Override · "}
              {u.override.reason}
            </span>
          )}
          <div className="ms-label">Proposed fan · CFM each</div>
          <Input
            aria-label="Proposed fan"
            type="number"
            value={u.rating.fan}
            onChange={(e) =>
              d.update(u, {
                rating: { ...u.rating, fan: Math.max(0, Number(e.target.value)) },
                manual: true,
              })
            }
          />
        </section>
        <section className="ms-scroll ms-pad ms-stack" data-scroll="">
          <h3>
            <Wind size={16} /> Air terminals
          </h3>
          <FlowSummary d={d} />
        </section>
      </div>
      <Balancer d={d} />
    </div>
  );
}
