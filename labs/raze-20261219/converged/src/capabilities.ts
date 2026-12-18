// What engines a project can use, typed. The portable store never depends on a native engine being present:
// a pure-TS Pod engine runs everywhere the store opens; a native sidecar is optional and declares exactly
// which records it reads and writes, so its absence costs only its own answers.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TOOL } from "./evaluate.ts";

export interface EngineCapability {
  id: string;
  kind: "ts-module" | "native-sidecar";
  runtime: string;
  runsIn: ("node" | "chromium" | "agent-shell" | "local-process-host")[];
  cannotRunIn: string[];
  protocol: string;
  ops: string[];
  optional: boolean;
  /** Store contract: what the engine may read and write. Identity, lines and history are never an engine's. */
  reads: string[];
  writes: string[];
  /** What must be re-checked at native apply time for this engine's proposals. */
  applyGuard: string;
  availability: { available: boolean; how: string; path?: string };
}

const runnerDll = fileURLToPath(new URL("../../../../dotnet/Pe.Space.Runner/bin/Release/net8.0/Pe.Space.Runner.dll", import.meta.url));

export function capabilities(): { schema: "pe.converged.capabilities/1"; engines: EngineCapability[] } {
  const runner = process.env.PE_SPACE_RUNNER ?? runnerDll;
  return {
    schema: "pe.converged.capabilities/1",
    engines: [
      {
        id: TOOL.id,
        kind: "ts-module",
        runtime: `one ES module, sha256 ${TOOL.bundleSha256.slice(0, 12)}…`,
        runsIn: ["node", "chromium", "agent-shell"],
        cannotRunIn: [],
        protocol: "in-process call run({capture, criteria, proposal})",
        ops: ["fans.evaluate", "fans.handoff"],
        optional: false,
        reads: ["capture-content", "sighting", "criteria", "proposal"],
        writes: ["derivation"],
        applyGuard: "per-target fingerprints of the elements a proposal touches (ApplyHandoff.cs)",
        availability: { available: true, how: "bundled with the project tooling" },
      },
      {
        id: "pe-space-runner",
        kind: "native-sidecar",
        runtime: ".NET 8 process (Pe.Space.Runner)",
        runsIn: ["local-process-host"],
        cannotRunIn: ["chromium (no .NET; would need a local process or a WASM build)", "agent-shell without dotnet"],
        protocol: "PESR v1 framed stdio, spawned on demand, idle-retired",
        ops: ["space.volume.query", "space.route.rehearse"],
        optional: true,
        reads: ["geometry-chunk (by hash)", "capture-content (reach, link placements, revisions)"],
        writes: ["derivation (keyed by tool + inputs + rules)"],
        applyGuard: "region-and-revision: the swept region is re-verified against the current revision of the host AND every link at apply time (a route touches no existing element, so per-element fingerprints pass vacuously; Track 4 Part 4)",
        availability: existsSync(runner) ? { available: true, how: "built runner found", path: runner } : { available: false, how: "runner not built on this machine; Fans answers are unaffected", path: runner },
      },
    ],
  };
}
