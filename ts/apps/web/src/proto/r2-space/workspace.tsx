import { useEffect, useState, useMemo } from "react";
import { Button } from "@pe/ui/write";
import { TriangleAlert, Box, Route as RouteIcon, ScanLine, Image, Activity } from "lucide-react";
import { artifactId, corridor, profile, type Option, type Witness } from "./engine-client";
import { subject } from "./geometry";
import { useSession, useReplay, type Replay, type Reading, type Source } from "./replay";
import { home, type Recipe } from "./recipe";
import { Stage, useGeometry, matches, type Geometry } from "./stage";
import { Draft } from "./draft";
import { Steer } from "./steer";
import { useWalk, Strip, Focus, Picture } from "./inspection";
import { ProofPanel, Ladder, useProof } from "./proof";
import "./workspace.css";

export const modes = ["steer", "walk", "picture", "prove"] as const;
type Mode = (typeof modes)[number];
type Nav = { mode: Mode; go: (mode: Mode) => void };
const icons = [RouteIcon, ScanLine, Image, Activity];
const empty: string[] = [];
export function Workspace({ mode, go, address }: Nav & { address?: string }) {
  const { session, error, restart } = useSession(address);
  const live = session?.replay.world.load;
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.altKey ||
        e.ctrlKey ||
        e.shiftKey ||
        !["ArrowLeft", "ArrowRight"].includes(e.key)
      )
        return;
      if (
        e.target instanceof Element &&
        e.target.closest("input,textarea,select,[role=slider],[contenteditable]")
      )
        return;
      e.preventDefault();
      go(modes[(modes.indexOf(mode) + (e.key === "ArrowLeft" ? 3 : 1)) % 4]);
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [mode, go]);
  return (
    <div data-r2-space={mode} data-proto-r2-space-root="" data-ground="page">
      <header>
        <a href="/proto-gallery-2">← Gallery</a>
        <h1>Corridors</h1>
        <nav aria-label="Corridor modes">
          {modes.map((m, i) => {
            const Icon = icons[i];
            return (
              <Button
                key={m}
                kind="quiet"
                label={m[0].toUpperCase() + m.slice(1)}
                icon={<Icon size={14} />}
                pressed={mode === m}
                onPress={() => go(m)}
              />
            );
          })}
        </nav>
        <div className="r2-source">
          <Box size={14} />
          {live
            ? "Live Pe.Space.Engine · " +
              live.triangles.toLocaleString("en-US") +
              " tris · 0 Revit calls"
            : session
              ? "Fixture · browser fallback"
              : error
                ? "Unavailable"
                : "Connecting…"}
        </div>
        <nav aria-label="Source">
          <Button kind="quiet" label="Live" pressed={!!live} onPress={() => restart("live")} />
          <Button
            kind="quiet"
            label="Fixture"
            pressed={!!session && !live}
            onPress={() => restart("fixture")}
          />
        </nav>
        <strong data-tone="caution">
          <TriangleAlert size={14} /> UNKNOWN · 3 unloaded links
        </strong>
        <a href="/proto-r2-mans">Sizing ↗</a>
      </header>
      {session ? (
        <Connected
          key={session.recipe?.scene ?? (live ? "engine" : "local")}
          {...session}
          mode={mode}
          go={go}
          restart={restart}
        />
      ) : (
        <div className="r2-loading">
          {error ? "Cannot open picture · " + error : "Opening Chadds East Garage…"}
        </div>
      )}
    </div>
  );
}
type Props = Nav & {
  replay: Replay;
  recipe?: Recipe;
  restart: (source: Source) => void;
  notice?: string;
};
function Connected(props: Props) {
  const { replay, restart, notice } = props;
  const reading = useReplay(replay);
  const live = !!replay.world.load;
  const { geometry, error } = useGeometry(live, reading.revision > 1);
  const failure = !!error || !reading.selected;
  return (
    <>
      <div className="r2-sub">
        <strong>Chadds / East Garage</strong>
        <span>Mechanical room</span>
        <code>A → B · 4.00 ft</code>
        <code>0.32 × 0.28 ft</code>
        <code>+ 0.12 ft clearance</code>
        <span className="r2-spacer" />
        {reading.frozen ? (
          <strong data-tone="alarm">{reading.frozen} · frozen</strong>
        ) : (
          <span>
            {live
              ? "Recorded model · " + artifactId.slice(0, 10)
              : "Illustrative geometry" + (notice ? " · " + notice : "")}
          </span>
        )}
        <code>REV 0{reading.revision}</code>
      </div>
      {failure ? (
        <div className="r2-loading">
          {error ? "Chadds mesh unavailable" : "Cannot solve this replay"}
          <Button label="Reopen world" onPress={() => restart(live ? "live" : "fixture")} />
        </div>
      ) : geometry ? (
        <Desk {...props} data={geometry} reading={{ ...reading, selected: reading.selected }} />
      ) : (
        <div className="r2-loading">Decoding Chadds geometry…</div>
      )}
    </>
  );
}
function Desk({
  reading: r,
  replay,
  recipe: initial,
  data,
  mode,
  go,
  restart,
}: Props & { data: Geometry; reading: Reading & { selected: Option } }) {
  const live = !!replay.world.load;
  const [pickMs, measurePick] = useState<number>();
  const [camera, setCamera] = useState(initial?.camera ?? home);
  const [highlight, pick] = useState<string | null>(
    () => data.meshes.instances.find((i) => i.revitId === 6953852)?.key ?? null,
  );
  const [preview, change] = useState({
    cuts: initial?.cuts ?? corridor,
    layers: initial?.layers ?? empty,
    ghost: initial?.ghost ?? false,
  });
  const [marks, pin] = useState({ option: r.selected, list: initial?.pins ?? [] });
  const picture = mode === "picture",
    walk = mode === "walk",
    prove = mode === "prove",
    steer = mode === "steer";
  const walking = useWalk(
    replay,
    r.selected,
    (walk || picture) && !r.frozen && !r.busy,
    initial?.station,
  );

  const { section, station, witness, segments } = walking;
  const items = witness ? [witness] : [];
  const omitted = Math.max(0, (segments?.[section.index]?.totalWitnesses ?? 0) - items.length);
  const pins = marks.option === r.selected ? marks.list : [];
  const pinned = pins.find((p) => p.station === station);
  const proof = useProof(prove, live, r, pinned);
  const recipe: Recipe = {
    version: 2,
    frame: "revit-internal-feet-z-up",
    scene: live ? artifactId : "fixture-v1",
    events: r.revision > 1 ? ["remove-rv7"] : [],
    camera,
    ...preview,
    profile,
    station,
    via: r.custom ? r.via : null,
    path: r.selected.polyline,
    pins,
    subjects: items.map(subject),
    omissions: { links: 3, witnesses: omitted },
    receipt: {
      status: "UNKNOWN",
      legCount: r.selected.segments.length,
      verified: r.selected.exactVerified,
      gapFt: witness?.distanceFt ?? null,
      relation: witness?.relation ?? null,
    },
  };
  function locate(w: Witness) {
    return data.meshes.instances.find((i) => matches(i, w))?.key ?? null;
  }
  function inspect(w: Witness) {
    pick(locate(w));
  }
  const active = proof.proof?.hits.find((w) => locate(w) === highlight);
  const changed =
    initial &&
    segments &&
    initial.station === station &&
    marks.option === r.selected &&
    (initial.receipt.gapFt !== recipe.receipt.gapFt ||
      initial.receipt.verified !== recipe.receipt.verified ||
      initial.subjects[0] !== recipe.subjects[0]);
  const blocked = changed
    ? "Pinned evidence changed · review required"
    : r.frozen || r.busy || r.pending
      ? "Re-solve or finish steering first"
      : !segments
        ? "Waiting for inspection"
        : null;
  const hits = useMemo(
    () =>
      steer
        ? (r.trial?.segments.flatMap((s) => s.witnesses) ?? [])
        : prove
          ? (proof.proof?.hits ?? [])
          : witness
            ? [witness]
            : [],
    [steer, prove, r.trial, proof.proof, witness],
  );
  return (
    <main data-mode={mode}>
      <div className="r2-sheet">
        <div className="r2-body">
          <Stage
            data={data}
            replay={replay}
            reading={r}
            camera={camera}
            setCamera={setCamera}
            title={
              picture
                ? "What Human sees"
                : prove
                  ? "Developer replay · direct trial"
                  : walk
                    ? "Walk / section plane"
                    : "A → B  /  3D corridor"
            }
            section={walk || picture || (prove && pinned) ? section : null}
            onPickTime={measurePick}
            drag={steer}
            hits={hits}
            selection={highlight}
            pick={pick}
            cuts={picture ? preview.cuts : corridor}
            hidden={picture ? preview.layers : empty}
            ghost={prove || (picture && preview.ghost)}
          />
          {steer && (
            <div className="r2-drafts">
              {([1, 2] as const).map((axis) => (
                <Draft
                  key={axis}
                  axis={axis}
                  reading={r}
                  replay={replay}
                  data={data}
                  selection={highlight}
                  pick={pick}
                />
              ))}
            </div>
          )}
          {(walk || picture) && (
            <Focus
              walk={walking}
              data={data}
              items={items}
              pick={inspect}
              picture={picture}
              omitted={omitted}
              blocked={blocked}
            />
          )}
        </div>
        {walk && (
          <Strip
            walk={walking}
            blocked={blocked}
            pin={() => {
              pin({
                option: r.selected,
                list: [...pins, { station, subject: witness ? subject(witness) : null }].slice(-12),
              });
              go("picture");
            }}
          />
        )}
        {prove && <Ladder />}
        <footer>
          <span>
            <i /> {r.custom ? "Steered" : "Path " + (r.index + 1)} ·{" "}
            {r.selected.lengthFt.toFixed(2)} ft
          </span>
          <span>{r.selected.polyline.length - 1} legs</span>
          {r.trial && steer && (
            <strong data-tone="alarm">– – Rejected trial · {r.trial.status}</strong>
          )}
          <span className="r2-spacer" />
          {r.revision > 1 && (
            <Button
              kind="quiet"
              label="Reset replay"
              onPress={() => restart(live ? "live" : "fixture")}
            />
          )}
          <span>Host feet · Z up</span>
        </footer>
      </div>
      {steer && (
        <Steer
          reopen={() => restart(live ? "live" : "fixture")}
          replay={replay}
          reading={r}
          pick={inspect}
        />
      )}
      {picture && (
        <Picture
          recipe={recipe}
          blocked={blocked}
          data={data}
          seek={walking.seek}
          change={(patch) => change((p) => ({ ...p, ...patch }))}
        />
      )}
      {prove && (
        <ProofPanel {...proof} pickMs={pickMs} reading={r} pick={inspect} active={active} />
      )}
    </main>
  );
}
