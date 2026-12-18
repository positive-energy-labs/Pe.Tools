/**
 * Cutover Track 3 · Detached rehearsal worker saved-file identity (`own-cut-astra-worker-basis`).
 *
 * Real desktop host (`bootSpaceHost`), real on-disk model file, real `pe.db`, real `RehearsalWorker`
 * supervisor with `scriptedCli` (only `pe-revit` process spawn replaced). Zero mocks.
 *
 * - Detached runs bind to immutable saved-file identity (path + year + sizeBytes + mtimeMs + sha256).
 * - Resaving or replacing the model at the same path (including same size + same mtime, different
 *   bytes) recycles the warm worker (`session stop --force`, `session start`, `doc open --detach`)
 *   instead of reusing an earlier save, and durably stamps the new `savedFile` on the outcome row.
 * - Unchanged bytes at the same path reuse the warm worker (`op run` only).
 * - When the saved file cannot be read on disk, detached dispatch refuses cleanly
 *   (`rehearsal.worker-basis-unresolved`) without touching the worker.
 */
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { ok, opRunOk, scriptedCli } from "./j9-worker-cli.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE, sha } from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const RECIPE_SHA = sha(new TextEncoder().encode("worker-saved-file-basis-recipe"));
const verbs = (calls: ReadonlyArray<string>) =>
  calls.map((c) => c.split(" ").slice(0, 2).join(" "));

const fileIdentity = (path: string, year: number, bytes: Buffer) => {
  const st = statSync(path);
  return {
    path,
    year,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

const runRow = (stateDir: string, runId: string) => {
  const found = readdirSync(stateDir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path === "pe.db" || path.endsWith("/pe.db"),
  );
  const db = new DatabaseSync(join(stateDir, found[0]!), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT value FROM kv WHERE ns = 'rehearsal_run' AND key = ?")
      .get(runId) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, unknown>) : null;
  } finally {
    db.close();
  }
};

test("own-cut-astra-worker-basis: same-path resave recycles warm worker, stamps saved-file identity, and missing file refuses unresolved", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-cut-worker-basis-"));
  const modelPath = join(stateRoot, "Chadds.rvt");
  const v1Bytes = Buffer.from("RVT-SAVE-V1-ORIGINAL-BYTES", "utf8");
  writeFileSync(modelPath, v1Bytes);
  const v1 = fileIdentity(modelPath, 2026, v1Bytes);

  const cli = scriptedCli();
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    docPath: modelPath,
    fence: FENCE,
    sessions: true,
    rehearsalWorkerCli: cli.layer,
    // Person's workshared document: native refuses in place so dispatch routes to detached worker.
    reply: (key, body) => {
      if (key !== "rehearsal.native-run") return null;
      const req = body as { run: string; alternative: { id: string; revision: number } };
      return rehearsalOutcome(
        {
          run: req.run,
          recipeSha256: RECIPE_SHA,
          alternative: req.alternative,
          documentKey: DOC,
          openingFence: FENCE,
          createdUniqueIds: [],
        },
        {
          method: null,
          state: "refused",
          route: {
            kind: "refused",
            reason: "workshared-file-central",
            detail: "Workshared document requires detached worker.",
          },
          restoration: {
            opened: false,
            revisionBefore: 5,
            revisionAfter: 5,
            opaque: false,
            confirmed: false,
            residue: [],
            checksPerformed: ["not-opened"],
          },
          systems: [],
          reason: "Workshared document requires detached worker.",
        },
      );
    },
  });

  try {
    const p0 = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
    const alt = await host.http(
      "/pe/alternatives",
      { document: DOC, point: p0.json.id, name: "WorkerBasis" },
      human,
    );
    expect([p0.status, alt.status]).toEqual([200, 200]);
    const alternative = { id: alt.json.alternativeId as string, revision: 0 };

    const workerOutcome = (runId: string) =>
      rehearsalOutcome({
        run: runId,
        recipeSha256: RECIPE_SHA,
        alternative,
        documentKey: "doc-detached-copy",
        openingFence: { incarnationId: "inc-w", openId: "open-w", keyEpoch: 1 },
        createdUniqueIds: [],
      });

    // ── Run 1: cold start on v1 bytes at modelPath. ──
    const run1 = crypto.randomUUID();
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", opRunOk(workerOutcome(run1)));
    const res1 = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "duct-heal", alternative, run: run1 } },
      human,
      { document: DOC },
    );
    expect(res1.status, res1.text).toBe(200);
    expect(verbs(cli.calls)).toEqual(["session start", "doc open", "op run"]);

    // ── Run 2: resave DIFFERENT bytes at the SAME path -> must recycle warm worker, not reuse. ──
    const pinnedTime = new Date(1_700_000_100_000);
    const v2Bytes = Buffer.from("RVT-SAVE-V2-UPDATED-MODEL-WITH-BEAM", "utf8");
    writeFileSync(modelPath, v2Bytes);
    utimesSync(modelPath, pinnedTime, pinnedTime);
    const v2 = fileIdentity(modelPath, 2026, v2Bytes);
    expect(v2.sha256).not.toBe(v1.sha256);

    cli.calls.length = 0;
    const run2 = crypto.randomUUID();
    cli.script("session stop", ok());
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", opRunOk(workerOutcome(run2)));
    const res2 = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "duct-heal", alternative, run: run2 } },
      human,
      { document: DOC },
    );
    expect(res2.status, res2.text).toBe(200);
    expect(verbs(cli.calls)).toEqual(["session stop", "session start", "doc open", "op run"]);
    expect(cli.calls[0]).toMatch(/--id pe-rehearsal-worker .*--force/);
    expect(cli.calls[2]).toContain(`doc open ${modelPath}`);
    expect(cli.calls[2]).toContain("--detach");
    expect(runRow(host.stateDir, run1)?.savedFile).toEqual(v1);
    expect(runRow(host.stateDir, run2)?.savedFile).toEqual(v2);

    // ── Run 3: overwrite same path with SAME size & SAME mtime, different bytes -> sha256 differs -> must recycle. ──
    const v3Bytes = Buffer.from("RVT-SAVE-V3-UPDATED-MODEL-WITH-DUCT", "utf8");
    expect(v3Bytes.byteLength).toBe(v2Bytes.byteLength);
    writeFileSync(modelPath, v3Bytes);
    utimesSync(modelPath, pinnedTime, pinnedTime);
    const v3 = fileIdentity(modelPath, 2026, v3Bytes);
    expect([v3.sizeBytes, v3.mtimeMs]).toEqual([v2.sizeBytes, v2.mtimeMs]);
    expect(v3.sha256).not.toBe(v2.sha256);

    cli.calls.length = 0;
    const run3 = crypto.randomUUID();
    cli.script("session stop", ok());
    cli.script("session start", ok());
    cli.script("doc open", ok());
    cli.script("op run", opRunOk(workerOutcome(run3)));
    const res3 = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "duct-heal", alternative, run: run3 } },
      human,
      { document: DOC },
    );
    expect(res3.status, res3.text).toBe(200);
    expect(verbs(cli.calls)).toEqual(["session stop", "session start", "doc open", "op run"]);
    expect(runRow(host.stateDir, run3)?.savedFile).toEqual(v3);

    // ── Run 4: unchanged file at same path -> warm worker IS reused (`op run` only). ──
    cli.calls.length = 0;
    const run4 = crypto.randomUUID();
    cli.script("op run", opRunOk(workerOutcome(run4)));
    const res4 = await host.http(
      "/call",
      { key: "rehearsal.run", request: { kind: "duct-heal", alternative, run: run4 } },
      human,
      { document: DOC },
    );
    expect(res4.status, res4.text).toBe(200);
    expect(verbs(cli.calls)).toEqual(["op run"]);
    expect(runRow(host.stateDir, run4)?.savedFile).toEqual(v3);

    // ── Run 5: file removed/unreadable -> refused cleanly before touching worker. ──
    unlinkSync(modelPath);
    cli.calls.length = 0;
    const res5 = await host.http(
      "/call",
      {
        key: "rehearsal.run",
        request: { kind: "duct-heal", alternative, run: crypto.randomUUID() },
      },
      human,
      { document: DOC },
    );
    expect([res5.status, res5.json?.error?.code], res5.text).toEqual([
      409,
      "rehearsal.worker-basis-unresolved",
    ]);
    expect(cli.calls).toEqual([]);
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);
