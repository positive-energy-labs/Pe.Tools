/**
 * J10 · Timeline, Decision Compare and sync impact through the real desktop host doors: a loopback
 * host over its own on-disk pe.db, CAS and spool, the real built Release `Pe.Space.Runner`, the real
 * Pea CLI, and a scripted Revit wire that counts every exchange (captures only; never a design read).
 *
 * 1. Local 2, Revit open: a capture, a full-blocked crossing pin, a History point; A (999 CFM, a pipe)
 *    and B (bigger duct, keeping the pin) forked from it. The Timeline joins point, forks and pin by
 *    ID and says why B was rejected; `decision.compare` agrees over HTTP and the Pea CLI; an offline
 *    `space.query` at the point; C forked from the point.
 * 2. Host down: FE #2 (a truncated occurrence with siblings, a malformed capture, a corrupt digest)
 *    spooled ahead of the sync that brings the beam. Restarted: the malformed are set aside or failed,
 *    the beam sync imports; `document.sync.impact` names the beam blocking A's pipe, via Pe.Space.
 *    Local 1, its own pe.db and spool, synchronized the same beam: joined by `uniqueId` only.
 * 3. Host down: an identical-content sync and a missed capture, delivered twice. Restarted with Revit
 *    closed, then again after the disposable caches are wiped: everything answers with zero exchanges.
 */
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { createCasStore } from "@pe/host-internal/cas";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  AFTER,
  BEFORE,
  CROSSING,
  FENCE,
  PIPE,
  beam,
  capture,
  ductPicture,
  sweep,
} from "./j10-world.ts";
import { bootSpaceHost } from "./space-host.ts";
import { REPO_ROOT, RUNNER_BINARY } from "./space-fixtures.ts";
import { sha } from "./space-snapshot-fixtures.ts";
import {
  basis,
  digestOf,
  duct,
  landCapture,
  local1,
  local2,
  spool,
} from "./sync-spool-fixtures.ts";

const DOC = local2;
type Host = Awaited<ReturnType<typeof bootSpaceHost>>;
const human = mintContext({ kind: "human", via: "local" });
const at = (minute: number) => `2026-12-17T11:${String(minute).padStart(2, "0")}:00.000Z`;
const MISSED = "Revit process 4242 exited before writing this sync's capture";
const spoolOf = (stateDir: string) => join(stateDir, "cache", "sync-spool");
/** Only the runner's own elapsed time differs between two identical asks. */
const stable = (value: unknown) => JSON.stringify(value, (k, v) => (k === "ms" ? undefined : v));

const boot = (
  stateRoot: string,
  doc: typeof DOC,
  sessions: boolean,
  reply: () => unknown = () => null,
) =>
  bootSpaceHost({
    stateRoot,
    doc,
    fence: FENCE,
    sessions,
    reply: (key) => (key.startsWith("revit.detail.space-") ? reply() : null),
  });
const ok = async (host: Host, path: string, body: unknown, status = 200) => {
  const res = await host.http(path, body, human);
  expect(res.status, res.text).toBe(status);
  return res.json;
};
const call = (host: Host, key: string, request: unknown, status = 200, extra = {}) =>
  host
    .http("/call", { key, request }, human, undefined, extra)
    .then((res) => (expect(res.status, res.text).toBe(status), res.json));
const timeline = async (host: Host, document = DOC) =>
  (await ok(host, "/pe/reads/value", { read: "shell.timeline", args: { document } })).value
    .events as Array<Record<string, any>>;
/** The boot scan runs beside startup; it is done when only set-aside files remain. */
const imported = async (stateDir: string) => {
  const deadline = Date.now() + 10_000;
  while (readdirSync(spoolOf(stateDir)).some((f) => f !== "rejected")) {
    if (Date.now() > deadline)
      throw new Error(`Spool not imported: ${readdirSync(spoolOf(stateDir)).join(", ")}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const syncRows = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (
      db.prepare("SELECT key, value FROM kv WHERE ns = 'sync_occ'").all() as Array<{
        key: string;
        value: string;
      }>
    ).map((r) => ({ id: r.key, ...JSON.parse(r.value) }));
  } finally {
    db.close();
  }
};

/** An actual Pea process, with a credential minted by this isolated host. */
async function pea(host: Host, key: string, request: unknown) {
  const who = mintContext({ kind: "human", via: "cli" });
  const file = join(host.stateDir, `${key}.json`);
  writeFileSync(file, JSON.stringify(request));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "jiti/register",
        "apps/pea/src/main.ts",
        "host",
        "call",
        "--host",
        host.baseUrl,
      ].concat(["--key", key, "--request-file", file, "--json"]),
      {
        cwd: join(REPO_ROOT, "ts"),
        env: { ...process.env, [HOST_CONTEXT_VARIABLE]: reveal(who) },
        timeout: 30_000,
      },
    );
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ kind: "executed", result: { kind: "immediate" } });
    return result.result.data;
  } finally {
    retireContext(who);
  }
}

test("J10: the Timeline, Decision Compare and sync impact join by ID and survive a cache wipe with Revit closed", async () => {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const root2 = mkdtempSync(join(tmpdir(), "pe-j10-local-2-"));
  const root1 = mkdtempSync(join(tmpdir(), "pe-j10-local-1-"));
  const state2 = join(root2, "state");
  // Real product Work: a fan's airflow (Fans) and the supply sizing velocity (Ducts).
  const fans = bindWork("fans", DOC);
  const ducts = bindWork("duct-systems", DOC);
  const FAN = "UniqueId:fan-uid-9668311";
  /** A stamped field with another value: same author and provenance, a new number. */
  const valued = (field: { edit: object }, value: number) => ({
    ...field,
    edit: { ...field.edit, value },
  });
  // Revit synchronized local 2 before the host ever ran: wall and duct, at the opening's revision 9.
  const s1 = spool(spoolOf(state2), {
    at: at(1),
    after: basis(9, DOC),
    digest: digestOf(BEFORE, 9, DOC),
  });
  let pending: unknown = null;
  let host = await boot(root2, DOC, true, () => pending);
  try {
    // ── 1. A capture at revision 9 with its picture; the crossing through the duct, pinned. ──
    await imported(state2);
    const picture = ductPicture(DOC, 9);
    pending = capture(state2, DOC, 9, BEFORE, picture);
    const captured = await host.http(
      "/call",
      { key: "revit.detail.space-scene", request: { elementIds: [duct.elementId] } },
      human,
      { document: DOC },
    );
    expect(captured.status, captured.text).toBe(200);
    const obs9 = captured.json.evidence.observationId as string;
    pending = null;
    const apply = async (route: string, path: string[], value: unknown) => {
      const target = encodeURIComponent(DOC);
      const body = { patches: [{ path, value }], expectedRevision: 0, press: randomUUID() };
      const applied = await ok(host, `/pe/route-state/${route}/apply?target=${target}`, body);
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
    };
    await apply("fans", ["equipmentFlows", FAN, "edit"], { value: 400 });
    await apply("duct-systems", ["velocitySupplyFpm", "edit"], { value: 1200 });
    const pin = await ok(host, "/pe/space/pins", {
      selection: { basis: basis(9, DOC), observationIds: [obs9] },
      scene: sha(picture),
      subject: `UniqueId:${duct.uniqueId}`,
      path: CROSSING,
      stationFt: 2.5,
      section: { kind: "plane", axis: "x", offset: 10, keep: "below" },
      camera: { kind: "orbit", pivot: [10, 5.5, 8.5], yaw: 1, elev: 0.6, zoom: 1 },
      measurement: {
        derive: "clearance",
        clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
      },
      omissions: [],
    });
    expect(pin.measurement).toMatchObject({
      by: "host",
      verdict: "full-blocked",
      obstructions: [{ handle: { uniqueId: duct.uniqueId } }],
    });
    const point = await ok(host, "/pe/history", { kind: "captured", document: DOC });

    // ── A: 999 CFM and a pipe. B: a bigger duct, keeping the blocking pin. ──
    const fork = (name: string, pins: string[] = []) =>
      ok(host, "/pe/alternatives", { document: DOC, point: point.id, name, pins });
    const revise = (id: string, work: Array<{ key: unknown; doc: unknown }>) =>
      ok(host, `/pe/alternatives/${id}/work`, { expectedRevision: 0, work });
    const a = await fork("A");
    const b = await fork("B", [pin.id]);
    const baseOf = (route: string) => a.docs.find((d: any) => d.key.route === route).doc;
    const [fansBase, ductsBase] = [baseOf("fans"), baseOf("duct-systems")];
    expect(fansBase.equipmentFlows[FAN]).toMatchObject({ edit: { value: 400, by: "human" } });
    expect(ductsBase.velocitySupplyFpm).toMatchObject({ edit: { value: 1200, by: "human" } });
    const fansA = {
      ...fansBase,
      equipmentFlows: { [FAN]: valued(fansBase.equipmentFlows[FAN], 999) },
    };
    const ductsB = { ...ductsBase, velocitySupplyFpm: valued(ductsBase.velocitySupplyFpm, 900) };
    await revise(a.alternativeId, [
      { key: fans, doc: fansA },
      { key: bindWork(SPACE_PROPOSALS_ROUTE, DOC), doc: { edits: [PIPE] } },
    ]);
    await revise(b.alternativeId, [{ key: ducts, doc: ductsB }]);
    const wireAfterDesign = host.wire.count();

    // The Timeline joins the point, both forks and the pin by ID; B carries why it was rejected.
    const events = await timeline(host);
    const byKind = (kind: string) => events.filter((e) => e.kind === kind);
    expect(byKind("history-point").map((e) => e.target)).toEqual([
      { kind: "point", id: point.id, document: DOC },
    ]);
    expect(byKind("crossing-pin").map((e) => [e.target, e.label])).toEqual([
      [
        { kind: "pin", id: pin.id, verdict: "full-blocked", subject: `UniqueId:${duct.uniqueId}` },
        `Crossing pinned · full-blocked by ${duct.uniqueId}`,
      ],
    ]);
    const forks = Object.fromEntries(byKind("alternative-fork").map((e) => [e.label, e]));
    const rejected = `Pinned crossing ${pin.id} is full-blocked by ${duct.uniqueId}`;
    expect(forks["Alternative B"]!.target).toEqual({
      kind: "alternative",
      id: b.alternativeId,
      revision: 1,
      basePointId: point.id,
      pins: [pin.id],
      reason: rejected,
    });
    expect(forks["Alternative B"]!.detail).toBe(`Rejected: ${rejected}`);
    expect(forks["Alternative A"]!.target).toMatchObject({
      id: a.alternativeId,
      pins: [],
      reason: null,
    });
    expect(byKind("document-sync").map((e) => [e.source.id, e.target.observations])).toEqual([
      [s1, [obs9]],
    ]);

    // ── Decision Compare: the same owner answers HTTP and the Pea CLI. ──
    const ab = {
      document: DOC,
      left: { kind: "alternative", alternativeId: a.alternativeId },
      right: { kind: "alternative", alternativeId: b.alternativeId },
      question: sweep(CROSSING),
    };
    const http = await call(host, "decision.compare", ab);
    expect(stable(await pea(host, "decision.compare", ab))).toBe(stable(http));
    const routes = (view: any) =>
      Object.fromEntries(view.work.map((w: any) => [w.key.route, w.doc]));
    expect(routes(http.left)).toEqual({
      fans: fansA,
      "duct-systems": ductsBase,
      [SPACE_PROPOSALS_ROUTE]: { edits: [PIPE] },
    });
    expect(routes(http.right)).toEqual({ fans: fansBase, "duct-systems": ductsB });
    expect(http.right.pins.map((p: any) => [p.pin.id, p.pin.measurement.verdict])).toEqual([
      [pin.id, "full-blocked"],
    ]);
    expect(http.diff.workChanges.map((c: any) => [c.key.route, c.presence, c.changed])).toEqual([
      [
        "duct-systems",
        "both",
        [{ path: ["velocitySupplyFpm", "edit", "value"], left: 1200, right: 900 }],
      ],
      ["fans", "both", [{ path: ["equipmentFlows", FAN, "edit", "value"], left: 999, right: 400 }]],
      [SPACE_PROPOSALS_ROUTE, "left", []],
    ]);
    // Both sides answer B's crossing over the same base capture through Pe.Space: the duct blocks.
    const spatial = http.diff.measurementChanges.find((m: any) => m.kind === "spatial");
    expect(spatial).toMatchObject({
      left: { status: "answered", verdict: "full-blocked", obstructions: [duct.uniqueId] },
      right: { status: "answered", verdict: "full-blocked", obstructions: [duct.uniqueId] },
      changed: false,
    });
    // A's own pipe is in A's world and not in the point's: the proposal is what blocks there.
    const ap = await call(host, "decision.compare", {
      document: DOC,
      left: { kind: "alternative", alternativeId: a.alternativeId },
      right: { kind: "point", pointId: point.id },
      question: sweep([PIPE.shape.run.start, PIPE.shape.run.end]),
    });
    expect(ap.diff.measurementChanges.find((m: any) => m.kind === "spatial")).toMatchObject({
      left: { verdict: "full-blocked", obstructions: [PIPE.id] },
      right: { verdict: "full-clear", obstructions: [] },
      changed: true,
    });
    // A point of another document is refused by name, never resolved against this one.
    const foreign = await call(host, "decision.compare", { ...ab, document: local1 }, 409);
    expect(foreign.error.code).toBe("selection.document-mismatch");
    // The operation row decodes the request: an unknown side or a non-UUID sync id never runs.
    await call(host, "decision.compare", { ...ab, left: { kind: "today" } }, 400);
    await call(host, "document.sync.impact", { before: "s1", after: s1, document: DOC }, 400);

    // ── Offline at the point, then C forked from it. ──
    const atPoint = await call(
      host,
      "space.query",
      { documentKey: DOC, question: sweep(CROSSING) },
      200,
      {
        "x-pe-history-point": point.id,
      },
    );
    expect([atPoint.status, atPoint.answer.verdict, atPoint.provenance.observationId]).toEqual([
      "answered",
      "full-blocked",
      obs9,
    ]);
    const c = await fork("C");
    expect(c.basePointId).toBe(point.id);
    expect(host.wire.count(), "design reads never ask Revit").toBe(wireAfterDesign);
    await host.close();

    // ── 2. Host down: FE #2 ahead of the sync that brings the beam. ──
    const spoolRoot = spoolOf(state2);
    const first = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    writeFileSync(join(spoolRoot, `${first(1)}.sync.json`), '{"id": "trunc');
    landCapture(spoolRoot, first(1), digestOf(AFTER, 10, DOC));
    const malformedCapture = spool(spoolRoot, {
      at: at(2),
      after: basis(30, DOC),
      capture: null,
      id: first(2),
    });
    writeFileSync(join(spoolRoot, `${malformedCapture}.capture.json`), "{ not json");
    const corruptDigest = spool(spoolRoot, {
      at: at(3),
      after: basis(31, DOC),
      id: first(3),
      digest: digestOf(AFTER, 31, DOC),
    });
    const corrupt = gzipSync(JSON.stringify(digestOf(BEFORE, 31, DOC)));
    writeFileSync(join(spoolRoot, `${corruptDigest}.digest.json.gz`), corrupt);
    const s2 = spool(spoolRoot, {
      at: at(4),
      after: basis(10, DOC),
      digest: digestOf(AFTER, 10, DOC),
    });

    host = await boot(root2, DOC, true, () => pending);
    await imported(state2);
    expect(readdirSync(spoolRoot)).toEqual(["rejected"]);
    expect(readdirSync(join(spoolRoot, "rejected")).sort()).toEqual(
      [".capture.json", ".digest.json.gz", ".sync.json"].map((s) => `${first(1)}${s}`),
    );
    const rows = Object.fromEntries(syncRows(host.dbPath).map((r) => [r.id, r]));
    for (const id of [malformedCapture, corruptDigest])
      expect([rows[id].capture.outcome, rows[id].capture.blob, rows[id].capture.contentId]).toEqual(
        ["failed", null, null],
      );
    expect(rows[s2].capture.outcome).toBe("captured");
    expect(createCasStore(join(state2, "blobs")).has(sha(corrupt))).toBe(false);

    // Revit captures the synchronized world at the beam sync's own basis.
    pending = capture(state2, DOC, 10, AFTER);
    const recaptured = await host.http(
      "/call",
      { key: "revit.detail.space-scene", request: { elementIds: [beam.elementId] } },
      human,
      { document: DOC },
    );
    expect(recaptured.status, recaptured.text).toBe(200);
    const obs10 = recaptured.json.evidence.observationId as string;
    pending = null;
    const wireBeforeImpact = host.wire.count();
    const impact = await call(host, "document.sync.impact", {
      before: s1,
      after: s2,
      document: DOC,
    });
    expect(impact).toMatchObject({
      status: "compared",
      afterBasis: basis(10, DOC),
      arrived: [{ uniqueId: beam.uniqueId, elementId: beam.elementId }],
      departed: [],
      moved: [],
      observation: { observationIds: [obs10] },
      observationGap: null,
    });
    expect(impact.affectedAlternatives).toEqual([
      {
        alternative: { id: a.alternativeId, name: "A", revision: 1, basePointId: point.id },
        findings: [
          {
            uniqueId: beam.uniqueId,
            elementId: beam.elementId,
            change: "arrived",
            effect: "now-blocks",
            edit: PIPE.id,
            pin: null,
            verdict: "full-blocked",
            minClearanceFt: expect.any(Number),
            reason: expect.stringContaining(
              `arrived element ${beam.uniqueId} (#303) now blocks edit ${PIPE.id} of alternative A: full-blocked`,
            ),
          },
        ],
        checks: [
          expect.objectContaining({ kind: "edit", id: PIPE.id, obstructions: [beam.uniqueId] }),
        ],
      },
    ]);
    const others = Object.fromEntries(
      impact.otherAlternatives.map((o: any) => [o.alternative.name, o]),
    );
    expect(others.B).toMatchObject({
      status: "unaffected",
      checks: [{ kind: "pin", id: pin.id, verdict: "full-blocked", obstructions: [duct.uniqueId] }],
    });
    expect(others.C).toMatchObject({ status: "unaffected", checks: [] });
    expect(host.wire.count(), "impact never asks Revit").toBe(wireBeforeImpact);
    await host.close();

    // Local 1, its own store: it synchronized the same beam. Joined by uniqueId, never by key.
    const state1 = join(root1, "state");
    const l1a = spool(spoolOf(state1), {
      at: at(1),
      after: basis(4, local1),
      digest: digestOf(BEFORE, 4, local1),
    });
    const l1b = spool(spoolOf(state1), {
      at: at(3),
      after: basis(5, local1),
      digest: digestOf(AFTER, 5, local1),
    });
    const one = await boot(root1, local1, false);
    try {
      await imported(state1);
      const own = await call(one, "document.sync.compare", { before: l1a, after: l1b });
      expect(own.arrived).toEqual(impact.arrived);
      expect((await timeline(one, DOC)).filter((e) => e.kind === "document-sync")).toEqual([]);
      // Local 2's syncs are not in local 1's store: a named gap, never another local's rows.
      const missing = await call(one, "document.sync.compare", { before: s1, after: s2 });
      expect([missing.status, missing.gaps.map((g: any) => g.reason)]).toEqual([
        "gap",
        Array(2).fill("No sync occurrence with this ID is stored."),
      ]);
      expect(one.wire.count()).toBe(0);
    } finally {
      await one.close();
    }

    // ── 3. Host down: identical content, then a missed capture; both delivered twice. ──
    const s3 = spool(spoolRoot, {
      at: at(5),
      after: basis(11, DOC),
      digest: digestOf(AFTER, 11, DOC),
    });
    const s4 = spool(spoolRoot, {
      at: at(6),
      after: basis(12, DOC),
      capture: { id: "", outcome: "failed", reason: MISSED, schema: "pe.sync-capture/1" },
    });
    const s4capture = join(spoolRoot, `${s4}.capture.json`);
    writeFileSync(s4capture, readFileSync(s4capture, "utf8").replace('"id":""', `"id":"${s4}"`));
    const again = readdirSync(spoolRoot)
      .filter((f) => f.startsWith(s3) || f.startsWith(s4))
      .map((f) => [f, readFileSync(join(spoolRoot, f))] as const);
    host = await boot(root2, DOC, false);
    await imported(state2);
    await host.close();
    for (const [f, bytes] of again) writeFileSync(join(spoolRoot, f), bytes);
    host = await boot(root2, DOC, false);
    await imported(state2);
    const ids = syncRows(host.dbPath).map((r) => r.id);
    expect(ids.filter((id) => id === s3 || id === s4)).toHaveLength(2);
    await host.close();

    // Wipe every disposable cache; pe.db and the durable CAS stay.
    expect(host.dbPath.startsWith(join(state2, "cache"))).toBe(false);
    for (const name of ["cache", "disposable", "cache.db", "cache.db-wal", "cache.db-shm"])
      rmSync(join(state2, name), { recursive: true, force: true });
    host = await boot(root2, DOC, false);
    const syncs = (await timeline(host)).filter((e) => e.kind === "document-sync");
    const label = (id: string) => syncs.find((e) => e.source.id === id)?.label;
    expect(label(s3)).toBe("Sync succeeded · same content as the previous capture · by kait");
    expect(label(s4)).toBe("Sync succeeded · gap · capture failed · by kait");
    expect(syncs.find((e) => e.source.id === s4)?.at).toBe(Date.parse(at(6)));
    expect(await call(host, "document.sync.compare", { before: s2, after: s3 })).toMatchObject({
      status: "compared",
      arrived: [],
      departed: [],
      moved: [],
      changed: [],
    });
    for (const [key, request] of [
      ["document.sync.compare", { before: s3, after: s4 }],
      ["document.sync.impact", { before: s3, after: s4, document: DOC }],
    ] as const)
      expect(await call(host, key, request)).toMatchObject({
        status: "gap",
        gaps: [
          {
            occurrenceId: s4,
            at: at(6),
            reason: `This sync retained no capture (failed: ${MISSED}).`,
          },
        ],
      });
    // Same content, but nothing was captured at s3's basis: A is unknown, never called clear.
    const unswept = await call(host, "document.sync.impact", {
      before: s2,
      after: s3,
      document: DOC,
    });
    expect(unswept.observationGap).toMatch(/No Space capture was taken/);
    expect(unswept.otherAlternatives.find((o: any) => o.alternative.name === "A").status).toBe(
      "unknown",
    );

    const after = await timeline(host);
    expect(after.filter((e) => e.kind === "history-point").map((e) => e.target.id)).toEqual([
      point.id,
    ]);
    expect(after.find((e) => e.target?.id === b.alternativeId)?.target.reason).toBe(rejected);
    expect(stable(await call(host, "decision.compare", ab))).toBe(stable(http));
    expect(
      stable(
        await call(host, "space.query", { documentKey: DOC, question: sweep(CROSSING) }, 200, {
          "x-pe-history-point": point.id,
        }),
      ),
    ).toBe(stable(atPoint));
    const reread = await host.get(`/pe/space/pins/${pin.id}`, human);
    expect(reread.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(reread.bytes))).toMatchObject({
      pin: { id: pin.id },
      gaps: [],
    });
    expect(host.wire.count(), "Revit closed: no exchange").toBe(0);
  } finally {
    await host.close().catch(() => undefined);
    retireContext(human);
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
}, 180_000);
