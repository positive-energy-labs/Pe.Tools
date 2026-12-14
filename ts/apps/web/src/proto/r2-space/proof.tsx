import { useEffect, useState } from "react";
import { Button } from "@pe/ui/write";
import {
  clear,
  from,
  to,
  openWorld,
  readHealth,
  type Point,
  type Witness,
  type World,
} from "./engine-client";
import { fixtureWorld } from "./fixture";
import type { Recipe } from "./recipe";
import { divide, sectionAt, subject, witnesses } from "./geometry";
import type { Reading } from "./replay";

const ladder = [
  ["Cold", "5,829.3 ms", "278,261 geometry calls"],
  ["Stage 4", "2,264.9 ms", "27 / 27 IFC hits"],
  ["Warm", "645.9 ms", "4 context calls"],
  ["Host HRC", "Time unavailable", "0 Revit calls"],
  ["Sidecar", "0.570 ms", "Median steer"],
];
export const ms = (n?: number) => (n === undefined ? "—" : n.toFixed(2) + " ms");
type Proof = {
  world: World;
  token: string | null;
  solve: number;
  sweep: number;
  hits: Witness[];
  ram?: number;
  budget?: number;
  status: string;
  crossing?: string;
};
export function useProof(
  enabled: boolean,
  live: boolean,
  reading: Reading,
  pin?: Recipe["pins"][number],
) {
  const [proof, set] = useState<Proof | null>(null);
  const [error, fail] = useState("");
  const { selected, revision } = reading;
  useEffect(() => {
    let closed = false;
    let world: World | undefined;
    set(null);
    fail("");
    if (!enabled || !selected) return;
    async function run(path: Point[]) {
      await Promise.resolve();
      if (closed) return;
      world = live ? await openWorld() : fixtureWorld();
      if (closed) {
        world.close();
        return;
      }
      if (revision > 1) await world.remove();
      const solve = await world.solve();
      const sweep = await world.sweep(path);
      const direct = await world.sweep([from, to]);
      let crossing: string | undefined;
      if (pin) {
        const line = divide(path);
        const inspection = await world.sweep(line.path, true);
        const witness = inspection.segments[sectionAt(line, pin.station).index]?.witnesses[0];
        const matches = (witness ? subject(witness) : null) === pin.subject;
        crossing =
          "Pin " +
          pin.station.toFixed(3) +
          "′ · " +
          (!matches
            ? "subject changed"
            : witness
              ? witness.distanceFt.toFixed(3) + " ft gap"
              : "no sample");
      }
      const health = live ? await readHealth() : null;
      if (!closed)
        set({
          world,
          token: solve.steerToken,
          solve: solve.elapsedMs,
          sweep: sweep.elapsedMs,
          status: sweep.status,
          crossing,
          hits: witnesses(direct.segments),
          ram: health?.residentBytes,
          budget: health?.maxBytes,
        });
    }
    void run(selected.polyline).catch(() => {
      if (!closed) fail("Replay unavailable");
    });
    return () => {
      closed = true;
      world?.close();
    };
  }, [enabled, live, revision, selected, pin]);
  return { proof, error };
}
export function WitnessRows({
  items,
  pick,
  active,
}: {
  items: Witness[];
  pick: (w: Witness) => void;
  active?: Witness;
}) {
  return (
    <>
      {items.map((w) => (
        <Button
          key={subject(w)}
          data-witness=""
          pressed={active === w}
          label={w.category + " " + w.elementId}
          onPress={() => pick(w)}
        >
          <span>
            <strong>{w.category}</strong>
            <br />
            <code>{w.elementId}</code>
          </span>
          <code data-tone={w.relation === "NEAR" ? "caution" : "alarm"}>
            {w.relation} · {w.distanceFt.toFixed(3)}′
          </code>
        </Button>
      ))}
    </>
  );
}
export function ProofPanel({
  reading,
  pickMs,
  proof,
  error,
  pick,
  active,
}: {
  reading: Reading;
  pickMs?: number;
  proof: Proof | null;
  error: string;
  pick: (w: Witness) => void;
  active?: Witness;
}) {
  const [result, report] = useState("");
  const [running, run] = useState(false);
  async function bench() {
    if (!proof?.token || running) return;
    run(true);
    report("");
    const times: number[] = [];
    try {
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        await proof.world.steer(proof.token, [clear[0], clear[1] + i * 0.005, clear[2]]);
        times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      report("20 / 20 · median " + ms((times[9] + times[10]) / 2) + " · p95 " + ms(times[18]));
    } catch {
      report("Benchmark stopped · " + times.length + " replies");
    } finally {
      run(false);
    }
  }
  return (
    <aside className="r2-rail">
      <section>
        <div className="r2-heading">
          <h2>Developer replay</h2>
          <code>{proof ? "r" + proof.world.revision : error || "Opening…"}</code>
        </div>
        <p>Disposable world · selected path {proof?.status ?? "—"}</p>
        {proof?.crossing && <code>{proof.crossing}</code>}
        <div className="r2-measures">
          {[
            ["Load", proof?.world.load?.loadMs],
            ["Index", proof?.world.load?.bvhBuildMs],
            ["Solve", proof?.solve],
            ["Sweep", proof?.sweep],
            ["Last steer", reading.steerMs],
            ["Pointer → reply", reading.replyMs],
            ["Reply → paint¹", reading.paintMs],
            ["Click → 3D pick", pickMs],
          ].map(([label, value]) => (
            <div key={label}>
              <span>{label}</span>
              <code>{ms(typeof value === "number" ? value : undefined)}</code>
            </div>
          ))}
        </div>
        <p>¹ Next paint opportunity after a Steer response. A dash means unavailable.</p>
        <div className="r2-heading">
          <strong>Resident RAM</strong>
          <code>
            {proof?.ram != null ? (proof.ram / 1048576).toFixed(1) : "—"} /{" "}
            {(proof?.budget ?? 768 * 1048576) / 1048576} MiB
          </code>
        </div>
        {proof?.ram != null && <meter min={0} max={proof.budget} value={proof.ram} />}
        <Button
          kind="commit"
          label="Run 20-Steer Benchmark"
          onPress={() => void bench()}
          busy={running}
          refusal={!proof?.token ? "Waiting for a fresh solve" : null}
        />
        <code aria-live="polite">
          {result ||
            (running
              ? "Running…"
              : !proof
                ? "Waiting for replay"
                : proof.world.load
                  ? "Request → decoded reply"
                  : "Browser fixture · sampled sweeps")}
        </code>
      </section>
      <section>
        <h2>Direct trial · witnesses</h2>
        <WitnessRows items={proof?.hits ?? []} pick={pick} active={active} />
        <p>Native capture, cache reuse and voxel comparison have no receipts for this replay.</p>
      </section>
    </aside>
  );
}
export function Ladder() {
  return (
    <section className="r2-ladder">
      <div className="r2-heading">
        <h2>Chadds · measured reference</h2>
        <span className="caps">ADR 0074 / Revit 2025 · historical</span>
      </div>
      <div>
        {ladder.map(([step, value, detail]) => (
          <div key={step}>
            <span className="caps">{step}</span>
            <code>{value}</code>
            <span>{detail}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
