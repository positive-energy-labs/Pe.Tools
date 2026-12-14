import { Button } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import { Eye, EyeOff, Pin } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { browserAddress } from "#/route/url";
import { corridor, type Segments, type Option, type Witness } from "./engine-client";
import { clamp, divide, sectionAt } from "./geometry";
import { CrossSection } from "./draft";
import { WitnessRows } from "./proof";
import { encode, type Recipe } from "./recipe";
import type { Replay } from "./replay";
import type { Geometry } from "./stage";

export function useWalk(replay: Replay, selected: Option, enabled: boolean, pinned?: number) {
  const line = useMemo(() => divide(selected.polyline), [selected]);
  const [sample, settle] = useState<{ option: Option; segments: Segments } | null>(null);
  const [position, seek] = useState<number | undefined>(pinned);
  const segments = sample?.option === selected ? sample.segments : null;
  useEffect(() => {
    if (!enabled || segments) return;
    let active = true;
    void Promise.resolve()
      .then(() => (active ? replay.world.sweep(line.path, true) : null))
      .then((sweep) => {
        if (active && sweep) settle({ option: selected, segments: sweep.segments });
      })
      .catch((e) => {
        if (active) replay.freeze(e);
      });
    return () => {
      active = false;
    };
  }, [enabled, replay, line, segments, selected]);
  const intervals = useMemo(
    () =>
      line.spans.map((span, i) => ({
        ...span,
        gap: segments?.[i]?.witnesses[0]?.distanceFt,
        mid: (span.start + span.end) / 2,
      })),
    [line, segments],
  );
  const tightest = intervals
    .filter((s) => s.gap !== undefined)
    .sort((a, b) => (a.gap ?? 0) - (b.gap ?? 0))[0];
  const station = clamp(position ?? tightest?.mid ?? line.length / 2, 0, line.length);
  const section = useMemo(() => sectionAt(line, station), [line, station]);
  const witness = segments?.[section.index]?.witnesses[0];
  return { line, station, section, seek, intervals, tightest, segments, witness };
}
export type WalkState = ReturnType<typeof useWalk>;
export function Strip({
  walk: w,
  pin,
  blocked,
}: {
  walk: WalkState;
  pin: () => void;
  blocked: string | null;
}) {
  function scrub(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    w.seek(clamp((e.clientX - rect.x) / rect.width, 0, 1) * w.line.length);
  }
  return (
    <div className="r2-strip">
      <div className="r2-heading">
        <h2>Distance along path</h2>
        <code>
          {w.station.toFixed(3)} / {w.line.length.toFixed(2)} ft
        </code>
        <p>0.50′ inspection band · dashed line at 0.12′ · hatch = no sample</p>
        <Button
          label={"Minimum " + (w.tightest ? w.tightest.gap?.toFixed(3) + "′" : "—")}
          refusal={!w.tightest ? "Waiting for gaps" : null}
          onPress={() => w.seek(w.tightest.mid)}
        />
        <Button
          icon={<Pin size={14} />}
          kind="commit"
          label="Pin crossing → Picture"
          refusal={blocked}
          onPress={pin}
        />
      </div>
      <div
        className="r2-bars"
        role="slider"
        aria-label="Station"
        tabIndex={0}
        aria-valuemin={0}
        aria-valuemax={w.line.length}
        aria-valuenow={w.station}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            w.seek(clamp(w.station + (e.key === "ArrowRight" ? 0.05 : -0.05), 0, w.line.length));
          }
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          scrub(e);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) scrub(e);
        }}
      >
        {w.intervals.map(({ start, end, gap }, i) => (
          <div
            key={i}
            style={{ flex: end - start }}
            data-active={i === w.section.index}
            data-missing={gap === undefined}
          >
            <i
              style={{
                height: gap === undefined ? 0 : Math.max(3, 200 * gap) + "%",
                background: gap !== undefined && gap < 0.12 ? "var(--alarm)" : undefined,
              }}
            />
          </div>
        ))}
        <span style={{ left: (100 * w.station) / w.line.length + "%" }} />
      </div>
      <div className="r2-heading">
        {Array.from({ length: 6 }, (_, i) => (
          <code key={i}>{((i * w.line.length) / 5).toFixed(2)}′</code>
        ))}
      </div>
    </div>
  );
}
export function Focus({
  data,
  walk: w,
  items,
  pick,
  omitted,
  picture,
  blocked,
}: {
  data: Geometry;
  walk: WalkState;
  items: Witness[];
  pick: (w: Witness) => void;
  omitted: number;
  picture: boolean;
  blocked: string | null;
}) {
  return (
    <div className="r2-focus">
      {picture && (
        <div className="r2-heading">
          <h2>What Pea sees</h2>
          <code>4′ × 4′</code>
        </div>
      )}
      <CrossSection data={data} section={w.section} witness={w.witness} />
      <section>
        <div className="r2-heading">
          <span className="caps">Station {w.station.toFixed(3)}′</span>
          <strong>
            {w.witness
              ? w.witness.distanceFt.toFixed(3) + " ft gap"
              : w.segments
                ? "No gap reported"
                : "Sampling…"}
          </strong>
        </div>
        {blocked && <strong data-tone="alarm">{blocked}</strong>}
        <WitnessRows items={items} pick={pick} />
        <p>
          {w.segments
            ? w.segments.filter((s) => !s.witnesses.length).length +
              " / " +
              w.segments.length +
              " unreported intervals"
            : "Waiting for inspection"}{" "}
          · {omitted} omitted witnesses at station
        </p>
        <p>Design sweep UNKNOWN · 3 unloaded links</p>
      </section>
    </div>
  );
}
type Settings = Pick<Recipe, "cuts" | "layers" | "ghost">;
export function Picture({
  data,
  recipe,
  change,
  blocked,
  seek,
}: {
  data: Geometry;
  recipe: Recipe;
  change: (patch: Partial<Settings>) => void;
  blocked: string | null;
  seek: (n: number) => void;
}) {
  const [result, report] = useState("");
  const { cuts, layers, ghost } = recipe;
  async function copy() {
    try {
      const address = browserAddress();
      address.search = "";
      address.hash = "";
      address.searchParams.set("mode", "picture");
      address.searchParams.set("recipe", await encode(recipe));
      await navigator.clipboard.writeText(address.href);
      report("Copied · " + address.searchParams.get("recipe")?.slice(3, 15));
    } catch {
      report("Copy unavailable");
    }
  }
  return (
    <aside className="r2-rail">
      <section>
        <div className="r2-heading">
          <h2>Picture recipe</h2>
          <code>v2</code>
        </div>
        <Button
          kind="commit"
          label="Copy recipe URL"
          refusal={blocked}
          onPress={() => void copy()}
        />
        {result && <code role="status">{result}</code>}
        {recipe.pins.map((p, i) => (
          <Button
            key={i}
            icon={<Pin size={13} />}
            label={"Crossing " + (i + 1) + " · " + p.station.toFixed(3) + "′"}
            onPress={() => seek(p.station)}
          />
        ))}
        <Button
          pressed={ghost}
          label="Ghost before / after"
          onPress={() => change({ ghost: !ghost })}
        />
        <p>Before · straight trial / After · selected path</p>
      </section>
      <section>
        <div className="r2-heading">
          <h2>Section box</h2>
          <Button label="Reset" kind="quiet" onPress={() => change({ cuts: corridor })} />
        </div>
        {["X min", "Y min", "Z min", "X max", "Y max", "Z max"].map((label, i) => (
          <div key={label} className="r2-cut">
            <span>{label}</span>
            <Slider<number>
              label={label}
              min={corridor[i % 3]}
              max={corridor[(i % 3) + 3]}
              step={0.01}
              value={cuts[i]}
              onValueChange={(n) => {
                const next = cuts.slice();
                next[i] = i < 3 ? Math.min(n, next[i + 3] - 0.01) : Math.max(n, next[i - 3] + 0.01);
                change({ cuts: next });
              }}
            />
            <code>{cuts[i].toFixed(2)}′</code>
          </div>
        ))}
      </section>
      <section>
        <h2>Category visibility</h2>
        <p>Local preview only · all obstacles stay in the sweep.</p>
        <div className="r2-row">
          {data.categories.map((category) => (
            <Button
              kind="quiet"
              key={category}
              label={category}
              pressed={!layers.includes(category)}
              icon={layers.includes(category) ? <EyeOff size={13} /> : <Eye size={13} />}
              onPress={() =>
                change({
                  layers: layers.includes(category)
                    ? layers.filter((c) => c !== category)
                    : [...layers, category],
                })
              }
            />
          ))}
        </div>
      </section>
    </aside>
  );
}
