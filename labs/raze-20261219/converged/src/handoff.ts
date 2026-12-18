// The hostless-safe native handoff.
//
// Track 4's handoff (schema pe.fans-pod.native-handoff/1) is kept byte-compatible so its compiled C#
// `scripts/ApplyHandoff.cs` consumes it unchanged. The converged layer adds, without renaming any field C# reads:
//   - `held` steps (authority "person") for the two project-document acts ADR 0038/0052 hold for a person:
//     synchronize with central, and overwrite/discard a person's model state. ApplyHandoff.cs runs only
//     `authority == "pod-script"` steps, so it reports these as not performed.
//   - `converged`: where the handoff came from (project, line, commit, derivation) and each target's pre-state
//     fingerprint, so a reader can tie a native act back to the exact Work it was built from.
//
// Win-driver found that C# `DuctApplier.Apply` checks only a store revision, so a hostless caller with a matching
// revision overwrites hand edits. The rule here: the per-element hand-edit check lives INSIDE the C# apply
// boundary (ApplyHandoff.cs compares every target before it moves anything). `guard()` below is the portable
// pre-flight mirror of that check, for Linux, the browser and agents; it never authorizes a native act.
import { createHash } from "node:crypto";
import { canonical } from "./canonical.ts";
import type { Project } from "./store.ts";
import { evaluateLine, runWork, type Work } from "./evaluate.ts";
import type { Commit } from "./store.ts";

export const HELD_ACTS = [
  { id: "hold-sync", kind: "synchronize-with-central", adr: "0038 rule 2.1", why: "Synchronize with central is a person's act; Pea's call returns held, never waits (ADR 0038 rules 2 and 4)." },
  { id: "hold-overwrite", kind: "overwrite-or-discard", adr: "0038 rule 2.2", why: "Saving over, or discarding unsaved state of, a person's project model is a person's act (ADR 0038 rule 2.2)." },
] as const;
/** ADR 0052 dropped the outward-send guard; the set of acts that hold is exactly these two. */
export const HELD_ACT_KINDS: readonly string[] = HELD_ACTS.map((a) => a.kind);

interface Target {
  elementId: number;
  uniqueId: string;
  role: string;
  expected: { point: number[] | null; polyline: number[][] | null; connectors: { index: number; point: number[]; widthIn: number | null; heightIn: number | null; diameterIn: number | null; connectedTo: string | null }[] };
  fingerprint: string;
}
interface Fans1Handoff {
  schema: "pe.fans-pod.native-handoff/1";
  for: { documentTitle: string; captureSha256: string };
  tolerance: { pointFt: number; sizeIn: number };
  targets: Target[];
  steps: { id: string; kind: string; authority: string; why?: string }[];
  executable: string[];
  personOnly: string[];
  withheld: unknown[];
}

export function buildHandoff(p: Project, lineName: string) {
  const view = evaluateLine(p, lineName);
  const commit = p.get<Commit>(view.line.head);
  const { r } = runWork(p, p.get<Work>(commit.work));
  const base = structuredClone(r.handoff) as unknown as Fans1Handoff;
  const sha = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
  // Fingerprints are recomputed here, independently of the engine, from the same observed state.
  const preState = base.targets.map((t) => ({ elementId: t.elementId, uniqueId: t.uniqueId, role: t.role, fingerprint: t.fingerprint, recomputed: sha(t.expected), matches: sha(t.expected) === t.fingerprint }));
  const handoff = {
    ...base,
    steps: [...base.steps, ...HELD_ACTS.map((a) => ({ id: a.id, kind: a.kind, authority: "person", held: true, adr: a.adr, why: a.why }))],
    personOnly: [...base.personOnly, ...HELD_ACTS.map((a) => a.id)],
    converged: {
      schema: "pe.converged.handoff/1",
      project: view.project,
      line: view.line,
      commit: { ref: view.line.head, author: commit.author, actor: commit.actor, onBehalfOf: commit.onBehalfOf ?? null, act: commit.act },
      resultHash: view.engine.resultHash,
      criterion: view.criterion,
      decisionWarnings: view.decision.warnings,
      preState,
      heldActs: HELD_ACT_KINDS,
      authority: "C# ApplyHandoff.cs re-checks every target inside Revit before it moves anything; the TS guard is a pre-flight mirror only.",
    },
  };
  return handoff;
}

export type LiveState = Map<number, Target["expected"]>;
export type GuardVerdict =
  | { verdict: "proceed"; act: string; checked: number }
  | { verdict: "refuse"; act: string; diffs: string[] }
  | { verdict: "hold"; act: string; adr: string; why: string };

const dist = (a: number[], b: number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

/** Pre-flight mirror of ApplyHandoff.cs: same checks, same tolerances, same refusal-before-change order. */
export function guard(h: Fans1Handoff, live: LiveState, act: string): GuardVerdict {
  const held = HELD_ACTS.find((a) => a.kind === act);
  if (held) return { verdict: "hold", act, adr: held.adr, why: held.why };
  if (act !== "apply") return { verdict: "refuse", act, diffs: [`unknown act '${act}'`] };
  const tolFt = h.tolerance.pointFt, tolIn = h.tolerance.sizeIn;
  const diffs: string[] = [];
  for (const t of h.targets) {
    const now = live.get(t.elementId);
    if (!now) { diffs.push(`${t.elementId}: UniqueId ${t.uniqueId} is not in this document`); continue; }
    const x = t.expected;
    if (x.point && now.point && dist(x.point, now.point) > tolFt) diffs.push(`${t.elementId}: location moved ${(dist(x.point, now.point) * 12).toFixed(3)} in`);
    if (x.polyline && now.polyline && x.polyline.length >= 2) {
      const [pa, pb] = [x.polyline[0]!, x.polyline[x.polyline.length - 1]!];
      const [a, b] = [now.polyline[0]!, now.polyline[now.polyline.length - 1]!];
      const off = Math.min(Math.max(dist(a, pa), dist(b, pb)), Math.max(dist(a, pb), dist(b, pa)));
      if (off > tolFt) diffs.push(`${t.elementId}: curve ends moved ${(off * 12).toFixed(3)} in`);
    }
    for (const c of x.connectors) {
      const lc = now.connectors.find((k) => k.index === c.index);
      if (!lc) { diffs.push(`${t.elementId}:${c.index}: connector is gone`); continue; }
      if (dist(lc.point, c.point) > tolFt) diffs.push(`${t.elementId}:${c.index}: connector moved ${(dist(lc.point, c.point) * 12).toFixed(3)} in`);
      if (c.widthIn != null && lc.widthIn != null && (Math.abs(lc.widthIn - c.widthIn) > tolIn || Math.abs((lc.heightIn ?? 0) - (c.heightIn ?? 0)) > tolIn))
        diffs.push(`${t.elementId}:${c.index}: size is ${lc.widthIn}x${lc.heightIn}, captured ${c.widthIn}x${c.heightIn}`);
      if ((lc.connectedTo != null) !== (c.connectedTo != null)) diffs.push(`${t.elementId}:${c.index}: ${lc.connectedTo ? "now joined" : "now open"}, captured ${c.connectedTo ? `joined to ${c.connectedTo}` : "open"}`);
    }
  }
  return diffs.length ? { verdict: "refuse", act, diffs } : { verdict: "proceed", act, checked: h.targets.length };
}

/** The live state a pristine model would report: exactly what the capture observed. */
export const pristine = (h: Fans1Handoff): LiveState => new Map(h.targets.map((t) => [t.elementId, structuredClone(t.expected)]));
