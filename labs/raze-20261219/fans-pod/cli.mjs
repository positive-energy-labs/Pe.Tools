#!/usr/bin/env node
// Fans Pod CLI. Needs only Node: the engine is the bundled engine/engine.mjs.
//   node cli.mjs run   [--capture f] [--criteria f] [--proposal f] [--select alt] [--gap n] [--out f]
//   node cli.mjs tool  < request.json        (agent door: one JSON request in, one JSON reply out)
//   node cli.mjs handoff [--out f]           (the native handoff only)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./engine/engine.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const verb = args[0] ?? "run";
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const json = (p) => JSON.parse(readFileSync(resolve(p), "utf8"));
const write = (p, v) => {
  if (!p) return process.stdout.write(JSON.stringify(v, null, 2) + "\n");
  mkdirSync(dirname(resolve(p)), { recursive: true });
  writeFileSync(resolve(p), JSON.stringify(v, null, 2) + "\n");
  process.stderr.write(`wrote ${resolve(p)}\n`);
};

function inputs(o = {}) {
  const capture = o.capture ?? json(flag("capture", join(here, "captures/chadds-fc4-extension.capture.json")));
  const criteria = o.criteria ?? json(flag("criteria", join(here, "criteria/firm.fork.json")));
  const proposal = o.proposal ?? json(flag("proposal", join(here, "proposals/fc4-return.json")));
  const select = o.select ?? flag("select");
  const gap = o.gap ?? (flag("gap") != null ? Number(flag("gap")) : undefined);
  if (select) proposal.selected = select;
  if (gap != null) criteria.forks.autoJoinGapIn = { ...criteria.forks.autoJoinGapIn, value: gap };
  return { capture, criteria, proposal };
}

/** A short, stable summary an agent or a person can read in one screen. */
export function summary(r) {
  const q2 = r.question2_design;
  const line = (c) => c && { gapIn: c.criterion.autoJoinGapIn, walkMeasuredUnderIn: c.walkMeasuredUnderIn, endBlocker: c.endBlocker?.detail ?? null, autoJoins: c.autoJoins, pressure: c.pressure.status, totalStaticInWg: c.pressure.totalStaticInWg, withheldBecause: c.pressure.withheldBecause };
  return {
    resultHash: r.resultHash,
    inputs: r.inputs,
    measured: { capturedGapIn: r.question1_measured.capturedGapIn, axialIn: r.question1_measured.axialIn, lateralIn: r.question1_measured.lateralIn, reading: r.question1_measured.reading, captureCanAnswerFork: r.question1_measured.fidelity.captureCanAnswerFork, drift: r.question1_measured.fidelity.driftAtCaptureThreshold },
    design: { bugReproduced: q2.bugReproduced, upstream: line(q2.calcs.upstream), forkAsCaptured: line(q2.calcs.forkAsCaptured), forkRemeasured: line(q2.calcs.forkRemeasured) },
    proposal: { selected: q2.proposal.selected, pairAfter: q2.proposal.pairAfter, criterionIndependent: q2.proposal.criterionIndependent, fork: line(q2.proposal.calcs.fork) },
    native: { asCaptured: r.question3_native.asCaptured.predicted, asProposed: r.question3_native.asProposed.predicted },
    handoff: { executable: r.handoff.executable, personOnly: r.handoff.personOnly, withheld: r.handoff.withheld.map((w) => w.parameter) },
  };
}

if (verb === "run") {
  const r = run(inputs());
  write(flag("out"), args.includes("--summary") ? summary(r) : r);
} else if (verb === "handoff") {
  write(flag("out"), run(inputs()).handoff);
} else if (verb === "tool") {
  // Agent door. Request: { "action": "run"|"summary"|"handoff"|"edit-proposal",
  //   "select"?: alt id, "gap"?: number, "proposal"?: object, "set"?: { "<altId>": { "deltaFt": [x,y,z] } } }
  const req = JSON.parse(readFileSync(0, "utf8") || "{}");
  const o = inputs({ select: req.select, gap: req.gap, proposal: req.proposal });
  if (req.action === "edit-proposal") {
    for (const [altId, patch] of Object.entries(req.set ?? {})) {
      const alt = o.proposal.alternatives.find((a) => a.id === altId);
      if (!alt) throw new Error(`no alternative ${altId}`);
      for (const e of alt.edits) if (e.kind === "move" && patch.deltaFt) e.deltaFt = patch.deltaFt;
    }
    if (req.save) writeFileSync(join(here, "proposals/fc4-return.json"), JSON.stringify(o.proposal, null, 2) + "\n");
  }
  const r = run(o);
  const reply = req.action === "run" ? r : req.action === "handoff" ? r.handoff : summary(r);
  process.stdout.write(JSON.stringify({ ok: true, action: req.action ?? "summary", proposal: o.proposal.selected, reply }, null, 2) + "\n");
} else {
  process.stderr.write(`unknown verb ${verb}\n`);
  process.exit(2);
}
