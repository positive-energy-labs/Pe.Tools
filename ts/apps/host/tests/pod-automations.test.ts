import { openPeDb } from "@pe/host-internal/sqlite";
import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { readObserved } from "../src/observed.ts";
import { listPackages, type AdmittedPackage } from "../src/pod-index.ts";
import {
  createPodAutomations,
  isAtDue,
  localDayKey,
  scopeAllowsAutoRun,
  verifyWebhookAuth,
  type AutomationDescriptor,
} from "../src/pod-jobs.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePod(id: string, entrypoints: AdmittedPackage["entrypoints"]): AdmittedPackage {
  return {
    id,
    name: id,
    version: "1.0.0",
    folder: id,
    directory: `/pods/${id}`,
    entrypoints,
    members: [],
    diagnostics: [],
    contributions: [],
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pod-automations pure schedule and scope rules", () => {
  it("evaluates at + catchUp across weekdays and laptop sleep", () => {
    const at = { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: true };
    const mondayBefore = new Date(2026, 11, 28, 16, 59, 0);
    expect(isAtDue(at, mondayBefore, null).due).toBe(false);

    const mondayLate = new Date(2026, 11, 28, 20, 30, 0);
    const lateCheck = isAtDue(at, mondayLate, null);
    expect(lateCheck).toEqual({
      due: true,
      dayKey: localDayKey(mondayLate),
      catchUp: true,
    });
    expect(isAtDue(at, mondayLate, lateCheck.dayKey).due).toBe(false);

    const noCatchUp = { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: false };
    expect(isAtDue(noCatchUp, mondayLate, null).due).toBe(false);
    expect(isAtDue(noCatchUp, new Date(2026, 11, 28, 17, 5, 0), null).due).toBe(true);

    const sunday = new Date(2026, 11, 27, 18, 0, 0);
    expect(isAtDue(at, sunday, null).due).toBe(false);
  });

  it("gates project and firm scopes by enrolled runner scopes", () => {
    expect(scopeAllowsAutoRun("user", [])).toBe(true);
    expect(scopeAllowsAutoRun("project", [])).toBe(false);
    expect(scopeAllowsAutoRun("firm", [])).toBe(false);
    expect(scopeAllowsAutoRun("firm", ["firm"])).toBe(true);
    expect(scopeAllowsAutoRun("project", ["firm"])).toBe(false);
  });

  it("verifies both Bearer and HMAC-SHA256 webhook credentials", () => {
    const token = "super-secret-token";
    const body = Buffer.from('{"hello":"world"}', "utf8");
    expect(verifyWebhookAuth(token, { authorization: `Bearer ${token}` }, body)).toBe(true);
    expect(verifyWebhookAuth(token, { authorization: "Bearer wrong" }, body)).toBe(false);
    const sig = createHmac("sha256", token).update(body).digest("hex");
    expect(verifyWebhookAuth(token, { "x-pe-signature-256": `sha256=${sig}` }, body)).toBe(true);
    expect(verifyWebhookAuth(token, { "x-pe-signature-256": "sha256=deadbeef" }, body)).toBe(false);
  });
});

describe("pod.json manifest validation for automations", () => {
  it("admits .ts entrypoints with at, on, and scope and rejects them on .cs entrypoints", async () => {
    const root = makeTempDir("pe-pod-manifest-");
    const goodDir = join(root, "good");
    mkdirSync(join(goodDir, "jobs"), { recursive: true });
    writeFileSync(join(goodDir, "jobs", "watch.ts"), "console.log('ok');\n");
    writeFileSync(
      join(goodDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "good-auto",
        name: "Good Auto",
        version: "1.0.0",
        entrypoints: [
          {
            sourcePath: "jobs/watch.ts",
            name: "Watch",
            at: { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: true },
            on: ["revit.sync", "webhook"],
            scope: "firm",
          },
        ],
      }),
    );

    const badDir = join(root, "bad");
    mkdirSync(join(badDir, "src"), { recursive: true });
    writeFileSync(join(badDir, "src", "Audit.cs"), "public class Audit {}\n");
    writeFileSync(
      join(badDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "bad-auto",
        name: "Bad Auto",
        version: "1.0.0",
        entrypoints: [
          {
            sourcePath: "src/Audit.cs",
            name: "Audit",
            on: ["revit.sync"],
          },
        ],
      }),
    );

    const listing = await listPackages({ podsRoots: root, wait: "request" });
    const good = listing.packages.find((p) => p.id === "good-auto");
    expect(good?.entrypoints[0]).toMatchObject({
      sourcePath: "jobs/watch.ts",
      at: { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: true },
      on: ["revit.sync", "webhook"],
      scope: "firm",
    });

    const bad = listing.packages.find((p) => p.id === "bad-auto");
    expect(bad?.entrypoints).toHaveLength(0);
    expect(bad?.diagnostics.some((d) => d.code === "InvalidEntrypoint")).toBe(true);
  });
});

describe("createPodAutomations runtime engine", () => {
  it("enforces scope, catch-up, event dispatch, observed recording, and threadKey persistence", async () => {
    const dir = makeTempDir("pe-auto-db-");
    const db = openPeDb(join(dir, "pe.db"));
    try {
      const runs: { desc: AutomationDescriptor; payload: Record<string, unknown> }[] = [];
      const pods: AdmittedPackage[] = [
        makePod("activity", [
          {
            sourcePath: "jobs/eod-wrapup.ts",
            name: "EOD Wrap-up",
            description: null,
            at: { time: "17:00", weekdays: [1, 2, 3, 4, 5], catchUp: true },
            scope: "user",
          },
          {
            sourcePath: "jobs/firm-qa.ts",
            name: "Firm QA",
            description: null,
            on: ["revit.sync"],
            scope: "firm",
          },
        ]),
      ];

      const threadCalls: unknown[] = [];
      let nextThread = 1;
      const service = createPodAutomations({
        db,
        loadPackages: async () => pods,
        spawnJob: async (desc, payload) => {
          runs.push({ desc, payload });
          return { exitCode: 0, stderr: "" };
        },
        runThread: async (input) => {
          threadCalls.push(input);
          if (input.threadId === "t-1") return { threadId: "t-1", reused: true };
          const threadId = `t-${nextThread++}`;
          return { threadId, reused: false };
        },
      });

      await service.tickNow(new Date(2026, 11, 28, 19, 0, 0));
      await new Promise((r) => setTimeout(r, 20));
      expect(runs.map((r) => r.desc.id)).toEqual(["activity/jobs/eod-wrapup.ts"]);
      expect(runs[0]?.payload).toMatchObject({ trigger: "at", catchUp: true });

      await service.tickNow(new Date(2026, 11, 28, 19, 30, 0));
      await new Promise((r) => setTimeout(r, 20));
      expect(runs).toHaveLength(1);

      service.emitEvent({ kind: "revit.sync", detail: { document: "proj-a.rvt" } });
      await new Promise((r) => setTimeout(r, 20));
      expect(runs).toHaveLength(1);

      await service.configure({ runnerScopes: ["firm"] });
      service.emitEvent({ kind: "revit.sync", detail: { document: "proj-a.rvt" } });
      await new Promise((r) => setTimeout(r, 20));
      expect(runs).toHaveLength(2);
      expect(runs[1]?.desc.id).toBe("activity/jobs/firm-qa.ts");
      expect(runs[1]?.payload).toEqual({ trigger: "revit.sync", document: "proj-a.rvt" });

      const listed = await service.list();
      expect(listed.runnerScopes).toEqual(["firm"]);
      expect(listed.automations).toHaveLength(2);
      expect(listed.automations.every((a) => a.willAutoRun && a.lastStatus === "succeeded")).toBe(
        true,
      );

      const observed = readObserved(db.db, 0, Date.now() + 60_000, Date.now() + 60_000);
      expect(observed.rows.filter((r) => r.from === "pod-automations")).toHaveLength(2);

      const first = await service.runPea({
        threadKey: "pod:activity:eod-wrapup",
        threadMode: "fresh_session",
        title: "Daily Wrap-Up",
        prompt: "Day 1",
      });
      expect(first).toEqual({ threadId: "t-1", reused: false });

      const second = await service.runPea({
        threadKey: "pod:activity:eod-wrapup",
        threadMode: "fresh_session",
        title: "Daily Wrap-Up",
        prompt: "Day 2",
      });
      expect(second).toEqual({ threadId: "t-1", reused: true });
      expect(threadCalls[1]).toMatchObject({ threadId: "t-1", threadMode: "fresh_session" });
    } finally {
      db.close();
    }
  });

  it("authenticates and dispatches /pe/hooks/:podId/:slug webhooks with scope and token checks", async () => {
    const dir = makeTempDir("pe-auto-hook-");
    const db = openPeDb(join(dir, "pe.db"));
    const received: Record<string, unknown>[] = [];
    const pods: AdmittedPackage[] = [
      makePod("ca", [
        {
          sourcePath: "jobs/incoming-rfi.ts",
          name: "Incoming RFI",
          description: null,
          on: ["webhook"],
          scope: "project",
        },
      ]),
    ];
    const service = createPodAutomations({
      db,
      loadPackages: async () => pods,
      spawnJob: async (_desc, payload) => {
        received.push(payload);
        return { exitCode: 0, stderr: "" };
      },
    });
    const server = createServer((req, res) => {
      void service.handleWebhook(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const url = `http://127.0.0.1:${port}/pe/hooks/ca/incoming-rfi?source=procore`;
    try {
      const notRunner = await fetch(url, { method: "POST", body: "{}" });
      expect(notRunner.status).toBe(409);

      await service.configure({ runnerScopes: ["project"] });
      const noToken = await fetch(url, { method: "POST", body: "{}" });
      expect(noToken.status).toBe(401);

      const configured = await service.configure({
        automation: { id: "ca/jobs/incoming-rfi.ts", rotateWebhookToken: true },
      });
      const token = configured.webhookToken!;
      expect(token.length).toBeGreaterThanOrEqual(32);

      const badToken = await fetch(url, {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
        body: "{}",
      });
      expect(badToken.status).toBe(401);

      const body = JSON.stringify({ rfiId: 42, title: "Duct clash at grid B4" });
      const sig = createHmac("sha256", token).update(body).digest("hex");
      const ok = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-signature-256": `sha256=${sig}`,
          cookie: "secret-cookie=drop-me",
        },
        body,
      });
      expect(ok.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        trigger: "webhook",
        query: { source: "procore" },
        body: { rfiId: 42, title: "Duct clash at grid B4" },
      });
      const headers = received[0]?.headers as Record<string, string> | undefined;
      expect(headers?.cookie).toBeUndefined();
      expect(headers?.["x-pe-signature-256"]).toBeUndefined();
    } finally {
      server.close();
      db.close();
    }
  });
});
