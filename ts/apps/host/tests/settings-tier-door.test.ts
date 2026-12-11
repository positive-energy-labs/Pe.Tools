import { bindFile } from "@pe/host-contracts/agent";
import { createServer, type Server } from "node:http";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { buildRuns } from "../src/runs.ts";
import { bootHost } from "./real-server.ts";
import { bridgeCensusIdentity } from "./bridge-census-fixture.ts";
import { hostOwnership, hostPeDb, hostState } from "../src/host-ownership.ts";
import { discoverSdkBridge } from "../src/sdk-bridge-discovery.ts";
import { SdkDriverLive } from "../src/sdk-session.ts";
import { bindWork, workTimelineSchema } from "@pe/host-contracts/agent";

vi.mock("../src/pe-revit-launch.ts", async (original) => ({
  ...(await original<typeof import("../src/pe-revit-launch.ts")>()),
  peRevitLauncher: (await import("./bridge-census-fixture.ts")).bridgeCensusLauncher,
}));

// Mutants: remove the effect adapter, or drop its project pointer. The HTTP receipt fails before writing.
test.each(["firm", "project"] as const)(
  "settings.tiers.write crosses /actions, keeps prior %s bytes and posts one notice",
  async (tier) => {
    const drive = mkdtempSync(join(tmpdir(), "pe-tier-door-"));
    const firm = join(drive, "04 PE Software Files", "Pe.Tools");
    mkdirSync(firm, { recursive: true });
    const pointer = "Projects/target";
    const home = tier === "firm" ? firm : join(drive, pointer, "Pe.Tools");
    mkdirSync(join(home, "Settings"), { recursive: true });
    const path = join(home, "Settings", "ducts.json");
    const prior = Buffer.from('{"criteria":{"allowanceInWg":{"return":0.2}}}\n');
    writeFileSync(path, prior);
    vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
    let sdkServer: Server | undefined;
    const sessionsRoot = join(drive, "sdk-sessions");
    const openId = "target-open";
    const fence = fixtureFence({ openId });
    const documentKey = tier === "project" ? fixtureDocumentKey("project:unsaved:settings") : null;
    if (tier === "project") {
      const token = "settings-tier-door-token";
      const startUtc = new Date(bridgeCensusIdentity.processStartUtcUnixMs).toISOString();
      sdkServer = createServer((req, res) => {
        const handle = async () => {
          const url = req.url ?? "";
          if (url === "/status") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                pid: bridgeCensusIdentity.processId,
                processStartUtc: startUtc,
                revitVersion: 2026,
                instanceId: "tier-door",
                sessionId: bridgeCensusIdentity.sdkSessionId,
                executionOwners: [
                  {
                    assembly: "Pe.App",
                    payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
                    sourceRoot: hostOwnership.sourceRoot,
                    installedRoot: hostOwnership.installedRoot,
                  },
                ],
              }),
            );
            return;
          }
          if (url.startsWith("/events")) {
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            const frame = {
              incarnationId: fence.incarnationId,
              seq: 0,
              documents: [
                {
                  openId,
                  key: documentKey,
                  fence,
                  title: "Target",
                  path: null,
                  window: "windowed",
                  isActive: true,
                  isFamily: false,
                  persistence: "unsaved",
                  changeRevision: 1,
                  stamp: { saves: 0, isModified: false },
                },
              ],
              lineage: [],
              modal: null,
            };
            res.write(
              `id: ${fence.incarnationId}:0\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`,
            );
            return;
          }
          if (url === "/op/run") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString()) as {
              requestId: string;
              key: string;
            };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                requestId: body.requestId,
                key: body.key,
                verdict: "ok",
                result: body.key === "project.home.get" ? { path: pointer } : {},
                touched: { kind: "none" },
              }),
            );
            return;
          }
          res.writeHead(404).end();
        };
        void handle();
      });
      await new Promise<void>((resolve) => sdkServer!.listen(0, "127.0.0.1", resolve));
      const port = (sdkServer.address() as { port: number }).port;
      mkdirSync(sessionsRoot, { recursive: true });
      writeFileSync(
        join(sessionsRoot, `${bridgeCensusIdentity.processId}.json`),
        JSON.stringify({
          pid: bridgeCensusIdentity.processId,
          processStartUtc: startUtc,
          revitVersion: 2026,
          port,
          instanceId: "tier-door",
          token,
        }),
      );
    }
    const host = await bootHost({
      sdkBridgeDiscovery: discoverSdkBridge(sessionsRoot).pipe(
        Effect.provide(SdkDriverLive),
        Effect.provide(NodeServices.layer),
      ),
    });
    try {
      const isolatedRoot = process.env.PE_TEST_HOME_ROOT;
      if (!isolatedRoot) throw Error("Expected isolated test state");
      expect(relative(isolatedRoot, hostPeDb().path)).not.toMatch(/^\.\.(?:[\\/]|$)/);
      let target: unknown = { kind: "host" };
      if (tier === "project") {
        await vi.waitFor(
          async () => {
            const response = await fetch(`${host.base}/call`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-pe-context": host.terminal,
              },
              body: JSON.stringify({ key: "bridge.sessions.list", request: {} }),
            });
            const data = (await response.json()) as {
              sessions?: { openDocuments?: { key?: string; projectHome?: string | null }[] }[];
            };
            const doc = data.sessions?.[0]?.openDocuments?.find((row) => row.key === documentKey);
            expect(doc?.projectHome).toBe(pointer);
          },
          { timeout: 10_000 },
        );
        target = { kind: "document", key: documentKey, fence };
      }
      const headers = { "content-type": "application/json", "x-pe-context": host.terminal };
      if (documentKey) {
        const id = randomUUID();
        await fetch(`${host.base}/actions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id,
            key: "settings.tiers.write",
            target: { kind: "document", key: documentKey },
            input: {
              owner: "ducts",
              tier,
              path: ["criteria", "allowanceInWg", "return"],
              value: 0.35,
              expectedSha256: sha256Hex(prior),
            },
          }),
        });
        const [unfenced] = await (
          await fetch(`${host.base}/actions?id=${id}&wait=10000`, { headers })
        ).json();
        expect(unfenced).toMatchObject({
          state: "failed",
          notDispatched: true,
          error: expect.stringContaining("lacks an exact key and fence"),
        });
        expect(readFileSync(path)).toEqual(prior);
      }
      const id = randomUUID();
      const posted = await fetch(`${host.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id,
          key: "settings.tiers.write",
          target,
          input: {
            owner: "ducts",
            tier,
            changes: [
              { path: ["criteria", "allowanceInWg", "return"], value: 0.35 },
              { path: ["designFriction"], value: 0.09 },
            ],
            expectedSha256: sha256Hex(prior),
          },
        }),
      });
      expect(posted.status, await posted.clone().text()).toBeLessThan(400);
      const settled = await fetch(`${host.base}/actions?id=${id}&wait=10000`, { headers });
      const [receipt] = await settled.json();
      expect(receipt, JSON.stringify(receipt)).toMatchObject({
        state: "succeeded",
        result: { path, priorSha256: sha256Hex(prior) },
      });
      // Mutant H9-refusal: return LocalOpError for a known CAS refusal.
      const refusedId = randomUUID();
      const beforeRefusal = readFileSync(path);
      await fetch(`${host.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: refusedId,
          key: "settings.tiers.write",
          target,
          input: {
            owner: "ducts",
            tier,
            path: ["criteria", "allowanceInWg", "return"],
            value: 0.9,
            expectedSha256: sha256Hex(prior),
          },
        }),
      });
      const [refused] = await (
        await fetch(`${host.base}/actions?id=${refusedId}&wait=10000`, { headers })
      ).json();
      expect(readFileSync(path)).toEqual(beforeRefusal);
      expect(refused).toMatchObject({
        state: "failed",
        notDispatched: true,
        refusal: { kind: "stale" },
        outcome: { state: "stale", reason: expect.stringContaining("changed since it was read") },
      });
      expect(refused.outcome.recovery).not.toBe("retry");
      const invalidId = randomUUID();
      await fetch(`${host.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: invalidId,
          key: "settings.tiers.write",
          target,
          input: {
            owner: "ducts",
            tier,
            changes: [
              { path: ["designFriction"], value: 0.1 },
              { path: ["undeclared"], value: 1 },
            ],
            expectedSha256: sha256Hex(beforeRefusal),
          },
        }),
      });
      const [invalid] = await (
        await fetch(`${host.base}/actions?id=${invalidId}&wait=10000`, { headers })
      ).json();
      expect(invalid).toMatchObject({
        state: "failed",
        status: 422,
        notDispatched: true,
        refusal: { kind: "invalid" },
        outcome: { state: "refused" },
      });
      expect(invalid.outcome.recovery).toBeUndefined();
      expect(readFileSync(path)).toEqual(beforeRefusal);
      const rows = buildRuns(
        {
          works: [],
          machine: null,
          receipts: [{ revision: 1, action: refused }],
        },
        Date.now(),
      );
      expect(rows).toMatchObject([
        {
          group: "failed",
          verb: "stale",
          says: expect.stringContaining("changed since it was read"),
        },
      ]);
      expect(rows.some((row) => row.group === "waits")).toBe(false);
      const bytes = readFileSync(path);
      expect(sha256Hex(bytes)).not.toBe(sha256Hex(prior));
      expect(JSON.parse(bytes.toString())).toMatchObject({
        criteria: { allowanceInWg: { return: 0.35 } },
        designFriction: 0.09,
      });
      expect(receipt.result.sha256).toBe(sha256Hex(bytes));
      expect(readFileSync(join(hostState().blobs, "sha256", sha256Hex(prior)))).toEqual(prior);
      const works = [
        documentKey
          ? bindWork("duct-systems", documentKey)
          : bindFile({ home: "user", path: "Settings/ducts.json" }),
      ];
      const timeline = async () => {
        const response = await fetch(`${host.base}/pe/reads/value`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            read: "work.timeline",
            args: { works },
            subscription: randomUUID(),
            generation: 0,
          }),
        });
        const wire = await response.json();
        expect(wire, JSON.stringify(wire)).toMatchObject({ state: "current" });
        return workTimelineSchema.parse(wire.value.data);
      };
      const query = documentKey
        ? `target=${encodeURIComponent(documentKey)}`
        : "file=user/Settings/ducts.json";
      const route = documentKey ? "duct-systems" : "settings";
      const undo = async (expected: unknown) =>
        (
          await fetch(`${host.base}/pe/route-state/${route}/history?${query}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ direction: "undo", works, expected }),
          })
        ).json();
      // Mutant ST7a-no-restore: acknowledge the undo without restoring prior bytes.
      const shown = (await timeline()).undo;
      expect(shown, JSON.stringify(await timeline())).toMatchObject({
        home: path,
        sha256: sha256Hex(bytes),
      });
      expect(await undo(shown)).toMatchObject({ ok: true });
      expect(readFileSync(path)).toEqual(prior);
      const secondId = randomUUID();
      await fetch(`${host.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: secondId,
          key: "settings.tiers.write",
          target,
          input: {
            owner: "ducts",
            tier,
            path: ["criteria", "allowanceInWg", "return"],
            value: 0.45,
            expectedSha256: sha256Hex(prior),
          },
        }),
      });
      const [second] = await (
        await fetch(`${host.base}/actions?id=${secondId}&wait=10000`, { headers })
      ).json();
      expect(second).toMatchObject({ state: "succeeded" });
      const next = (await timeline()).undo;
      expect(next).not.toBeNull();
      // Mutant ST7a-no-cas: remove the freshness check and restore over an external edit.
      const external = Buffer.from('{"external":true}');
      writeFileSync(path, external);
      expect(await undo(next)).toMatchObject({
        ok: false,
        error: expect.stringContaining("changed since the save"),
      });
      expect(readFileSync(path)).toEqual(external);
    } finally {
      await host.close();
      sdkServer?.closeAllConnections();
      if (sdkServer) await new Promise<void>((resolve) => sdkServer!.close(() => resolve()));
      vi.unstubAllEnvs();
      rmSync(drive, { recursive: true, force: true });
    }
  },
  30000,
);
