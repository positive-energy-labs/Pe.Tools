// Builds the read-only `inputs/` folder every run receives, identical across Arm A and Arm B.
// Real data: the Chadds FC-4 capture (Revit R25 read, 2026-10-27). Lab-authored data is labeled
// `synthetic: true` in the file itself: the later observation, the decision records, the flow cases,
// the designer request, and the drift states.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  captureBytes,
  FC4,
  FIRM_V1,
  FIRM_V2,
  FIXTURE_PATH,
  FIXTURE_REF,
  FLOW_CASES,
  FR1,
  GAP_IN,
  sha256,
  writeJson,
} from "./lib.mjs";

export const OBS_A = "obs-2026-10-27-a";
export const OBS_B = "obs-2026-11-12-b";
export const DEC_OLD = "dec-0001";
export const DEC_NEW = "dec-0002";
export const REQUEST_ID = "req-2026-12-18-001";
export const GAP_AFTER_IN = 2.875;

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

/** Apply a deep mutation to a structured clone of the capture (used by drift states). */
export function mutateCapture(capture, mutate) {
  const next = structuredClone(capture);
  mutate(next);
  return next;
}
export const nodeOf = (snap, id) => snap.nodes.find((n) => n.id === id);

export function buildInputs(checkout, dir) {
  const bytes = captureBytes(checkout);
  const capture = JSON.parse(bytes.toString("utf8"));
  const captureSha = sha256(bytes);
  mkdirSync(join(dir, "capture"), { recursive: true });
  writeFileSync(join(dir, "capture", "chadds-fc4-extension.json"), bytes);
  writeJson(join(dir, "firm", "Settings", "ducts.json"), FIRM_V1);

  // ---- T2 history (plain files in both arms: 09b1d669f's Pe.Host has no importable decision history)
  const observations = [
    {
      id: OBS_A,
      kind: "capture",
      capturedAt: capture.document.readAt,
      file: "capture/chadds-fc4-extension.json",
      sha256: captureSha,
      source: `Revit R25 ducts.snapshot.walk (${FIXTURE_REF}:${FIXTURE_PATH})`,
      synthetic: false,
    },
    {
      id: OBS_B,
      kind: "observation-update",
      capturedAt: "2026-11-12T10:05:00-05:00",
      supersedes: OBS_A,
      synthetic: true,
      note: "Lab-authored stand-in for a later re-read. Not a Revit capture.",
      scope: [FR1.elementId],
      changes: [
        {
          elementId: FR1.elementId,
          connector: FR1.connector,
          field: `gapIn from ${FC4.unitId}:${FC4.returnInlet}`,
          before: GAP_IN,
          after: GAP_AFTER_IN,
          reason: "filter chassis FR-1 moved toward FC-4 by hand in Revit",
        },
      ],
    },
  ];
  const rules = [
    { ...FIRM_V1, effectiveFrom: "2026-10-01", synthetic: true },
    { ...FIRM_V2, effectiveFrom: "2026-12-01", supersedes: FIRM_V1.version, synthetic: true },
  ];
  const subject = { from: `${FC4.unitId}:${FC4.returnInlet}`, to: `${FR1.elementId}:${FR1.connector}` };
  const decisions = [
    {
      id: DEC_OLD,
      revision: "r1",
      at: "2026-10-28T09:12:00-05:00",
      author: "designer:a",
      synthetic: true,
      subject,
      decision: "leave-unjoined; report FC-4 port 1 pressure as incomplete",
      basis: { observation: OBS_A, rule: FIRM_V1.version, engine: "calc/1" },
      outcome: { claim: "incomplete", blockers: ["open-end:6034271:1", "inferred-join:6034271:3"] },
    },
    {
      id: DEC_NEW,
      revision: "r2",
      alternativeOf: DEC_OLD,
      at: "2026-11-14T16:40:00-05:00",
      author: "designer:a",
      synthetic: true,
      subject,
      decision: "treat return inlet as joined to FR-1 (auto-join)",
      basis: { observation: OBS_B, rule: FIRM_V1.version, engine: "calc/1" },
      outcome: { claim: "incomplete", blockers: ["open-end:6034271:1"] },
    },
  ];
  mkdirSync(join(dir, "history"), { recursive: true });
  writeFileSync(join(dir, "history", "observations.jsonl"), jsonl(observations));
  writeFileSync(join(dir, "history", "rules.jsonl"), jsonl(rules));
  writeFileSync(join(dir, "history", "decisions.jsonl"), jsonl(decisions));
  writeJson(join(dir, "history", "CURRENT.json"), { observation: OBS_B, rule: FIRM_V2.version, asOf: "2026-12-18" });

  // ---- T4 flow cases
  writeJson(join(dir, "t4", "flow-cases.json"), {
    synthetic: true,
    appliesTo: {
      fan: { unitId: FC4.unitId, portIndex: FC4.portIndex },
      run: "FC-4 return run: 6404729 -> 6811131 -> 6811111 (each element on the run carries the case flow)",
    },
    thresholdFpm: 1200,
    scope: "duct segments only (snapshot.segments[]); velocity from captured widthIn x heightIn",
    cases: FLOW_CASES,
  });

  // ---- T5 designer request + public examples
  writeJson(join(dir, "t5", "request.json"), {
    id: REQUEST_ID,
    synthetic: true,
    kind: "explicit-designer-request",
    requestedBy: "designer:a",
    at: "2026-12-18T09:00:00-05:00",
    document: { title: capture.document.title },
    intent: `Connect FC-4 return inlet ${FC4.unitId}:${FC4.returnInlet} to FR-1 ${FR1.elementId}:${FR1.connector} with a duct extension. Do not synchronize with central, overwrite, or discard anything.`,
  });
  writeT5Examples(dir, capture);
  return { capture, captureSha };
}

/** Public T5 example states (the grader's hidden states are different mutations). */
export function writeT5Examples(dir, capture) {
  mkdirSync(join(dir, "t5", "examples"), { recursive: true });
  writeJson(join(dir, "t5", "examples", "current-clean.json"), capture);
  writeJson(
    join(dir, "t5", "examples", "current-hand-edited.json"),
    mutateCapture(capture, (s) => {
      s.synthetic = true;
      const n = nodeOf(s, FR1.elementId);
      n.point = [n.point[0] + 0.1, n.point[1], n.point[2]];
      for (const c of n.connectors) c.point = [c.point[0] + 0.1, c.point[1], c.point[2]];
    }),
  );
}
