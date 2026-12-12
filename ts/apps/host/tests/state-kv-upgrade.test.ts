/**
 * Zero-mock upgrade witness for w4-s3-f: pre-change legacy disk JSON/JSONL files migrate cleanly
 * into `pe.db` `kv` on first open/read/write, never clobber existing `kv` rows, and subsequent
 * writes/deletes stay authoritative in `pe.db` even if legacy files remain or change on disk.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { captureUrl } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { closeAllSharedPeDbs, peDbSchema, sharedPeDb } from "@pe/host-internal/sqlite";
import { and, eq } from "drizzle-orm";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { settle } from "./effect-test.ts";
import { PictureCaptures } from "../src/captures-route.ts";
import { MachineOwner, type MachineSources } from "../src/machine.ts";
import { createPackageLifecycle } from "../src/package-lifecycle.ts";
import { sha256Hex } from "../src/page-artifacts.ts";
import { PageState } from "../src/pages-route.ts";
import { openShellState } from "../src/places.ts";
import {
  bindPackageScanLogger,
  logPackageDiscovery,
  packageScanLog,
} from "../src/pod-discovery-log.ts";
import { readImportRecord, writeImportRecord } from "../src/pod-transfer.ts";
import { openThreadPointers } from "../src/thread-pointers.ts";
import { unreadLeg } from "../src/update-reader.ts";

const cleanup: string[] = [];

function isolatedMachine() {
  const fixtureDir = mkdtempSync(join(tmpdir(), "pe-kv-upgrade-"));
  const root = join(fixtureDir, "machine");
  mkdirSync(root, { recursive: true });
  cleanup.push(root);
  return stateTree(root);
}

afterEach(() => {
  closeAllSharedPeDbs();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

function machineSourcesFixture(years: readonly number[]): MachineSources {
  const idleUpdate = {
    plan: null,
    receipt: null,
    requestId: null,
    admittedPlanId: null,
    planLeg: unreadLeg(),
    receiptLeg: unreadLeg(),
    automatic: false,
    pausedVersion: null,
    lifecycle: { state: "idle" as const },
    showUpdateResult: false,
  };
  return {
    actions: async () => [],
    host: () => Effect.fail("unused"),
    peers: () => Effect.succeed([]),
    sessions: () => Effect.succeed([]),
    documents: () => Effect.succeed({ state: "ok", documents: [] }),
    holdings: () => Effect.succeed([]),
    attachments: () => Effect.succeed([]),
    years: () => Effect.succeed(years),
    update: {
      current: () => idleUpdate,
      refresh: async () => idleUpdate,
      apply: async () => idleUpdate,
      announce: () => {},
      setAutomatic: async () => idleUpdate,
      timings: async () => null,
      observe: () => () => {},
      stopping: () => {},
      automaticPending: () => false,
    },
  };
}

describe("w4-s3-f legacy disk JSON/JSONL -> pe.db kv one-time migration", () => {
  test("migrates places.json, notices.json, and shell-incarnation.json and keeps later mutations in pe.db", () => {
    const machine = isolatedMachine();
    mkdirSync(machine.state, { recursive: true });
    const legacyPlacesPath = join(machine.state, "places.json");
    const legacyNoticesPath = join(machine.state, "notices.json");
    const legacyIncarnationPath = join(machine.state, "shell-incarnation.json");

    const savedTab = {
      id: "00000000-0000-4000-8000-000000000101",
      route: "pods",
      document: null,
      work: null,
      fields: {},
      at: "2026-12-01T10:00:00.000Z",
    };
    writeFileSync(
      legacyPlacesPath,
      JSON.stringify({
        format: 2,
        places: [savedTab],
        lineage: { "doc-1": 2 },
        lineageThrough: { "doc-1": 2 },
        saveAs: [],
      }),
    );
    writeFileSync(legacyNoticesPath, JSON.stringify({ seen: { "run-legacy": 4 } }));
    const futureIncarnation = Date.now() + 500_000;
    writeFileSync(legacyIncarnationPath, JSON.stringify(futureIncarnation));

    const first = openShellState(machine);
    const read1 = first.read();
    expect(read1.Places.outcome).toEqual({ kind: "success", value: { places: [savedTab] } });
    expect(read1.Runs.outcome.kind).toBe("success");
    if (read1.Runs.outcome.kind === "success") {
      expect(read1.Runs.outcome.value.seen).toEqual({ "run-legacy": 4 });
    }
    expect(read1.Places.basis.incarnation).toBeGreaterThan(futureIncarnation);

    // Verify migrated rows exist in pe.db kv.
    const db = sharedPeDb(join(machine.state, "pe.db"));
    const shellKeys = db.db
      .select({ key: peDbSchema.kv.key })
      .from(peDbSchema.kv)
      .where(eq(peDbSchema.kv.ns, "shell"))
      .all()
      .map((row) => row.key)
      .sort();
    expect(shellKeys).toEqual(["incarnation", "notices", "places"]);

    // Close the migrated saved tab and mark a new notice seen via shell acts.
    const closed = first.act({ kind: "close-place", id: savedTab.id, reads: {} });
    expect(closed.kind).toBe("place-closed");
    first.project({
      rows: [
        {
          key: "run-new",
          group: "unread",
          revision: 9,
          verb: "done",
          what: "New run",
          where: "Host",
          says: null,
          at: "2026-12-01T10:05:00.000Z",
          url: null,
          act: null,
          threadId: null,
          delivery: "terminal",
          author: null,
          basis: null,
          target: { kind: "host" },
        },
      ],
      delivery: { tray: false, looking: [] },
      Work: { kind: "failure", error: "none" },
      Machine: undefined,
    });
    const afterProject = first.read();
    const seenResult = first.act({
      kind: "see",
      reads: { Runs: afterProject.Runs.basis },
      items: [{ id: "run-new", revision: 9 }],
    });
    expect(seenResult.kind).toBe("committed");

    // Tamper with legacy disk files to prove they are never re-imported after migration.
    writeFileSync(
      legacyPlacesPath,
      JSON.stringify({
        format: 2,
        places: [{ ...savedTab, id: "00000000-0000-4000-8000-000000000999" }],
        lineage: {},
        lineageThrough: {},
        saveAs: [],
      }),
    );
    writeFileSync(legacyNoticesPath, JSON.stringify({ seen: { "run-zombie": 99 } }));

    const reopened = openShellState(machine);
    const read2 = reopened.read();
    expect(read2.Places.outcome).toEqual({ kind: "success", value: { places: [] } });
    expect(read2.Runs.outcome.kind).toBe("success");
    if (read2.Runs.outcome.kind === "success") {
      expect(read2.Runs.outcome.value.seen).toEqual({ "run-legacy": 4, "run-new": 9 });
    }
  });

  test("migrates thread-pointers.json across threads and dismissed pointers never resurrect", () => {
    const machine = isolatedMachine();
    mkdirSync(machine.state, { recursive: true });
    const legacyPath = join(machine.state, "thread-pointers.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        "thread-a": [
          {
            id: "ptr-a1",
            route: "schedules",
            target: "doc:1",
            label: "Mechanical Schedule",
            at: "2026-12-01T10:00:00.000Z",
          },
        ],
        "thread-b": [
          {
            id: "ptr-b1",
            route: "fans",
            target: "doc:2",
            label: "Exhaust Fans",
            at: "2026-12-01T10:01:00.000Z",
          },
        ],
      }),
    );

    const pointers = openThreadPointers(machine, () => true);
    expect(pointers.read("thread-a").pointers.map((p) => p.id)).toEqual(["ptr-a1"]);
    expect(pointers.read("thread-b").pointers.map((p) => p.id)).toEqual(["ptr-b1"]);

    // Dismiss thread-a's pointer so its list becomes empty, then tamper with legacy file.
    expect(pointers.dismiss("thread-a", "ptr-a1").pointers).toEqual([]);
    writeFileSync(
      legacyPath,
      JSON.stringify({
        "thread-a": [
          {
            id: "ptr-zombie",
            route: "schedules",
            target: "doc:9",
            label: "Zombie",
            at: "2026-12-01T10:02:00.000Z",
          },
        ],
      }),
    );

    const reopened = openThreadPointers(machine, () => true);
    expect(reopened.read("thread-a").pointers).toEqual([]);
    expect(reopened.read("thread-b").pointers.map((p) => p.id)).toEqual(["ptr-b1"]);
  });

  test("migrates plugins.json decisions and keeps subsequent toggles in pe.db", async () => {
    const machine = isolatedMachine();
    mkdirSync(machine.state, { recursive: true });
    writeFileSync(
      machine.pluginDecisions,
      JSON.stringify({ "pod:legacy-pod": false, "product:skills": true }),
    );

    const lifecycle = createPackageLifecycle({
      machine,
      packages: async () => ({ packages: [], unreadable: [] }),
    });
    await lifecycle.ready;
    expect(await lifecycle.requireReadableChoices()).toEqual({
      "pod:legacy-pod": false,
      "product:skills": true,
    });

    await lifecycle.setEnabled("product:skills", false);
    await lifecycle.close();

    // Overwrite legacy plugins.json and reopen: pe.db remains authoritative.
    writeFileSync(
      machine.pluginDecisions,
      JSON.stringify({ "pod:legacy-pod": true, "product:skills": true }),
    );
    const reopened = createPackageLifecycle({
      machine,
      packages: async () => ({ packages: [], unreadable: [] }),
    });
    await reopened.ready;
    expect(await reopened.requireReadableChoices()).toEqual({
      "pod:legacy-pod": false,
      "product:skills": false,
    });
    await reopened.close();
  });

  test("migrates host/<service>/revit-years.json and keeps refreshed years in pe.db", async () => {
    const machine = isolatedMachine();
    const yearsState = machine.directory("host", "dev-test");
    mkdirSync(yearsState.path, { recursive: true });
    const legacyPath = join(yearsState.path, "revit-years.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({ years: [2025, 2026], observedAtUtc: "2026-12-01T00:00:00.000Z" }),
    );

    const scope1 = Scope.makeUnsafe();
    try {
      const ctx1 = await settle(
        Layer.buildWithScope(
          MachineOwner.layer(machineSourcesFixture([2026]), { yearsState }),
          scope1,
        ),
      );
      const owner1 = Context.get(ctx1, MachineOwner);
      expect(owner1.current().revit.years).toEqual([2025, 2026]);
      expect(owner1.current().legs.years?.observedAtUtc).toBe("2026-12-01T00:00:00.000Z");

      // Trigger a refresh so [2026] overwrites the migrated value in pe.db.
      await settle(owner1.refresh);
      // Background years check forks into scope; wait briefly for it to persist [2026].
      for (let i = 0; i < 40; i++) {
        if (JSON.stringify(owner1.current().revit.years) === "[2026]") break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(owner1.current().revit.years).toEqual([2026]);
    } finally {
      await settle(Scope.close(scope1, Exit.void));
    }

    // Overwrite legacy revit-years.json with stale data and reopen: pe.db wins.
    writeFileSync(
      legacyPath,
      JSON.stringify({ years: [2024], observedAtUtc: "2025-01-01T00:00:00.000Z" }),
    );
    const scope2 = Scope.makeUnsafe();
    try {
      const ctx2 = await settle(
        Layer.buildWithScope(
          MachineOwner.layer(machineSourcesFixture([2026]), { yearsState }),
          scope2,
        ),
      );
      const owner2 = Context.get(ctx2, MachineOwner);
      expect(owner2.current().revit.years).toEqual([2026]);
    } finally {
      await settle(Scope.close(scope2, Exit.void));
    }
  });

  test("migrates pod-imports/<pod-id>.json provenance and keeps later writes in pe.db", () => {
    const machine = isolatedMachine();
    const importsDir = join(machine.state, "pod-imports");
    mkdirSync(importsDir, { recursive: true });
    const legacyPath = join(importsDir, "sample-pod.json");
    const oldSha = "a".repeat(64);
    const newSha = "b".repeat(64);
    writeFileSync(
      legacyPath,
      JSON.stringify({
        archiveSha256: oldSha,
        archive: "sample-pod.zip",
        date: "2026-12-01T00:00:00.000Z",
      }),
    );

    expect(readImportRecord("sample-pod", { machine })).toEqual({
      archiveSha256: oldSha,
      archive: "sample-pod.zip",
      date: "2026-12-01T00:00:00.000Z",
    });

    writeImportRecord(
      "sample-pod",
      { archiveSha256: newSha, archive: "sample-pod-v2.zip" },
      {
        machine,
      },
    );
    // Rewrite old disk file with stale sha; pe.db must remain authoritative.
    writeFileSync(
      legacyPath,
      JSON.stringify({ archiveSha256: oldSha, archive: "stale.zip", date: "2025-01-01T00:00:00Z" }),
    );
    expect(readImportRecord("sample-pod", { machine })?.archiveSha256).toBe(newSha);
  });

  test("migrates Pages/<slug>/events.jsonl and text.json preserving seq and ignoring torn lines", async () => {
    const machine = isolatedMachine();
    const pageDir = join(machine.state, "authored-page");
    mkdirSync(pageDir, { recursive: true });
    const storage = machine.directory("Pages", "todo");
    mkdirSync(storage.path, { recursive: true });
    const legacyEventsPath = join(storage.path, "events.jsonl");
    const legacyTextPath = join(storage.path, "text.json");

    writeFileSync(
      legacyEventsPath,
      [
        JSON.stringify({
          seq: 1,
          at: "2026-12-01T00:00:01.000Z",
          origin: "person",
          document: null,
          event: { type: "add", title: "First" },
        }),
        "{torn-json-tail",
        JSON.stringify({
          seq: 3,
          at: "2026-12-01T00:00:03.000Z",
          origin: "page",
          document: null,
          event: { type: "add", title: "Third" },
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(legacyTextPath, JSON.stringify({ seq: 3, text: "# Legacy Todo" }));

    const state1 = new PageState(pageDir, storage);
    const migratedRows = await state1.rows();
    expect(migratedRows.map((row) => row.seq)).toEqual([1, 3]);
    expect(state1.projection()).toEqual({ seq: 3, text: "# Legacy Todo" });

    // Append continues from seq 3 -> seq 4 and updates text projection in pe.db.
    const appended = await state1.append({ type: "add", title: "Fourth" }, "person", null);
    expect(appended.seq).toBe(4);
    expect(await state1.writeText({ seq: 4, text: "# Updated Todo" })).toBe(true);

    // Overwrite legacy disk files and reopen PageState: pe.db wins.
    writeFileSync(legacyEventsPath, "");
    writeFileSync(legacyTextPath, JSON.stringify({ seq: 1, text: "# Stale" }));
    const state2 = new PageState(pageDir, storage);
    expect((await state2.rows()).map((row) => row.seq)).toEqual([1, 3, 4]);
    expect(state2.projection()).toEqual({ seq: 4, text: "# Updated Todo" });
  });

  test("migrates captures/receipts.jsonl, preserves order/byte accounting, and appends in pe.db", async () => {
    const machine = isolatedMachine();
    const capturesDir = machine.directory("captures");
    mkdirSync(capturesDir.path, { recursive: true });
    const legacyPath = join(capturesDir.path, "receipts.jsonl");

    const sha1 = "1".repeat(64);
    const sha2 = "2".repeat(64);
    const legacy1 = {
      id: "00000000-0000-4000-8000-000000000001",
      sha: sha1,
      at: "2026-12-01T00:00:01.000Z",
      byteSize: 120,
      url: captureUrl(sha1),
      origin: "human",
      document: { title: "Model A" },
      view: { name: "Level 1" },
      focus: null,
      registration: null,
      marks: [],
    };
    const legacy2 = {
      id: "00000000-0000-4000-8000-000000000002",
      sha: sha2,
      at: "2026-12-01T00:00:02.000Z",
      byteSize: 240,
      url: captureUrl(sha2),
      origin: "agent",
      document: { title: "Model B" },
      view: { name: "Level 2" },
      focus: null,
      registration: null,
      marks: [],
    };
    writeFileSync(
      legacyPath,
      [JSON.stringify(legacy1), "not-json", JSON.stringify(legacy2)].join("\n") + "\n",
    );

    const captures1 = new PictureCaptures(capturesDir, 1024 * 1024, () =>
      Date.parse("2026-12-02T00:00:00.000Z"),
    );
    const listed1 = await captures1.list();
    expect(listed1.map((r) => r.sha)).toEqual([sha2, sha1]);

    const kept = await captures1.keep(TINY_PNG, {
      origin: "human",
      document: { title: "Model C" },
      view: { name: "Level 3" },
      focus: null,
      registration: null,
      marks: [],
    });
    expect(kept.sha).toBe(sha256Hex(TINY_PNG));

    // Delete legacy file and reopen: all 3 receipts live in pe.db newest-first.
    rmSync(legacyPath);
    const captures2 = new PictureCaptures(capturesDir, 1024 * 1024, () => Date.now());
    expect((await captures2.list()).map((r) => r.sha)).toEqual([kept.sha, sha2, sha1]);
  });

  test("migrates host/<service>/log/pod-discovery.jsonl and appends subsequent diagnostics in pe.db", async () => {
    const machine = isolatedMachine();
    const logDir = machine.directory("host", "dev-log", "log");
    mkdirSync(logDir.path, { recursive: true });
    const legacyPath = join(logDir.path, "pod-discovery.jsonl");
    writeFileSync(
      legacyPath,
      [
        JSON.stringify('2026-12-01T00:00:01.000Z Pod folder scan start folder="/a"'),
        JSON.stringify('2026-12-01T00:00:02.000Z Pod folder scan end folder="/a" outcome=ok'),
      ].join("\n") + "\n",
    );

    const logged: string[] = [];
    const flush = bindPackageScanLogger((msg) => logged.push(msg), packageScanLog.in(logDir));
    logPackageDiscovery('Pod folder scan start folder="/b"');
    await flush();

    // Tamper with legacy disk file and re-bind: pe.db rows must stay unchanged and never re-import.
    writeFileSync(legacyPath, `${JSON.stringify("zombie-line")}\n`);
    const flush2 = bindPackageScanLogger((msg) => logged.push(msg), packageScanLog.in(logDir));
    await flush2();

    const db = sharedPeDb(join(machine.state, "host", "dev-log", "pe.db"));
    const rows = db.db
      .select({ value: peDbSchema.kv.value })
      .from(peDbSchema.kv)
      .where(eq(peDbSchema.kv.ns, "pod-discovery-log"))
      .orderBy(peDbSchema.kv.key)
      .all()
      .map((row) => JSON.parse(row.value) as string);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('folder="/a"');
    expect(rows[1]).toContain("outcome=ok");
    expect(rows[2]).toContain('folder="/b"');
    expect(rows.some((line) => line.includes("zombie-line"))).toBe(false);
  });

  test("fails safely on corrupt legacy files and never clobbers pre-existing pe.db kv rows", () => {
    const machine = isolatedMachine();
    mkdirSync(machine.state, { recursive: true });

    // Pre-populate pe.db kv for pod-imports/kept BEFORE a legacy disk file exists.
    const existingSha = "c".repeat(64);
    const db = sharedPeDb(join(machine.state, "pe.db"));
    db.db
      .insert(peDbSchema.kv)
      .values({
        ns: "pod-imports",
        key: "kept",
        value: JSON.stringify({ archiveSha256: existingSha, archive: "kept.zip" }),
      })
      .run();

    mkdirSync(join(machine.state, "pod-imports"), { recursive: true });
    writeFileSync(
      join(machine.state, "pod-imports", "kept.json"),
      JSON.stringify({ archiveSha256: "d".repeat(64), archive: "legacy.zip" }),
    );
    writeFileSync(join(machine.state, "pod-imports", "corrupt.json"), "{not-valid-json");

    expect(readImportRecord("kept", { machine })?.archiveSha256).toBe(existingSha);
    expect(readImportRecord("corrupt", { machine })).toBeUndefined();

    // Corrupt legacy file was marked migrated so it won't be re-parsed repeatedly.
    const migrated = db.db
      .select({ value: peDbSchema.kv.value })
      .from(peDbSchema.kv)
      .where(and(eq(peDbSchema.kv.ns, "kv-migrated"), eq(peDbSchema.kv.key, "pod-imports/corrupt")))
      .get();
    expect(migrated?.value).toBe("1");
  });
});
