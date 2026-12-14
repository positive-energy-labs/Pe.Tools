import { Button } from "@pe/ui/write";
import { useState } from "react";
import { ShieldAlert, Move3d, TriangleAlert } from "lucide-react";
import { clash, clear, type Option, type Witness } from "./engine-client";
import { witnesses, distance } from "./geometry";
import { ms, WitnessRows } from "./proof";
import type { Reading, Replay } from "./replay";

function Profile({ option }: { option: Option }) {
  let station = 0;
  const points = option.polyline.map(([x, y, z], i) => {
    if (i) station += distance(option.polyline[i - 1], [x, y, z]);
    return [3 + (station * 74) / option.lengthFt, 23 - (z - 13.8) * 6];
  });
  return (
    <svg width="80" height="36" aria-label="Elevation profile" viewBox="0 0 80 36">
      <path d="M3 5H77M3 14H77M3 32H77" stroke="var(--line)" strokeDasharray="2 2" />
      <polyline
        points={points.map((p) => p.join(",")).join(" ")}
        stroke="#08776f"
        strokeWidth="2"
        fill="none"
      />
      {points.map(([x, y], i) => (
        <circle cx={x} cy={y} key={i} r="2" fill="#08776f" />
      ))}
    </svg>
  );
}
export function Steer({
  reading: r,
  replay,
  pick,
  reopen,
}: {
  reopen: () => void;
  reading: Reading;
  replay: Replay;
  pick: (w: Witness) => void;
}) {
  const [drawer, open] = useState(false);
  const reason = r.frozen ? "Re-solve first" : r.busy ? "Updating world" : null;
  return (
    <aside className="r2-rail">
      <section>
        <div className="r2-heading">
          <h2>Ranked paths</h2>
          <span className="caps">Elevation / ft</span>
        </div>
        {r.options.map((o, i) => (
          <Button
            key={i}
            data-route=""
            label={"Path " + (i + 1)}
            pressed={r.index === i && !r.custom}
            refusal={reason}
            onPress={() => replay.choose(i)}
          >
            <code>0{i + 1}</code>
            <span>
              Path {i + 1}
              <small>{o.polyline.length - 1} legs</small>
            </span>
            <Profile option={o} />
            <code>{o.lengthFt.toFixed(2)}′</code>
          </Button>
        ))}
        {r.custom && (
          <div className="r2-heading">
            <strong>Steered</strong>
            <Profile option={r.custom} />
            <code>{r.custom.lengthFt.toFixed(2)}′</code>
          </div>
        )}
        <p>
          {r.selected?.exactVerified
            ? "Verified against observed triangles"
            : "Sampled fixture boxes"}{" "}
          · uncertified
        </p>
      </section>
      <section>
        <div className="r2-heading">
          <h2>Waypoint</h2>
          <Move3d size={16} />
        </div>
        <div className="r2-coords">
          {r.point.map((v, i) => (
            <code key={i}>
              {"XYZ"[i]} {v.toFixed(2)}′
            </code>
          ))}
        </div>
        <div className="r2-row">
          <Button label="Clear Steer" refusal={reason} onPress={() => replay.move(clear)} />
          <Button
            label="Clash Probe · NO_ROUTE"
            refusal={reason}
            onPress={() => replay.move(clash)}
          />
        </div>
        {r.trial && (
          <>
            <strong data-tone="alarm">NO_ROUTE · direct trial {r.trial.status}</strong>
            <WitnessRows items={witnesses(r.trial.segments)} pick={pick} />
          </>
        )}
        <div className="r2-heading">
          <span>Pointer → decoded reply</span>
          <code>{ms(r.replyMs)}</code>
        </div>
        <div className="r2-heading">
          <span>Reply → paint estimate</span>
          <code>{ms(r.paintMs)}</code>
        </div>
      </section>
      <section>
        <div className="r2-heading">
          <h2>Replay delta</h2>
          <code>rev {r.revision}</code>
        </div>
        {r.revision === 1 && (
          <Button
            label="Remove RV-7 (409 stale)"
            refusal={reason}
            onPress={() => void replay.remove()}
          />
        )}
        {r.revision > 1 && <p>RV-7 removed · {r.invalidated ?? "—"} retired field</p>}
        {r.frozen && (
          <div data-tone="alarm" role="status">
            <TriangleAlert size={14} /> {r.frozen} · drawing frozen
          </div>
        )}
        <Button
          label="Re-solve"
          kind={r.frozen ? "commit" : "quiet"}
          busy={r.busy}
          onPress={() => (r.expired ? reopen() : void replay.solve())}
        />
      </section>
      <section className="r2-preflight">
        <strong data-tone="caution">Placement blocked · incomplete coverage</strong>
        <Button
          label="Placement Preflight"
          icon={<ShieldAlert size={15} />}
          pressed={drawer}
          onPress={() => open(!drawer)}
        />
      </section>
      {drawer && (
        <div
          className="r2-drawer"
          role="dialog"
          aria-label="Placement Preflight"
          data-ground="page"
        >
          <div className="r2-heading">
            <h2>Placement Preflight</h2>
            <Button label="Close" onPress={() => open(false)} />
          </div>
          <strong data-tone="caution">Blocked · 3 unloaded links</strong>
          <p>
            {r.frozen
              ? "Frozen revision"
              : r.trial
                ? "Rejected trial"
                : r.selected?.exactVerified
                  ? "Observed triangles verified"
                  : "Fixture only"}
          </p>
          <p>
            Recheck the current document and live placeholders in Revit. Constructed ducts, fittings
            and insulation need a second scan.
          </p>
          <Button label="Place in Revit" refusal="No live placement authority in replay" />
        </div>
      )}
    </aside>
  );
}
