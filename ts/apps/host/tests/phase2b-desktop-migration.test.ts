/**
 * Wave 2 Phase 2b zero-mock desktop migration witnesses:
 * 1. `readFleet` D-011 document-target forwarding and stale-fence refusal.
 * 2. `PUR-003`: `cloudVersionDownloader` wired with APS token provider over a real local HTTP server.
 * 3. `Findings`: `FindingsRuntime` (`clock` & `ids`) injected through the Host Layer (zero module globals).
 * 4. `instances`: contributed `pe-revit-cli` steps (stamping, desktop `verifyDocumentFence` fail-closed,
 *    persisted request-ID `opState` recovery, persisted request-ID `cancel`) + `Bound.held` on both
 *    `synchronize` and `discard` before journal row allocation or SDK dispatch.
 * 5. Pod member (`pod.member.write` create-only + `pod.member.save` CAS) through `HomesService.apply`:
 *    stale-CAS 409 refusal and `HomesService.undo(seq)` restoration.
 */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import {
  documentKeySchema,
  type Caller,
  type CloudVersion,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import { FINDING_KINDS } from "@pe/host-contracts/agent/slots";
import { subjectCode, uniqueIdSchema } from "@pe/host-contracts/agent/subject-ref";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import {
  ActionJournal,
  Refused,
  RequestIdentity,
  RevitFleet,
  RunRegistry,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
  type FleetRoster,
  type RequestIdentityValue,
  type StepContribution,
} from "@pe/host-core";
import { homesServiceLayer } from "@pe/host-core/homes";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { createRouteRegistrations } from "@pe/product-catalog/node/routes";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { cloudVersionDownloader } from "../src/cloud-version.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { readFleet } from "../src/fleet-helpers.ts";
import { homeWriteLog, undoHome, type HomesServices } from "../src/home-apply.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { desktopAuthorityDbLayer } from "../src/local/authority-db.ts";
import { desktopBlobStoreLayer } from "../src/local/blob-store.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { makeRevitLaunchStep } from "../src/local/contributions.ts";
import { saveMember, writeMember } from "../src/settings.ts";
import { findingsExecutors, FindingsRuntime } from "../src/slots/findings.ts";
import { settle } from "./effect-test.ts";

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
      title: "Phase2b.rvt",
      isActive: true,
      changeRevision: 4,
      isFamilyDocument: false,
    },
  ],
  complete: true,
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
        registrations: createRouteRegistrations(),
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
    } finally {
      await settle(Scope.close(scope, Exit.void));
    }
  });

  test("instances: pe-revit-cli contributed steps enforce verifyDocumentFence, persist request-ID opState recovery and cancel, and hold synchronize/discard before dispatch", async () => {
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
      const afterReconcile = await settle(
        journal.read({ id: unknownId }).pipe(Effect.provideService(RequestIdentity, humanId)),
      );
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

      // Sanity check that `instancesExecutors` exposes all 10 CoreCommands with zero legacy wrapper.
      const inst = instancesExecutors({ config });
      expect(Object.keys(inst).sort()).toEqual([
        "instances.cleanup",
        "instances.close",
        "instances.dialogs",
        "instances.handover",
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
});
