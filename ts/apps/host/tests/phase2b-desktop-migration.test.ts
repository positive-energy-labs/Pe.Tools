import {
  bindWork,
  commandCatalogAxes,
  instancesActions,
  documentKeySchema,
  type Caller,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { workAuthor } from "@pe/host-core/identity";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { buildCapabilities } from "@pe/product-catalog/capability-rows";
import { commandLeafRefusal } from "../src/fleet-helpers.ts";
import { operationRows } from "../src/ops-catalog.ts";
import { scriptSourceRevision } from "../src/script-revision.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import type { CloudVersion } from "../src/cloud-version.ts";
/**
 * Wave 2 Phase 2b zero-mock desktop migration witnesses:
 * 1. `readFleet` D-011 document-target forwarding and stale-fence refusal.
 * 2. `PUR-003`: `cloudVersionDownloader` wired with APS token provider over a real local HTTP server.
 * 3. `Findings`: `FindingsRuntime` (`clock` & `ids`) injected through the Host Layer (zero module globals).
 * 4. `instances`: contributed `pe-revit-cli` steps (stamping, desktop `verifyDocumentFence` fail-closed,
 *    persisted request-ID `opState` recovery, persisted request-ID `cancel`) and lifecycle admission.
 * 5. Pod member (`pod.member.write` create-only + `pod.member.save` CAS) through `HomesService.apply`:
 *    stale-CAS 409 refusal and `HomesService.undo(seq)` restoration.
 */
import { NodeFileSystem } from "@effect/platform-node";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { FINDING_KINDS, type SheetSlotData } from "@pe/host-contracts/agent/slots";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { DOCUMENT_IDENTITY_AUTHORITY, productPathNames } from "@pe/host-contracts/contracts";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  HostContributions,
  Refused,
  RequestIdentity,
  RevitFleet,
  RevitTransport,
  RunRegistry,
  TransportLost,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
  type FleetRoster,
  type RequestIdentityValue,
  type RevitSessionRef,
  type StepContribution,
  type WireRequest,
} from "@pe/host-core";
import { homesServiceLayer } from "@pe/host-core/homes";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { RouteWorkspace, type RouteWorkspaceRegistration } from "@pe/runtime";
import { Context, Deferred, Effect, Exit, Layer, Queue, Scope, Stream } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { cloudVersionDownloader } from "../src/cloud-version.ts";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { desktopHostLayer, localPortsLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { readFleet } from "../src/fleet-helpers.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { homeWriteLog, undoHome, type HomesServices } from "../src/home-apply.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { makeRevitLaunchStep } from "../src/local/contributions.ts";
import { MachineOwner, type AttachmentRead, type MachineSources } from "../src/machine.ts";
import { settingsFileExecutors } from "../src/settings-file-work.ts";
import { saveMember, writeMember } from "../src/settings.ts";
import { findingsExecutors, FindingsRuntime } from "../src/slots/findings.ts";
import { sheetExecutors } from "../src/slots/sheet.ts";
import { settingsGatewayLocal } from "../src/tiered-settings.ts";
import { settle } from "./effect-test.ts";

const makeTestMachineLayer = (overrides: { attachments?: readonly AttachmentRead[] }) => {
  const sources: MachineSources = {
    events: Stream.never,
    host: () =>
      Effect.succeed({
        serviceName: "test",
        instanceId: "inst-test",
        lane: "dev",
        version: "0.0.0",
        sourceRoot: null,
        url: "http://127.0.0.1:0",
        pid: process.pid,
        processStartUtc: "2026-12-13T10:00:00.000Z",
        autostart: null,
      } as never),
    peers: () => Effect.succeed([]),
    sessions: () => Effect.succeed([]),
    documents: () =>
      Effect.succeed({
        state: "ok",
        documents: [],
      }),
    holdings: () => Effect.succeed({ state: "none", holdings: [] } as never),
    attachments: () => Effect.succeed(overrides.attachments ?? []),
    years: () => Effect.succeed([2026]),
    update: {
      current: () => ({ status: "idle" }) as never,
      check: () => Effect.succeed({ status: "idle" } as never),
      subscribe: () => () => {},
    } as never,
  };
  return MachineOwner.layer(sources, { periodMs: 600_000 });
};

const makeTestTransportLayer = async (opts: {
  sessionId: string;
  incarnationId: string;
  documents: ReadonlyArray<{
    readonly act: DocumentActTarget;
    readonly title: string;
    readonly isActive?: boolean;
  }>;
  exchange: (
    sessionId: string,
    request: WireRequest,
  ) => Effect.Effect<{ readonly status: number; readonly body: Uint8Array }, TransportLost>;
}) => {
  const session: RevitSessionRef = {
    sessionId: opts.sessionId,
    process: { id: 5050, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-test" },
    year: 2026,
    sdkSessionId: "sdk-test",
    buildStamp: "test",
    selector: { lane: "dev", serviceName: null, sourceRoot: null, installedRoot: null },
  };
  const sseQ = await settle(Queue.unbounded<string>());
  await settle(
    Queue.offer(
      sseQ,
      JSON.stringify({
        incarnationId: opts.incarnationId,
        seq: 1,
        documents: opts.documents.map((d, idx) => ({
          openId: d.act.fence.openId,
          key: d.act.key,
          source: d.act.key,
          fence: d.act.fence,
          title: d.title,
          path: `/models/${d.title}`,
          isActive: d.isActive ?? idx === 0,
          isFamilyDocument: false,
          changeRevision: 1,
          projectHome: null,
        })),
      }),
    ),
  );
  return Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.succeed({ sessions: [session], complete: true as const }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.fromQueue(sseQ),
      exchange: opts.exchange,
    }),
  );
};

const jsonWireReply = (payload: unknown, status = 200) => ({
  status,
  body: new TextEncoder().encode(JSON.stringify(payload)),
});

const cleanup: string[] = [];
afterEach(() => {
  closeAllSharedPeDbs();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DOC_KEY = documentKeySchema.parse("doc-phase2b-witness");
const DOC_FENCE = { incarnationId: "inc-2b", openId: "open-2b", keyEpoch: 3 };
const DOC_ACT: DocumentActTarget = { key: DOC_KEY, fence: DOC_FENCE };

const makeRoster = (): FleetRoster => ({
  sessions: [
    {
      sessionId: "revit-2b",
      process: { id: 4242, startUtcUnixMs: 1_700_000_000_000, instanceId: "inst-2b" },
      year: 2026,
      sdkSessionId: "sdk-2b",
      buildStamp: "test",
      selector: { lane: "dev", serviceName: "test", sourceRoot: null, installedRoot: null },
    },
  ],
  documents: [
    {
      sessionId: "revit-2b",
      act: DOC_ACT,
      source: DOC_ACT.key,
      title: "Phase2b.rvt",
      isActive: true,
      changeRevision: 4,
      isFamilyDocument: false,
    },
  ],
  complete: true,
});

// The desktop contribution's real missing-config refusal is the stopping point on Linux.
// File effects and all admission, request ID, refusal and reopen paths use the production owners.
async function copyJournal(
  dir: string,
  downloadVersion?: ReturnType<typeof cloudVersionDownloader>,
) {
  const scope = Scope.makeUnsafe();
  const config = resolveDesktopHostConfig();
  const layer = desktopHostLayer(config, {
    ports: {
      authorityDb: { path: join(dir, "pe.db") },
      cacheDb: { path: join(dir, "cache.db") },
      blobs: { rootDir: join(dir, "blobs") },
      contributions: { steps: [makeRevitLaunchStep()] },
    },
  });
  const ctx = await settle(Layer.build(layer).pipe(Scope.provide(scope)));
  const journal = Context.get(ctx, ActionJournal);
  const identity: RequestIdentityValue = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  };
  const by = await settle(writer(identity).pipe(Effect.provide(ctx)));
  const home = join(dir, "pea-work");
  const open = instancesExecutors({ config, peaWork: home, downloadVersion })["instances.open"]!;
  return {
    home,
    execute: (
      input: unknown,
      id: string = randomUUID(),
      afterBind?: (destination: string) => void,
    ) =>
      settle(
        journal
          .execute(
            afterBind
              ? {
                  ...open,
                  bind: (raw, ctx) =>
                    open.bind(raw, ctx).pipe(
                      Effect.tap(({ footprint }) =>
                        Effect.sync(() => {
                          afterBind(footprint.find((f) => f.kind === "file")!.path);
                        }),
                      ),
                    ),
                }
              : open,
            input,
            by,
            { id },
          )
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
    read: (id: string) => settle(journal.read({ id })),
    close: async () => {
      await settle(Scope.close(scope, Exit.void));
      closeAllSharedPeDbs();
    },
  };
}

const start = { year: "2026", owner: "pea", addins: "off" } as const;
const into = { start };

test("the session copy read belongs to instances.open and stays out of operation and capability discovery", () => {
  const key = "instances.inspect-copy";
  expect(commandCatalogAxes["instances.open"].cost).toBe("Mutation");
  expect(hostOpCatalog.find((op) => op.key === key)).toMatchObject({
    internal: true,
    needs: "nothing",
    effect: "Read",
  });
  expect(commandLeafRefusal(key, undefined)).toContain(key);
  expect(commandLeafRefusal(key, "instances.open")).toBeNull();
  expect(operationRows(hostOpCatalog).some((op) => op.key === key)).toBe(false);
  const keys = buildCapabilities(
    { ops: hostOpCatalog, routes: [], packages: [], skills: [] },
    scriptSourceRevision,
  ).map((row) => row.key);
  expect(keys).toContain("op:instances.open");
  expect(keys).not.toContain(`op:${key}`);
});

test("a disposable opening is explicit, exclusive, and recovered by action ID after SQLite reopen", async () => {
  const dir = makeIsolatedTempDir(join(tmpdir(), "pe-copy-"));
  cleanup.push(dir);
  const source = join(dir, "Project.rvt");
  const bytes = Buffer.from("synthetic disposable file");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(source, bytes);
  const before = statSync(source);
  const input = { source, into, copy: true };
  const id = randomUUID();
  const first = await copyJournal(dir);
  let destination: string;
  let stepId: string;
  try {
    for (const bad of [
      { source, into },
      { ...input, into: { session: { pid: 123 } } },
      { ...input, template: true },
      { ...input, reload: DOC_ACT },
      { ...input, detach: false },
      { ...input, detach: true },
      { ...input, source: "cloud:model" },
      { ...input, source: "relative.rvt" },
      { ...input, source: join(dir, "template.rte") },
    ]) {
      const badId = randomUUID();
      await expect(first.execute(bad, badId)).rejects.toBeInstanceOf(Refused);
      expect(await first.read(badId)).toHaveLength(0);
    }
    expect(readdirSync(dir)).not.toContain("pea-work");
    const [row, retry] = await Promise.all([first.execute(input, id), first.execute(input, id)]);
    expect(row.state).toBe("failed");
    if (row.state === "failed") expect(row.error).toContain("Desktop host config is required");
    expect(row.steps).toHaveLength(1);
    stepId = row.steps[0]!.id;
    expect(retry.steps[0]!.id).toBe(stepId);
    expect(row.consumes).toContainEqual({
      kind: "file",
      probe: { path: source },
      expected: sha256,
    });
    destination = row.effects.find((f) => f.kind === "file")!.path;
    const [slot] = readdirSync(first.home);
    expect(readdirSync(first.home)).toHaveLength(1);
    expect(destination).toBe(join(first.home, slot!, "model.rvt"));
    expect(row.claims).toContainEqual({
      kind: "session-slot",
      selector: { year: start.year, selection: { id: slot } },
    });
    const invocation = z
      .object({
        argv: z.array(z.string()),
        copy: z.object({ sha256: z.string(), path: z.string() }),
      })
      .parse(row.steps[0]!.input);
    expect(invocation.argv[invocation.argv.indexOf("--id") + 1]).toBe(slot);
    expect(invocation.argv[invocation.argv.indexOf("--expect-session") + 1]).toBe("absent");
    expect(invocation.argv).toContain("--background");
    expect(invocation.argv).toContain("--snapshot");
    expect(invocation.argv).not.toContain(source);
    expect(invocation.copy).toEqual({ sha256, path: destination });
    expect(readFileSync(destination)).toEqual(bytes);
    writeFileSync(destination, "edited");
    expect(readFileSync(source)).toEqual(bytes);
    expect(statSync(source).mtimeMs).toEqual(before.mtimeMs);
  } finally {
    await first.close();
  }
  writeFileSync(source, "new source");
  const reopened = await copyJournal(dir);
  try {
    const row = await reopened.execute(input, id);
    expect(row.steps.map((s) => s.id)).toEqual([stepId]);
    expect(row.state).toBe("failed");
    await expect(reopened.execute({ ...input, upgrade: true }, id)).rejects.toMatchObject({
      problem: "action.id-reused",
      status: 409,
    });
    expect(readFileSync(destination, "utf8")).toBe("edited");
    expect(readdirSync(reopened.home)).toHaveLength(1);
    const second = await reopened.execute(input);
    const other = second.effects.find((f) => f.kind === "file")!.path;
    expect(other).not.toBe(destination);
    expect(readFileSync(other, "utf8")).toBe("new source");
    expect(readFileSync(destination, "utf8")).toBe("edited");
  } finally {
    await reopened.close();
  }
});

test("copies refuse changed source bytes, reserved folder collisions, hard links and redirected work roots before SDK dispatch", async () => {
  const dir = makeIsolatedTempDir(join(tmpdir(), "pe-copy-races-"));
  cleanup.push(dir);
  const source = join(dir, "Project.rvt");
  writeFileSync(source, "bound");
  const input = { source, into, copy: true };
  const journal = await copyJournal(dir);
  try {
    const changed = await journal.execute(input, randomUUID(), () =>
      writeFileSync(source, "changed"),
    );
    expect(changed.state).toBe("failed");
    expect(changed.steps).toHaveLength(0);
    if (changed.state === "failed") expect(changed.error).toMatch(/admitted bytes/);
    const collision = await journal.execute(input, randomUUID(), (path) => {
      mkdirSync(dirname(path));
      writeFileSync(path, "unrelated");
    });
    expect(collision.state).toBe("failed");
    expect(collision.steps).toHaveLength(0);
    expect(readFileSync(collision.effects.find((f) => f.kind === "file")!.path, "utf8")).toBe(
      "unrelated",
    );
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const alias = join(dir, "alias.rvt");
    linkSync(source, alias);
    await expect(journal.execute({ ...input, source: alias })).rejects.toMatchObject({
      problem: "file.source",
    });
    const other = join(elsewhere, "other.rvt");
    writeFileSync(other, "unrelated");
    const redirected = join(dir, "redirected");
    mkdirSync(redirected);
    symlinkSync(elsewhere, join(redirected, "pea-work"), "junction");
    const nested = await copyJournal(redirected);
    try {
      const blocked = await nested.execute({ ...input, source: other });
      expect(blocked.state).toBe("failed");
      expect(blocked.steps).toHaveLength(0);
      expect(readdirSync(elsewhere)).toEqual(["other.rvt"]);
    } finally {
      await nested.close();
    }
  } finally {
    await journal.close();
  }
});

test("ordinary open, template, reload and empty background start remain discoverable", () => {
  const parse = instancesActions["instances.open"].input;
  const source = "recent:Hospital";
  expect(parse.parse({ source, into, copy: false }).source).toBe(source);
  expect(parse.parse({ source, into, copy: false, detach: true })).toHaveProperty("detach", true);
  expect(parse.parse({ source, into: { start: { ...start, owner: "you" } } }).source).toBe(source);
  expect(parse.parse({ source: "floor.rte", into, template: true })).toHaveProperty(
    "template",
    true,
  );
  expect(
    parse.parse({ source: DOC_KEY, into: { session: { pid: 1 } }, reload: DOC_ACT }),
  ).toHaveProperty("reload", DOC_ACT);
  expect(instancesActions["instances.start"].input.parse(start)).toEqual(start);
});

describe("Wave 2 Phase 2b desktop migration witnesses (zero mocks)", () => {
  test("readFleet (D-011): forwards matched.act on target.key, preserves null on session-only, and refuses stale fence", async () => {
    const dispatched: Array<{
      readonly key: string;
      readonly sessionId: string;
      readonly target: DocumentActTarget | null;
    }> = [];
    const fleet = {
      roster: Effect.succeed(makeRoster()),
      dispatch: (attempt) => {
        dispatched.push({
          key: attempt.key,
          sessionId: attempt.sessionId,
          target: attempt.target,
        });
        return Effect.succeed({
          outcome: { kind: "succeeded" as const, result: { previewOnly: true, writes: [] } },
          ranOn: attempt.target,
          evidence: null,
        });
      },
      opState: () => Effect.die("unused"),
      cancel: () => Effect.void,
      events: null as never,
    } satisfies RevitFleet["Service"];

    const res = await settle(
      readFleet<{ previewOnly: boolean }>(
        fleet,
        { key: DOC_KEY },
        "ducts.apply.plan",
        { fittings: [] },
        "req-d011-read",
      ),
    );
    expect(res).toEqual({ previewOnly: true, writes: [] });
    expect(dispatched).toEqual([
      { key: "ducts.apply.plan", sessionId: "revit-2b", target: DOC_ACT },
    ]);

    dispatched.length = 0;
    await settle(readFleet(fleet, { session: "revit-2b" }, "host.ops.catalog", {}));
    expect(dispatched[0]?.target).toBeNull();

    dispatched.length = 0;
    const stale = await settle(
      Effect.result(
        readFleet(
          fleet,
          {
            key: DOC_KEY,
            fence: { incarnationId: "inc-2b", openId: "open-old", keyEpoch: 3 },
          },
          "ducts.apply",
          {},
        ),
      ),
    );
    expect(stale._tag).toBe("Failure");
    expect(dispatched).toHaveLength(0);
    if (stale._tag === "Failure") {
      expect(stale.failure).toBeInstanceOf(Refused);
      expect(stale.failure.status).toBe(409);
    }
  });

  test("PUR-003: cloudVersionDownloader acquires immutable cloud version via APS token + local HTTP server and refuses bad lineage", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-pur003-"));
    cleanup.push(dir);
    const projectGuid = "11111111-2222-3333-4444-555555555555";
    const modelGuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const source = `cld://US/{${projectGuid}}Proj/{${modelGuid}}Model.rvt`;
    const version: CloudVersion = {
      projectId: `b.${projectGuid}`,
      itemId: "urn:adsk.wipprod:dm.lineage:item-1",
      versionId: "urn:adsk.wipprod:fs.file:vf.item-1?version=3",
    };
    const payload = Buffer.from("RVT-IMMUTABLE-VERSION-BYTES-v3");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const seenAuth: Array<string | undefined> = [];

    const server = createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      if (req.url?.startsWith("/data/v1/projects/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              type: "versions",
              id: version.versionId,
              attributes: { extension: { data: { projectGuid, modelGuid } } },
              relationships: {
                item: { data: { id: version.itemId } },
                storage: { data: { id: "urn:adsk.objects:os.object:wip.dm.prod/model-v3.rvt" } },
              },
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/oss/v2/buckets/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "complete",
            url: "https://storage.local.test/signed/model-v3.rvt?sig=ok",
          }),
        );
        return;
      }
      if (req.url?.startsWith("/signed/model-v3.rvt")) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected TCP address");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      let requestedScope: string | undefined;
      const aps = {
        token: async (opts?: { scopeProfile?: string }) => {
          requestedScope = opts?.scopeProfile;
          return {
            accessToken: "aps-secret-token-pur003",
            expiresAtUtc: new Date(Date.now() + 3600_000).toISOString(),
            flowKind: "ThreeLeggedConfidential" as const,
            scopeProfile: "AutomationUserContext" as const,
            scopes: ["data:read"],
          };
        },
      };
      // Real local HTTP transport: redirects the signed HTTPS URL onto our local HTTP test server
      // while preserving headers so we assert bearer token NEVER leaks to storage!
      const localFetch: typeof fetch = (input, init) => {
        const raw = input instanceof URL ? input.href : String(input);
        const target = raw.startsWith("https://storage.local.test")
          ? raw.replace("https://storage.local.test", baseUrl)
          : raw;
        return fetch(target, init);
      };
      const download = cloudVersionDownloader(aps, { fetch: localFetch, apiBaseUrl: baseUrl });
      const dest = join(dir, "baseline", "model.rvt");
      const result = await download(source, version, dest);

      expect(requestedScope).toBe("AutomationUserContext");
      expect(result).toEqual({
        version,
        storageId: "urn:adsk.objects:os.object:wip.dm.prod/model-v3.rvt",
        sha256: expectedSha,
        bytes: payload.length,
      });
      expect(readFileSync(dest)).toEqual(payload);
      // APS bearer sent to Data Management + OSS endpoints ONLY, NEVER to signed storage URL!
      expect(seenAuth).toEqual([
        "Bearer aps-secret-token-pur003",
        "Bearer aps-secret-token-pur003",
        undefined,
      ]);

      // Wrong projectGuid fails closed before any network call.
      await expect(
        download(
          source,
          { ...version, projectId: "b.99999999-9999-9999-9999-999999999999" },
          join(dir, "bad.rvt"),
        ),
      ).rejects.toThrow(/APS project must match/);
      expect(seenAuth).toHaveLength(3);
      const journal = await copyJournal(dir, download);
      const input = { source, into, copy: true, cloudVersion: version };
      try {
        for (const bad of [
          { ...input, copy: false },
          { ...input, links: "allow" },
          { ...input, source: dest },
        ])
          await expect(journal.execute(bad)).rejects.toBeInstanceOf(Refused);
        expect(seenAuth).toHaveLength(3);
        const row = await journal.execute(input);
        const path = row.effects.find((f) => f.kind === "file")!.path;
        expect(readFileSync(path)).toEqual(payload);
        expect(readdirSync(dirname(path))).toEqual(["model.rvt"]);
        expect(row.steps[0]!.input).toHaveProperty("copy", {
          path,
          sha256: expectedSha,
          bytes: payload.length,
          storageId: result.storageId,
        });
        expect(seenAuth.slice(3)).toEqual(seenAuth.slice(0, 3));
        const wrong = await journal.execute({
          ...input,
          cloudVersion: { ...version, itemId: "other" },
        });
        expect(wrong.state).toBe("failed");
        if (wrong.state === "failed") expect(wrong.error).toMatch(/lineage/);
        expect(wrong.steps).toHaveLength(0);
        expect(readdirSync(dirname(wrong.effects.find((f) => f.kind === "file")!.path))).toEqual(
          [],
        );
        expect(seenAuth).toHaveLength(7);
      } finally {
        await journal.close();
      }
    } finally {
      server.close();
    }
  });

  test("Findings: clock and ids are injected from Host Layer (FindingsRuntime) through ActionJournal + RouteWorkspace", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-findings-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();
    const config = resolveDesktopHostConfig();
    const coreLayer = desktopHostLayer(config, {
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
      },
    });
    let seq = 0;
    const customFindingsLayer = Layer.succeed(FindingsRuntime, {
      clock: { now: () => "2026-12-13T12:34:56.000Z" },
      ids: { mint: () => `det-id-${++seq}` },
    });
    const ctx = await settle(
      Layer.build(Layer.mergeAll(coreLayer, customFindingsLayer)).pipe(Scope.provide(scope)),
    );
    try {
      const workRead = Context.get(ctx, WorkRead);
      const workWrite = Context.get(ctx, WorkWrite);
      const workRoutes = Context.get(ctx, WorkRoutes);
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);
      const findingsRuntime = Context.get(ctx, FindingsRuntime);

      const workspace = new RouteWorkspace({
        registrations: createRouteRegistrations((effect) =>
          settle(effect.pipe(Effect.provide(ctx))),
        ),
        workRead,
        workWrite,
        workRoutes,
        run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
      });
      await workspace.ready;

      const fleet = { roster: Effect.succeed(makeRoster()) };
      const cmds = findingsExecutors(workspace, fleet, config, findingsRuntime);
      const humanIdentity: RequestIdentityValue = {
        requestId: "req-findings-1",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );
      const exec = (key: string, input: Record<string, unknown>) =>
        settle(
          journal
            .execute(cmds[key]!, input, by, { target: { kind: "document", ...DOC_ACT } })
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        );

      const sayReceipt = await exec("findings.say", {
        subject: subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("elem-42") }),
        kind: "claim",
        text: "Check diffuser CFM",
      });
      expect(sayReceipt.state).toBe("succeeded");
      if (sayReceipt.state === "succeeded") {
        expect(sayReceipt.result).toMatchObject({ id: "det-id-1" });
      }

      const listReceipt = await exec("findings.list", {});
      expect(listReceipt.state).toBe("succeeded");
      if (listReceipt.state === "succeeded") {
        const list = (
          listReceipt.result as {
            findings: Array<{ id: string; said: { at: string; by: string } }>;
          }
        ).findings;
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
          id: "det-id-1",
          said: { by: "human", at: "2026-12-13T12:34:56.000Z" },
        });
      }

      const ruleReceipt = await exec("findings.rule", {
        id: "det-id-1",
        value: FINDING_KINDS.claim[0],
      });
      expect(ruleReceipt.state).toBe("succeeded");
      const retractReceipt = await exec("findings.retract", { id: "det-id-1" });
      expect(retractReceipt.state).toBe("succeeded");
      const afterRetract = await exec("findings.list", {});
      expect(afterRetract.state).toBe("succeeded");
      if (afterRetract.state === "succeeded") {
        expect((afterRetract.result as { findings: unknown[] }).findings).toEqual([]);
      }
      const timeline = hostTimeline(workspace, async () => []);
      const works = [bindWork("fans", DOC_KEY)];
      const current = await timeline.read(timeline.members({ works }), workAuthor(by.caller)!.key);
      expect(current.undo).not.toBeNull();
      expect(
        await timeline.step({ works, direction: "undo", expected: current.undo! }, by),
      ).toMatchObject({ ok: true });
      expect(await exec("findings.list", {})).toMatchObject({
        state: "succeeded",
        result: { findings: [{ id: "det-id-1" }] },
      });
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("instances: pe-revit-cli steps enforce document fences, persist request IDs for recovery and honor cancellation", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-instances-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();

    const dispatched: Array<{
      readonly requestId: string;
      readonly key: string;
      readonly input: unknown;
    }> = [];
    const cancelledIds: string[] = [];
    const recoveredIds: string[] = [];
    let fenceAllow = true;
    let mode: "unknown" | "block" | "ok" = "unknown";
    const blockGate = Deferred.makeUnsafe<void>();
    const startedGate = Deferred.makeUnsafe<string>();

    const cliStep: StepContribution = {
      kind: "pe-revit-cli",
      dispatch: (step) =>
        Effect.gen(function* () {
          dispatched.push(step);
          const input = step.input as {
            document?: DocumentActTarget;
            process?: { pid: number; processStartUtc: string };
          };
          if (input.document && input.process && !fenceAllow) {
            return { kind: "refused" as const, message: "The document key or open fence changed" };
          }
          if (mode === "unknown") {
            return { kind: "unknown" as const, dispatched: true, message: "CLI exited mid-flight" };
          }
          if (mode === "block") {
            Deferred.doneUnsafe(startedGate, Effect.succeed(step.requestId));
            yield* Deferred.await(blockGate);
            return { kind: "cancelled" as const };
          }
          return { kind: "succeeded" as const, result: { state: "ok", requestId: step.requestId } };
        }),
      opState: (requestId) =>
        Effect.sync(() => {
          recoveredIds.push(requestId);
          return {
            kind: "succeeded" as const,
            result: { state: "ok", recovered: true, requestId },
          };
        }),
      cancel: (requestId) =>
        Effect.sync(() => {
          cancelledIds.push(requestId);
          Deferred.doneUnsafe(blockGate, Effect.void);
        }),
    };

    const config = resolveDesktopHostConfig();
    const coreLayer = desktopHostLayer(config, {
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
        contributions: { steps: [cliStep] },
      },
    });
    const ctx = await settle(Layer.build(coreLayer).pipe(Scope.provide(scope)));
    try {
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);
      const humanId: RequestIdentityValue = {
        requestId: "req-inst-human",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanId).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );

      // Build a real command using the contributed `pe-revit-cli` runner to verify:
      // (a) unknown step recovers by persisted requestId via `journal.reconcile()`,
      // (b) in-flight step cancels by persisted requestId via `journal.cancel()`,
      // (c) `verifyDocumentFence` fails closed with 0 spawns when fence mismatches.
      const sdkCmd = {
        key: "instances.close",
        bind: (input: { doc: DocumentActTarget; proc: { pid: number; processStartUtc: string } }) =>
          Effect.succeed({
            prepared: { ...input, stepId: randomUUID() },
            claims: [],
            consumes: [],
            footprint: [{ kind: "document" as const, key: input.doc.key }],
          }),
        run: (
          p: {
            doc: DocumentActTarget;
            proc: { pid: number; processStartUtc: string };
            stepId: string;
          },
          step: import("@pe/host-core").StepRunner,
        ) =>
          step
            .contributed({
              kind: "pe-revit-cli",
              key: "instances.close",
              requestId: p.stepId,
              input: {
                argv: ["doc", "close", "--request-id", "<request-id>"],
                document: p.doc,
                process: p.proc,
              },
            })
            .pipe(
              Effect.flatMap((d) =>
                d.outcome.kind === "succeeded"
                  ? Effect.succeed({ result: d.outcome.result })
                  : Effect.fail(
                      new Refused({
                        problem: `step.${d.outcome.kind}`,
                        status: 409,
                        message: "not ok",
                      }),
                    ),
              ),
            ),
        recover: (p: { stepId: string }, recovery: import("@pe/host-core").StepRecovery) =>
          recovery.contributedOpState("pe-revit-cli", p.stepId).pipe(
            Effect.flatMap((d) =>
              d.outcome.kind === "succeeded"
                ? Effect.succeed({ result: d.outcome.result })
                : Effect.fail(
                    new Refused({
                      problem: `step.${d.outcome.kind}`,
                      status: 503,
                      message: "still unknown",
                    }),
                  ),
            ),
          ),
      };

      const proc = { pid: 4242, processStartUtc: "2026-12-13T00:00:00.000Z" };

      // (a) Unknown outcome -> persisted requestId -> reconcile settles via contributed opState!
      let opStateReady = false;
      const origOpState = cliStep.opState;
      (cliStep as { opState: typeof origOpState }).opState = (requestId) =>
        opStateReady
          ? origOpState(requestId)
          : Effect.succeed({
              kind: "unknown" as const,
              dispatched: true,
              message: "still running",
            });
      mode = "unknown";
      const unknownId = randomUUID();
      const rec1 = await settle(
        journal
          .execute(sdkCmd, { doc: DOC_ACT, proc }, by, { id: unknownId })
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(rec1.state).toBe("unknown");
      const persistedStepId = rec1.steps[0]!.id;
      expect(persistedStepId).toBeTruthy();

      opStateReady = true;
      await settle(journal.reconcile());
      expect(recoveredIds).toEqual([persistedStepId]);
      const afterReconcile = await settle(journal.read({ id: unknownId }));
      expect(afterReconcile[0]?.state).toBe("succeeded");

      // (b) In-flight cancel delivers persisted stepId to `pe-revit-cli` cancel!
      mode = "block";
      const cancelId = randomUUID();
      const running = await settle(
        journal
          .execute(sdkCmd, { doc: DOC_ACT, proc }, by, { id: cancelId, wait: false })
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(running.state).toBe("running");
      const activeStepId = await settle(Deferred.await(startedGate));
      const cancelled = await settle(journal.cancel(cancelId, by));
      expect(cancelled.signalled).toBe(true);
      expect(cancelledIds).toEqual([activeStepId]);
      const finalCancelled = await settle(journal.wait(cancelId));
      expect(finalCancelled.state).toBe("cancelled");

      // (c) Real `makeRevitLaunchStep` refuses mismatched fence before spawning `pe-revit`.
      let fenceCalled = 0;
      const failFenceStep = makeRevitLaunchStep(
        "pe-revit-cli",
        { lane: "dev", sourceRoot: "/must-not-spawn", revitState: { kind: "machine" } },
        {
          verifyDocumentFence: () => {
            fenceCalled++;
            return Effect.fail({ message: "fence mismatch" });
          },
        },
      );
      const fenceOut = await settle(
        failFenceStep.dispatch({
          requestId: "req-fence-fail",
          key: "instances.save",
          input: {
            argv: ["doc", "save", "--request-id", "<request-id>"],
            document: DOC_ACT,
            process: proc,
          },
        }),
      );
      expect(fenceCalled).toBe(1);
      expect(fenceOut).toEqual({ kind: "refused", message: "fence mismatch" });

      // Sanity check that `instancesExecutors` exposes the lifecycle commands with zero legacy wrapper.
      const inst = instancesExecutors({ config });
      expect(Object.keys(inst).sort()).toEqual([
        "instances.close",
        "instances.dialogs",
        "instances.open",
        "instances.reset",
        "instances.restart",
        "instances.save",
        "instances.start",
        "instances.stop",
      ]);
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("Pod members: writeMember (create-only) + saveMember (CAS) through HomesService.apply refuse stale CAS 409 and restore exact bytes on undo(seq)", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-pod-cas-2b-"));
    cleanup.push(dir);
    const home = join(dir, "home");
    const podDir = join(home, "Pods", "demo-pod");
    mkdirSync(join(podDir, "settings"), { recursive: true });
    writeFileSync(
      join(podDir, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "demo-pod",
        name: "Demo",
        version: "0.1.0",
        entrypoints: [],
      }),
    );

    const prevHome = process.env.PE_TOOLS_PRODUCT_HOME;
    process.env.PE_TOOLS_PRODUCT_HOME = home;
    const scope = Scope.makeUnsafe();
    try {
      const stateDir = join(dir, "state");
      mkdirSync(stateDir, { recursive: true });
      const noop = () => Effect.void;
      const base = Layer.mergeAll(
        desktopAuthorityDbLayer(join(stateDir, "pe.db")),
        desktopBlobStoreLayer(join(stateDir, "blobs")),
        desktopContentStoreLayer({
          resolveHomes: async () => [{ tier: "user", root: home, writable: true }],
          stateRoot: () => stateTree(dir),
        }),
        Layer.succeed(
          RunRegistry,
          RunRegistry.of({ open: noop, apply: noop, assertRunAdmission: noop }),
        ),
      );
      const services = (await settle(
        Layer.build(Layer.mergeAll(base, homesServiceLayer.pipe(Layer.provide(base)))).pipe(
          Scope.provide(scope),
        ),
      )) as Context.Context<HomesServices>;
      const humanIdentity: RequestIdentityValue = {
        requestId: "req-pod-cas-1",
        caller: { kind: "human", via: "local" } satisfies Caller,
        readOnly: false,
      };
      const podsCtx = { podsRoot: join(home, "Pods"), homesServices: services };

      // 1. Create-only `writeMember` succeeds once, and refuses on second create (409).
      const v1 = '{"value":1}\n';
      const created = await settle(
        writeMember({ pod: "demo-pod", path: "settings/spec.json", content: v1 }, podsCtx).pipe(
          Effect.provide(NodeFileSystem.layer),
          Effect.provideService(RequestIdentity, humanIdentity),
        ),
      );
      expect(readFileSync(join(podDir, "settings", "spec.json"), "utf8")).toBe(v1);

      const dupExit = await settle(
        Effect.result(
          writeMember({ pod: "demo-pod", path: "settings/spec.json", content: v1 }, podsCtx).pipe(
            Effect.provide(NodeFileSystem.layer),
            Effect.provideService(RequestIdentity, humanIdentity),
          ),
        ),
      );
      expect(dupExit._tag).toBe("Failure");

      // 2. `saveMember` with matching expectedSha256 lands v2 and stamps an undoable home_write.seq.
      const v2 = '{"value":2}\n';
      const saved = await settle(
        saveMember(
          {
            pod: "demo-pod",
            path: "settings/spec.json",
            content: v2,
            expectedSha256: created.sha256,
          },
          podsCtx,
        ).pipe(
          Effect.provide(NodeFileSystem.layer),
          Effect.provideService(RequestIdentity, humanIdentity),
        ),
      );
      expect(saved.sha256).not.toBe(created.sha256);
      expect(readFileSync(join(podDir, "settings", "spec.json"), "utf8")).toBe(v2);

      // 3. Stale expectedSha256 refuses 409 without touching disk.
      const staleExit = await settle(
        Effect.result(
          saveMember(
            {
              pod: "demo-pod",
              path: "settings/spec.json",
              content: '{"value":3}\n',
              expectedSha256: created.sha256,
            },
            podsCtx,
          ).pipe(
            Effect.provide(NodeFileSystem.layer),
            Effect.provideService(RequestIdentity, humanIdentity),
          ),
        ),
      );
      expect(staleExit._tag).toBe("Failure");
      if (staleExit._tag === "Failure") {
        expect((staleExit.failure as { statusCode?: number }).statusCode).toBe(409);
      }
      expect(readFileSync(join(podDir, "settings", "spec.json"), "utf8")).toBe(v2);

      // 4. `undoHome(seq)` restores exact v1 bytes!
      const log = (await homeWriteLog(services)).filter(
        (r) => r.at.relPath === "Pods/demo-pod/settings/spec.json",
      );
      expect(log).toHaveLength(2);
      const undone = await undoHome(services, log[1]!.seq, humanIdentity);
      expect(undone.ok).toBe(true);
      expect(readFileSync(join(podDir, "settings", "spec.json"), "utf8")).toBe(v1);
    } finally {
      await settle(Scope.close(scope, Exit.void));
      if (prevHome === undefined) delete process.env.PE_TOOLS_PRODUCT_HOME;
      else process.env.PE_TOOLS_PRODUCT_HOME = prevHome;
    }
  });

  test("W2-2B-SHEET-DOC-BINDING & W2-2B-SHEET-DRAFT-CONFIRM: sheet.plan/apply reject cross-doc & file Work, guard malformed PLAN_LEAF, and confirm/retire draft cells", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-sheet-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();
    const docKeyA = documentKeySchema.parse("doc-sheet-a");
    const docKeyB = documentKeySchema.parse("doc-sheet-b");
    const actA: DocumentActTarget = {
      key: docKeyA,
      fence: { incarnationId: "inc-sh", openId: "open-a", keyEpoch: 1 },
    };
    const actB: DocumentActTarget = {
      key: docKeyB,
      fence: { incarnationId: "inc-sh", openId: "open-b", keyEpoch: 1 },
    };
    const subj = subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse("elem-mark-1") });
    const draftSheet: SheetSlotData = {
      draft: true,
      bindings: {
        rows: {
          per: "subject",
          home: { at: "parameter", parameter: "Mark" },
          domain: { kind: "text", shape: { type: "string" } },
        },
      },
    };
    const routeReg: RouteWorkspaceRegistration = {
      spec: {
        route: "param-sheet",
        title: "Param Sheet",
        description: "Test parameter sheet",
        scopeKind: "document",
        schema: z.object({
          rows: z
            .record(
              z.string(),
              z.object({ edit: z.object({ value: z.string(), by: z.string() }).optional() }),
            )
            .default({}),
        }),
        editable: [["rows"]],
      },
      sheet: draftSheet,
    };

    let planMalformed = false;
    const transportLayer = await makeTestTransportLayer({
      sessionId: "revit-sheet",
      incarnationId: "inc-sh",
      documents: [
        { act: actA, title: "ModelA.rvt", isActive: true },
        { act: actB, title: "ModelB.rvt", isActive: false },
      ],
      exchange: (_sessionId, req) => {
        const parsed = req.body
          ? (JSON.parse(req.body) as {
              requestId?: string;
              key?: string;
            })
          : {};
        if (parsed.key === "revit.detail.parameter-values") {
          const result = planMalformed
            ? { applied: 0, dryRun: true, results: [] }
            : {
                applied: 0,
                dryRun: true,
                results: [
                  {
                    index: 0,
                    ok: true,
                    current: {
                      elementId: 101,
                      uniqueId: "elem-mark-1",
                      parameterId: 202,
                      parameterName: "Mark",
                      storageType: "String",
                      isReadOnly: false,
                      hasValue: true,
                      rawValue: "OLD",
                    },
                  },
                ],
              };
          return Effect.succeed(
            jsonWireReply({
              requestId: parsed.requestId ?? "req-plan",
              key: parsed.key,
              verdict: "ok",
              result,
            }),
          );
        }
        return Effect.succeed(
          jsonWireReply({
            requestId: parsed.requestId ?? "req-apply",
            key: parsed.key ?? "revit.apply.parameter-values",
            verdict: "ok",
            result: { applied: 1 },
          }),
        );
      },
    });

    const config = resolveDesktopHostConfig();
    const coreLayer = desktopHostLayer(config, {
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
        revitTransportLayer: transportLayer,
      },
    });
    const ctx = await settle(Layer.build(coreLayer).pipe(Scope.provide(scope)));
    try {
      const fleetSvc = Context.get(ctx, RevitFleet);
      // Wait for real RevitFleet to ingest the initial roster & document frame.
      for (let i = 0; i < 40; i++) {
        const r = await settle(fleetSvc.roster);
        if (r.documents.length >= 2) break;
        await new Promise((res) => setTimeout(res, 15));
      }
      const workRead = Context.get(ctx, WorkRead);
      const workWrite = Context.get(ctx, WorkWrite);
      const workRoutes = Context.get(ctx, WorkRoutes);
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);
      const workspace = new RouteWorkspace({
        registrations: [routeReg],
        workRead,
        workWrite,
        workRoutes,
        run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
      });
      await workspace.ready;

      const humanIdentity: RequestIdentityValue = {
        requestId: "req-sheet-1",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );
      const keyA = bindWork("param-sheet", docKeyA);
      const pub = await workspace.publish(
        keyA,
        "param-sheet",
        by,
        [{ path: ["rows"], value: { [subj]: { edit: { value: "M-101", by: "human" } } } }],
        0,
      );
      expect(pub, JSON.stringify(pub)).toMatchObject({ ok: true });
      const viewA = await workspace.view(keyA, "param-sheet");
      expect(viewA).toBeTruthy();
      const handleA = { key: keyA, revision: viewA!.revision };

      const cmds = sheetExecutors(fleetSvc, {
        workspace,
      });

      // 1. Cross-document binding: Doc A WorkHandle targeting Doc B MUST refuse `work.target`!
      const crossDocExit = await settle(
        Effect.result(
          journal
            .execute(cmds["sheet.plan"]!, { work: handleA }, by, {
              target: { kind: "document", ...actB },
            })
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(crossDocExit._tag).toBe("Failure");
      if (crossDocExit._tag === "Failure") {
        expect(crossDocExit.failure).toBeInstanceOf(Refused);
        expect(crossDocExit.failure.problem).toBe("work.target");
      }

      // File-bound WorkHandle targeting Doc B MUST also refuse `work.target`!
      const fileHandle = {
        key: {
          binding: "file" as const,
          route: "settings",
          file: { home: "firm" as const, path: "Settings/ducts.json" },
        },
        revision: 0,
      };
      const fileExit = await settle(
        Effect.result(
          journal
            .execute(cmds["sheet.plan"]!, { work: fileHandle }, by, {
              target: { kind: "document", ...actB },
            })
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(fileExit._tag).toBe("Failure");
      if (fileExit._tag === "Failure") {
        expect(fileExit.failure.problem).toBe("work.target");
      }

      // 2. Malformed / mismatched-length PLAN_LEAF response refuses cleanly (`sheet.plan-invalid`), never 500 Defect.
      planMalformed = true;
      const malformedExit = await settle(
        Effect.result(
          journal
            .execute(cmds["sheet.plan"]!, { work: handleA }, by, {
              target: { kind: "document", ...actA },
            })
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(malformedExit._tag).toBe("Failure");
      if (malformedExit._tag === "Failure") {
        expect(malformedExit.failure).toBeInstanceOf(Refused);
        expect(malformedExit.failure.problem).toBe("sheet.plan-invalid");
      }
      planMalformed = false;

      // 3. Valid plan -> apply on Doc A confirms & retires the staged draft cell via op-attempt!
      const planReceipt = await settle(
        journal
          .execute(cmds["sheet.plan"]!, { work: handleA }, by, {
            target: { kind: "document", ...actA },
          })
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(planReceipt.state).toBe("succeeded");

      const device = await settle(
        writer({
          requestId: "req-sheet-2",
          caller: {
            kind: "external-mcp",
            context: "sheet",
            label: "paired",
            device: "a".repeat(64),
          },
          readOnly: false,
        }).pipe(Effect.provide(ctx)),
      );
      const applyReceipt = await settle(
        journal
          .execute(cmds["sheet.apply"]!, { work: handleA }, device, {
            target: { kind: "document", ...actA },
            previewRef: planReceipt.id,
          })
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(applyReceipt).toMatchObject({
        state: "succeeded",
        caller: device.caller,
        claims: [{ kind: "receipt", id: planReceipt.id }],
      });
      expect(Array.isArray(applyReceipt.retirements)).toBe(true);
      if (Array.isArray(applyReceipt.retirements)) {
        expect(applyReceipt.retirements.length).toBeGreaterThan(0);
      }
      const afterApply = await workspace.view(keyA, "param-sheet");
      const rowAfter = (
        afterApply?.doc as { rows?: Record<string, { edit?: unknown }> } | undefined
      )?.rows?.[subj];
      expect(rowAfter?.edit).toBeUndefined();
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("W2-2B-INSTANCES-DISCARD-CENSUS: admitted lifecycle verbs dispatch to SDK with exact target/args, zero extra doc list spawns, and fail closed when the named opening is absent", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-inst-census-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const countLog = join(dir, "doc-list-calls.log");
    writeFileSync(countLog, "");
    const dispatchLog = join(dir, "sdk-dispatch.log");
    writeFileSync(dispatchLog, "");
    const modeFile = join(dir, "mode.txt");
    writeFileSync(modeFile, "present");
    const procStart = "2026-12-13T10:00:00.000Z";
    const receiptPath = join(dir, "receipt.json");
    const fakeDotnet = join(fakeBin, "dotnet");
    writeFileSync(
      fakeDotnet,
      `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const args = argv.join(" ");
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const pid = ${process.pid};
const startUtc = ${JSON.stringify(procStart)};
const reqIdx = argv.indexOf("--request-id");
const requestId = reqIdx >= 0 ? argv[reqIdx + 1] : null;
const env = (result) => ({
  binary: { assembly: null, hostExecutable: null, informationalVersion: "0.1.0-beta.242", origin: "checkout", sha256: null },
  command: { commandManifest: null, commandRoot: process.cwd(), commandRule: "checkout", cwd: process.cwd() },
  contract: { hash: "8e0437cb81519163c407924e78ebdb12d59225e153148408f8c3ee957bc5c3a4", sdkVersion: "0.1.0-beta.242" },
  diagnostics: [],
  effect: null,
  exitCode: 0,
  guide: "",
  nextSteps: [],
  related: [],
  resolved: { buildStamp: "test", how: null, id: "sdk-census", installedRoot: null, observedAtUtc: startUtc, origin: "checkout", payload: null, pid, processStartUtc: startUtc, sourceRoot: null },
  result,
});
const docInfo = {
  centralFreshnessAtObservation: null, centralPath: null, changeRevision: 1,
  fence: ${JSON.stringify(DOC_FENCE)}, hosts: null, isActive: true, isCloud: false,
  isDetached: false, isFamily: false, isWorkshared: false, key: ${JSON.stringify(DOC_KEY)},
  kind: "project", modelGuid: null, observedAtUtc: startUtc, openId: "open-2b",
  path: "/models/Project1.rvt", persistence: null, projectGuid: null, region: null,
  source: null, stamp: { isModified: true }, supportedActions: null, title: "Project1.rvt", window: null,
};
if (args.includes("session list")) {
  process.stdout.write(JSON.stringify(env({
    sessions: [{
      case: "controlled-active",
      id: "sdk-census",
      custody: "controlled", detail: "ok", dialogs: null,
      execution: { allowed: true, code: null, detail: null },
      observedAtUtc: startUtc, origin: "checkout", project: "/models/Project1.rvt",
      worktree: process.cwd(), year: 2026,
      shape: { payload: "checkout", posture: "foreground", purpose: "interactive", quarantine: false, reload: "hot" },
      bridge: { bridge: "ready", documents: [docInfo], lineage: null, modal: null, phase: "ready", privateBytes: null, queue: null, sessionDescriptor: "revit-2b", unresponsive: false },
      process: { pid, processStartUtc: startUtc, executable: "Revit.exe" },
      receipt: { payload: "checkout", buildStamp: "test", generationId: "gen-1", generationRoot: process.cwd(), overridePath: null, receiptPath: ${JSON.stringify(receiptPath)} },
    }],
    processReadErrors: [],
    unreadableReceipts: [],
  })));
  process.exit(0);
}
if (args.includes("doc list")) {
  fs.appendFileSync(${JSON.stringify(countLog)}, "call\\n");
  process.stdout.write(JSON.stringify(env({ state: "ok", documents: mode === "present" ? [docInfo] : [] })));
  process.exit(0);
}
if (
  args.includes("doc close") ||
  args.includes("session stop") ||
  args.includes("session reset") ||
  args.includes("session hr")
) {
  fs.appendFileSync(${JSON.stringify(dispatchLog)}, JSON.stringify(argv) + "\\n");
  process.stdout.write(JSON.stringify(env({ state: "ok", requestId })));
  process.exit(0);
}
process.exit(1);
`,
    );
    chmodSync(fakeDotnet, 0o755);

    const baseConfig = resolveDesktopHostConfig();
    const config = {
      ...baseConfig,
      revitState: {
        kind: "isolated" as const,
        recentsFile: join(dir, "recents.json"),
        sessionFilesRoot: join(dir, "sdk-files"),
        sdkEnv: {
          PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
          PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
      },
    };
    const machineLayer = makeTestMachineLayer({
      attachments: [
        {
          session: "revit-2b",
          pid: process.pid,
          processStartUtcUnixMs: Date.parse(procStart),
          documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
          year: 2026,
          documents: [
            {
              key: DOC_KEY,
              openId: "open-2b",
              fence: DOC_FENCE,
              title: "Project1.rvt",
              isFamily: false,
            },
          ],
        } as never,
      ],
    });

    const coreLayer = Layer.mergeAll(
      desktopHostLayer(config, {
        ports: {
          authorityDb: { path: join(dir, "pe.db") },
          cacheDb: { path: join(dir, "cache.db") },
          blobs: { rootDir: join(dir, "blobs") },
        },
      }),
      machineLayer,
    );
    const ctx = await settle(Layer.build(coreLayer).pipe(Scope.provide(scope)));
    try {
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);
      await settle(runRegistry.open({ thread: "t-census", turn: "run-census-1" }, [], false));
      const peaIdentity: RequestIdentityValue = {
        requestId: "req-pea-census",
        caller: {
          kind: "pea",
          context: "mcp",
          thread: "t-census",
          run: { thread: "t-census", turn: "run-census-1" },
        },
        readOnly: false,
      };
      const by = await settle(
        writer(peaIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );
      const inst = instancesExecutors({ config });
      const sessionPayload = {
        selection: { id: "sdk-census" },
        process: { pid: process.pid, processStartUtc: procStart, executable: "Revit.exe" },
      };
      const closeInput = {
        session: sessionPayload,
        document: DOC_ACT,
        unsaved: "discard",
      };
      const readDocListCount = () =>
        readFileSync(countLog, "utf8").trim().split("\n").filter(Boolean).length;
      const readDispatches = () =>
        readFileSync(dispatchLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      const assertSingleUnsaved = (argv: readonly string[], expected: "keep" | "discard") => {
        const flagPositions = argv.flatMap((token, i) => (token === "--unsaved" ? [i] : []));
        expect(flagPositions).toHaveLength(1);
        expect(argv[flagPositions[0]! + 1]).toBe(expected);
      };

      // (a) Present dirty document -> admitted & dispatched to SDK `doc close` with EXACTLY 1 `doc list` call.
      const closeRow = await settle(
        journal
          .execute(inst["instances.close"]!, closeInput, by)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(closeRow.state).toBe("succeeded");
      expect(readDocListCount()).toBe(1);
      expect(readDispatches()).toHaveLength(1);
      expect(readDispatches()[0]).toEqual(
        expect.arrayContaining([
          "doc",
          "close",
          "--id",
          "sdk-census",
          "--doc",
          "open-2b",
          "--expect-session",
          receiptPath,
        ]),
      );
      assertSingleUnsaved(readDispatches()[0]!, "discard");

      // (b) Missing or invalid `unsaved` on `instances.restart` is rejected BEFORE dispatch (0 dispatches, 0 extra doc list).
      for (const badInput of [
        { session: sessionPayload },
        { session: sessionPayload, unsaved: "drop" },
      ]) {
        const badExit = await settle(
          Effect.result(
            journal
              .execute(inst["instances.restart"]!, badInput as never, by)
              .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
          ),
        );
        expect(badExit._tag).toBe("Failure");
        if (badExit._tag === "Failure") {
          expect(badExit.failure).toBeInstanceOf(Refused);
        }
      }
      expect(readDocListCount()).toBe(1);
      expect(readDispatches()).toHaveLength(1);

      // (c) Session-level verbs (`instances.stop`, `instances.reset`, `instances.restart` keep & discard)
      //     for Pea dispatch directly to SDK with exact `--unsaved` flag and ZERO extra `doc list` calls.
      const stopRow = await settle(
        journal
          .execute(
            inst["instances.stop"]!,
            { session: sessionPayload, unsaved: "discard", force: false },
            by,
          )
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(stopRow.state).toBe("succeeded");

      const resetRow = await settle(
        journal
          .execute(
            inst["instances.reset"]!,
            { session: sessionPayload, unsaved: "discard", restart: false },
            by,
          )
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(resetRow.state).toBe("succeeded");

      const restartKeepRow = await settle(
        journal
          .execute(inst["instances.restart"]!, { session: sessionPayload, unsaved: "keep" }, by)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(restartKeepRow.state).toBe("succeeded");

      const restartDiscardRow = await settle(
        journal
          .execute(inst["instances.restart"]!, { session: sessionPayload, unsaved: "discard" }, by)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(restartDiscardRow.state).toBe("succeeded");

      expect(readDocListCount()).toBe(1);
      const dispatchesAfterSessionVerbs = readDispatches();
      expect(dispatchesAfterSessionVerbs).toHaveLength(5);
      expect(dispatchesAfterSessionVerbs[1]).toEqual(
        expect.arrayContaining([
          "session",
          "stop",
          "--id",
          "sdk-census",
          "--expect-session",
          receiptPath,
        ]),
      );
      assertSingleUnsaved(dispatchesAfterSessionVerbs[1]!, "discard");
      expect(dispatchesAfterSessionVerbs[2]).toEqual(
        expect.arrayContaining([
          "session",
          "reset",
          "--id",
          "sdk-census",
          "--expect-session",
          receiptPath,
        ]),
      );
      assertSingleUnsaved(dispatchesAfterSessionVerbs[2]!, "discard");
      expect(dispatchesAfterSessionVerbs[3]).toEqual(
        expect.arrayContaining([
          "session",
          "hr",
          "--id",
          "sdk-census",
          "--restart",
          "--expect-session",
          receiptPath,
        ]),
      );
      assertSingleUnsaved(dispatchesAfterSessionVerbs[3]!, "keep");
      expect(dispatchesAfterSessionVerbs[4]).toEqual(
        expect.arrayContaining([
          "session",
          "hr",
          "--id",
          "sdk-census",
          "--restart",
          "--expect-session",
          receiptPath,
        ]),
      );
      assertSingleUnsaved(dispatchesAfterSessionVerbs[4]!, "discard");

      // (d) Missing opening in `doc list` -> fails closed (NEVER admits discarding an unread document!).
      writeFileSync(modeFile, "missing");
      const missingExit = await settle(
        Effect.result(
          journal
            .execute(inst["instances.close"]!, closeInput, by)
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(missingExit._tag).toBe("Failure");
      if (missingExit._tag === "Failure") {
        expect(missingExit.failure).toBeInstanceOf(Refused);
        expect(missingExit.failure.message).toMatch(/not open in the original process/);
      }
      expect(readDispatches()).toHaveLength(5);
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("W2-2B-RECOVERY-STEP-ID: earlier-step unknown settles via persisted step ID in both instances.restart (adopt) and gateway scripting.execute (model probe)", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-recovery-stepid-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();

    // Part A: `instances.restart` with `expectSession === null` (two steps: `.adopt` -> `instances.restart`).
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const procStart = "2026-12-13T10:00:00.000Z";
    const censusLog = join(dir, "census.log");
    const fakeDotnet = join(fakeBin, "dotnet");
    writeFileSync(
      fakeDotnet,
      `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
require("node:fs").appendFileSync(${JSON.stringify(censusLog)}, args + "\\n");
const pid = ${process.pid};
const startUtc = ${JSON.stringify(procStart)};
const env = (result) => ({
  binary: { assembly: null, hostExecutable: null, informationalVersion: "0.1.0-beta.242", origin: "checkout", sha256: null },
  command: { commandManifest: null, commandRoot: process.cwd(), commandRule: "checkout", cwd: process.cwd() },
  contract: { hash: "8e0437cb81519163c407924e78ebdb12d59225e153148408f8c3ee957bc5c3a4", sdkVersion: "0.1.0-beta.242" },
  diagnostics: [],
  effect: null,
  exitCode: 0,
  guide: "",
  nextSteps: [],
  related: [],
  resolved: { buildStamp: "test", how: null, id: "sdk-uncontrolled", installedRoot: null, observedAtUtc: startUtc, origin: "checkout", payload: null, pid, processStartUtc: startUtc, sourceRoot: null },
  result,
});
if (args.includes("session list")) {
  process.stdout.write(JSON.stringify(env({
    sessions: [{
      case: "observed-active",
      id: "sdk-uncontrolled",
      custody: "observed", detail: "ok", dialogs: null,
      execution: { allowed: true, code: null, detail: null },
      observedAtUtc: startUtc, year: 2026,
      bridge: { bridge: "answering", documents: [], lineage: null, modal: null, phase: "ready", privateBytes: null, queue: null, sessionDescriptor: "revit-unc", unresponsive: false },
      process: { pid, processStartUtc: startUtc, executable: "Revit.exe" },
    }],
    processReadErrors: [],
    unreadableReceipts: [],
  })));
  process.exit(0);
}
if (args.includes("doc list")) {
  process.stdout.write(JSON.stringify(env({ state: "ok", documents: [] })));
  process.exit(0);
}
process.exit(1);
`,
    );
    chmodSync(fakeDotnet, 0o755);

    const baseConfig = resolveDesktopHostConfig();
    const config = {
      ...baseConfig,
      revitState: {
        kind: "isolated" as const,
        recentsFile: join(dir, "recents.json"),
        sessionFilesRoot: join(dir, "sdk-files"),
        sdkEnv: {
          PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
          PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        },
      },
    };
    const machineLayer = makeTestMachineLayer({});

    const sdkStepIds: string[] = [];
    let adoptOutcome: "unknown" | "succeeded" = "unknown";
    const sdkRunner: StepContribution = {
      kind: "pe-revit-cli",
      dispatch: (step) => {
        sdkStepIds.push(step.requestId);
        return Effect.succeed({
          kind: "unknown",
          dispatched: true,
          message: "adopt timed out",
        });
      },
      opState: (requestId) =>
        Effect.succeed(
          adoptOutcome === "succeeded" && requestId === sdkStepIds[0]
            ? {
                kind: "succeeded",
                result: {
                  resolved: {
                    pid: process.pid,
                    processStartUtc: procStart,
                    id: "sdk-uncontrolled",
                  },
                  result: {
                    id: "sdk-uncontrolled",
                    session: {
                      id: "sdk-uncontrolled",
                      process: { pid: process.pid, processStartUtc: procStart },
                      receipt: { payload: "ok", receiptPath: join(dir, "r.json") },
                    },
                  },
                },
              }
            : { kind: "unknown", dispatched: true, message: "still unknown" },
        ),
      cancel: () => Effect.void,
    };

    // Part B: `gatewayExecutor("scripting.execute")` with `pod.json` `for` probes (two steps: `revit.detail.elements` -> `scripting.execute`).
    const nativeSteps: Array<{ key: string; requestId: string }> = [];
    let probeOutcome: "unknown" | "succeeded" = "unknown";
    const transportLayer = await makeTestTransportLayer({
      sessionId: "revit-2b",
      incarnationId: DOC_FENCE.incarnationId,
      documents: [{ act: DOC_ACT, title: "Model.rvt", isActive: true }],
      exchange: (sessionId, req) => {
        if (req.method === "POST") {
          const parsed = req.body
            ? (JSON.parse(req.body) as {
                requestId: string;
                key: string;
              })
            : { requestId: "", key: "" };
          nativeSteps.push({ key: parsed.key, requestId: parsed.requestId });
          return Effect.fail(
            new TransportLost({ sessionId, sent: "uncertain", cause: "probe wire drop" }),
          );
        }
        const reqId = req.path.split("/").pop() ?? "";
        if (probeOutcome === "succeeded" && reqId === nativeSteps[0]?.requestId) {
          return Effect.succeed(
            jsonWireReply({
              requestId: reqId,
              key: "revit.detail.elements",
              verdict: "ok",
              result: { elements: [] },
            }),
          );
        }
        return Effect.fail(
          new TransportLost({ sessionId, sent: "uncertain", cause: "still unknown" }),
        );
      },
    });

    const coreLayer = desktopHostLayer(config, {
      core: { fleet: { pollDelay: "5 millis", maxSettlementPolls: 2 } },
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
        revitTransportLayer: transportLayer,
        contributions: { steps: [sdkRunner] },
      },
    });
    const testLayer = Layer.mergeAll(coreLayer, machineLayer);
    const ctx = await settle(Layer.build(testLayer).pipe(Scope.provide(scope)));
    try {
      const fleetSvc = Context.get(ctx, RevitFleet);
      for (let i = 0; i < 40; i++) {
        const r = await settle(fleetSvc.roster);
        if (r.documents.length >= 1) break;
        await new Promise((res) => setTimeout(res, 15));
      }
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);
      const humanIdentity: RequestIdentityValue = {
        requestId: "req-rec-2b",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );

      // (A) instances.restart adopt unknown -> reconcile settles adopt & moves row out of unknown!
      const inst = instancesExecutors({ config });
      const parkedInst = await settle(
        journal
          .execute(
            inst["instances.restart"]!,
            {
              session: {
                selection: { pid: process.pid },
                process: { pid: process.pid, processStartUtc: procStart, executable: "Revit.exe" },
              },
              unsaved: "keep",
            },
            by,
          )
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(parkedInst.state).toBe("unknown");
      expect(sdkStepIds).toHaveLength(1);

      const reads = readFileSync(censusLog, "utf8").trim().split("\n");
      expect(reads).toHaveLength(2);
      expect(reads[0]).toContain(`session list --pid ${process.pid}`);
      expect(reads[1]).toContain(`doc list --pid ${process.pid}`);

      adoptOutcome = "succeeded";
      await settle(journal.reconcile().pipe(Effect.provide(ctx)));
      const [settledInst] = await settle(
        journal
          .read({ id: parkedInst.id })
          .pipe(Effect.provide(ctx), Effect.provideService(RequestIdentity, humanIdentity)),
      );
      expect(settledInst?.state).toBe("incomplete");
      expect(settledInst?.steps[0]?.state).toBe("succeeded");

      // (B) gateway scripting.execute probe unknown -> reconcile settles probe & moves row out of unknown!
      const scriptCmd = gatewayExecutor(
        "scripting.execute",
        fleetSvc,
        () => Effect.fail(new Refused({ problem: "n/a", message: "n/a", status: 409 })),
        undefined as never,
      );
      const podManifest = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          id: "probe-pod",
          name: "Probe",
          version: "0.1.0",
          entrypoints: [],
          for: {
            title: "TestModel",
            probes: [{ elementId: 123, uniqueId: "uid-123" }],
          },
        }),
      ).toString("base64");
      const scriptFile = Buffer.from('WriteLine("hi");').toString("base64");
      const parkedScript = await settle(
        journal
          .execute(
            scriptCmd,
            {
              sourceBundle: {
                files: [
                  { path: "pod.json", bytesBase64: podManifest },
                  { path: "script.cs", bytesBase64: scriptFile },
                ],
              },
            },
            by,
            { target: { kind: "document", ...DOC_ACT } },
          )
          .pipe(
            Effect.provide(ctx),
            Effect.provide(FeedDepsNoopLayer),
            Effect.provideService(RequestIdentity, humanIdentity),
          ),
      );
      expect(parkedScript.state).toBe("unknown");
      expect(nativeSteps).toHaveLength(1);
      expect(nativeSteps[0]?.key).toBe("revit.detail.elements");

      probeOutcome = "succeeded";
      await settle(journal.reconcile().pipe(Effect.provide(ctx)));
      const [settledScript] = await settle(
        journal
          .read({ id: parkedScript.id })
          .pipe(Effect.provide(ctx), Effect.provideService(RequestIdentity, humanIdentity)),
      );
      expect(settledScript?.state).toBe("incomplete");
      expect(settledScript?.steps[0]?.state).toBe("succeeded");
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("W2-2B-SETTINGS-PUBLISH-RACE: post-confirm basis publish conflict stays non-fatal and preserves succeeded state + home-write retirement", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-settings-race-2b-"));
    cleanup.push(dir);
    const home = join(dir, "home");
    const settingsDir = join(home, "Settings");
    mkdirSync(settingsDir, { recursive: true });
    const filePath = join(settingsDir, "ducts.json");
    const initialBytes = `${JSON.stringify({ designFriction: 0.08 }, null, 2)}\n`;
    writeFileSync(filePath, initialBytes);

    const prevFirm = process.env[productPathNames.sharedRootVariable];
    process.env[productPathNames.sharedRootVariable] = home;
    const scope = Scope.makeUnsafe();
    try {
      const config = resolveDesktopHostConfig();
      const coreLayer = desktopHostLayer(config, {
        ports: {
          authorityDb: { path: join(dir, "pe.db") },
          cacheDb: { path: join(dir, "cache.db") },
          blobs: { rootDir: join(dir, "blobs") },
          contentStore: {
            resolveHomes: async () => [{ tier: "firm", root: home, writable: true }],
            stateRoot: () => stateTree(dir),
          },
        },
      });
      const ctx = await settle(Layer.build(coreLayer).pipe(Scope.provide(scope)));
      const workRead = Context.get(ctx, WorkRead);
      const workWrite = Context.get(ctx, WorkWrite);
      const workRoutes = Context.get(ctx, WorkRoutes);
      const journal = Context.get(ctx, ActionJournal);
      const runRegistry = Context.get(ctx, RunRegistry);

      const workspace = new RouteWorkspace({
        registrations: createRouteRegistrations((effect) =>
          settle(effect.pipe(Effect.provide(ctx))),
        ),
        workRead,
        workWrite,
        workRoutes,
        run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
      });
      await workspace.ready;

      const humanIdentity: RequestIdentityValue = {
        requestId: "req-settings-race-1",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );
      const key = {
        binding: "file" as const,
        route: "settings" as const,
        file: { home: "firm" as const, path: "Settings/ducts.json" },
      };
      const initialSha = createHash("sha256").update(initialBytes).digest("hex");

      // Adopt basis and stage an edit.
      const pub = await workspace.publish(
        key,
        "settings",
        by,
        [
          {
            path: ["basis"],
            value: { file: key.file, rawContent: initialBytes, sha256: initialSha },
          },
          {
            path: ["fields", "", "edit"],
            value: { value: JSON.stringify({ designFriction: 0.09 }, null, 2) },
          },
        ],
        0,
      );
      expect(pub, JSON.stringify(pub)).toMatchObject({ ok: true });
      const view = await workspace.view(key, "settings");
      const handle = { key, revision: view!.revision };

      // Wrap workspace with a Layer-style adapter whose `publish` always conflicts to exercise the post-confirm race!
      let publishAttempts = 0;
      const conflictingWorkspace = {
        view: (...args: Parameters<RouteWorkspace["view"]>) => workspace.view(...args),
        read: (...args: Parameters<RouteWorkspace["read"]>) => workspace.read(...args),
        publish: async () => {
          publishAttempts++;
          return { ok: false, reason: "stale_revision", revision: view!.revision + 1 } as never;
        },
      } as unknown as RouteWorkspace;

      const fleet = { roster: Effect.succeed(makeRoster()) };
      const cmds = settingsFileExecutors(fleet, {
        homesServices: ctx as unknown as Context.Context<HomesServices>,
        workspace: conflictingWorkspace,
      });

      const receipt = await settle(
        journal
          .execute(cmds["settings.apply"]!, { work: handle } as never, by)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      );
      expect(publishAttempts).toBe(5);
      expect(receipt.state).toBe("succeeded");
      if (receipt.state === "succeeded") {
        expect((receipt.result as { publication: unknown }).publication).toBeNull();
      }
      expect(JSON.parse(readFileSync(filePath, "utf8")).designFriction).toBe(0.09);
      expect(Array.isArray(receipt.retirements)).toBe(true);
      if (Array.isArray(receipt.retirements)) {
        expect(receipt.retirements.length).toBeGreaterThan(0);
      }
    } finally {
      await settle(Scope.close(scope, Exit.void));
      if (prevFirm === undefined) delete process.env[productPathNames.sharedRootVariable];
      else process.env[productPathNames.sharedRootVariable] = prevFirm;
    }
  });

  test("W2-2B-GATEWAY-LOCAL-AND-KEY: unknown command returns typed 404 Refused, pod.member.compose refuses at bind, and settingsGatewayLocal enforces expectedPath", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-gw-key-2b-"));
    cleanup.push(dir);
    const home = join(dir, "home");
    mkdirSync(join(home, "Settings"), { recursive: true });
    const prevFirm = process.env[productPathNames.sharedRootVariable];
    process.env[productPathNames.sharedRootVariable] = home;
    const scope = Scope.makeUnsafe();
    try {
      const config = resolveDesktopHostConfig();
      const coreLayer = desktopHostLayer(config, {
        ports: {
          authorityDb: { path: join(dir, "pe.db") },
          cacheDb: { path: join(dir, "cache.db") },
          blobs: { rootDir: join(dir, "blobs") },
          contentStore: {
            resolveHomes: async () => [{ tier: "firm", root: home, writable: true }],
            stateRoot: () => stateTree(dir),
          },
        },
      });
      const ctx = await settle(Layer.build(coreLayer).pipe(Scope.provide(scope)));
      const journal = Context.get(ctx, ActionJournal);
      const fleet = Context.get(ctx, RevitFleet);
      const runRegistry = Context.get(ctx, RunRegistry);
      const humanIdentity: RequestIdentityValue = {
        requestId: "req-gw-key-1",
        caller: { kind: "human", via: "local" },
        readOnly: false,
      };
      const by = await settle(
        writer(humanIdentity).pipe(Effect.provideService(RunRegistry, runRegistry)),
      );

      // (1) Unknown key via bindCommandRuntime.execute -> typed 404 Refused (command.unknown), NOT a 500 Defect!
      const runtime = bindCommandRuntime(
        journal,
        fleet,
        {
          native: () => {},
          product: () => {},
          desktop: () => {},
          republish: () => {},
        } as never,
        { config } as never,
        () => Effect.fail(new Refused({ problem: "n/a", message: "n/a", status: 409 })),
        () => "http://127.0.0.1:0",
      );
      const unknownExit = await settle(
        Effect.result(
          runtime
            .execute(
              {
                id: randomUUID(),
                key: "totally.unknown.command",
                target: { kind: "host" },
                input: {},
              },
              by,
            )
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(unknownExit._tag).toBe("Failure");
      if (unknownExit._tag === "Failure") {
        expect(unknownExit.failure).toBeInstanceOf(Refused);
        expect(unknownExit.failure.status).toBe(404);
        expect(unknownExit.failure.problem).toBe("command.unknown");
      }

      // (2) gatewayExecutor("pod.member.compose") refuses at bind (never admits an unimplemented local handler).
      const composeCmd = gatewayExecutor(
        "pod.member.compose",
        fleet,
        () => Effect.fail(new Refused({ problem: "n/a", message: "n/a", status: 409 })),
        undefined as never,
      );
      const composeExit = await settle(
        Effect.result(
          journal
            .execute(composeCmd, { pod: "demo", path: "settings/a.json" }, by)
            .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
        ),
      );
      expect(composeExit._tag).toBe("Failure");
      if (composeExit._tag === "Failure") {
        expect(composeExit.failure).toBeInstanceOf(Refused);
        expect(composeExit.failure.message).toMatch(/no declared external effect adapter/);
      }

      // (3) settingsGatewayLocal forwards expectedPath to writeSettingTier and refuses mismatched path (409).
      const local = settingsGatewayLocal(
        async () => undefined,
        ctx as unknown as Context.Context<HomesServices>,
      );
      await expect(
        local["settings.tiers.write"](
          {
            owner: "ducts",
            tier: "firm",
            expectedSha256: null,
            path: ["designFriction"],
            value: 0.09,
          },
          undefined,
          {
            identity: humanIdentity,
            expectedPath: join(dir, "wrong-path.json"),
          },
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await settle(Scope.close(scope, Exit.void));
      if (prevFirm === undefined) delete process.env[productPathNames.sharedRootVariable];
      else process.env[productPathNames.sharedRootVariable] = prevFirm;
    }
  });

  test("compose.ts localPortsLayer wires verifyDesktopDocumentFence into the pe-revit-cli StepContribution", async () => {
    const dir = makeIsolatedTempDir(join(tmpdir(), "pe-compose-fence-2b-"));
    cleanup.push(dir);
    const scope = Scope.makeUnsafe();
    const config = resolveDesktopHostConfig();
    const ports = Layer.mergeAll(
      localPortsLayer(config, {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
      }),
      makeTestMachineLayer({}),
    );
    const ctx = await settle(Layer.build(ports).pipe(Scope.provide(scope)));
    try {
      const contribs = Context.get(ctx, HostContributions);
      const revitCli = contribs.steps.find((s) => s.kind === "pe-revit-cli");
      expect(revitCli).toBeDefined();
      const outcome = await settle(
        revitCli!
          .dispatch({
            requestId: "req-compose-fence-1",
            key: "instances.save",
            input: {
              argv: ["doc", "save", "--request-id", "req-compose-fence-1"],
              document: DOC_ACT,
              process: { pid: 99999, processStartUtc: "2026-12-13T10:00:00.000Z" },
            },
          })
          .pipe(Effect.provide(ctx)),
      );
      // Fails closed inside `verifyDesktopDocumentFence` (NOT "verification is required" and NOT spawning pe-revit).
      expect(outcome.kind).toBe("refused");
      if (outcome.kind === "refused") {
        expect(outcome.message).not.toMatch(/verification is required/);
        expect(outcome.message).toMatch(/document key or open fence changed/);
      }
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });
});
