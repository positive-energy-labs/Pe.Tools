import { fixtureFence } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { Context, Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { detachedBridge, sessionView, effectTest } from "./effect-test.ts";
import { SdkSession, SdkDriver, readSessionScope, sdkSession } from "../src/sdk-session.ts";
import {
  HOST_RPC_SDK_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
} from "@pe/host-contracts/operation-types";
import { RevitBridge, type HostBridgeEvent } from "@pe/host-internal/bridge";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { hostOwnership } from "../src/host-ownership.ts";
import { replay } from "./sdk-replay.ts";
import { installFakeSdkCli } from "./sdk-cli-fixture.ts";

test("the public session header decodes exact identity without a private broker id", () => {
  const exact = { session: "sdk-session", processIncarnation: { pid: 42, startedAt: 1000 } };
  expect(
    readSessionScope({
      [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify(exact),
      [HOST_RPC_DOCUMENT_KEY_HEADER]: "open",
    }),
  ).toEqual({ session: exact, documentKey: "open" });
  expect(() =>
    readSessionScope({
      [HOST_RPC_SDK_SESSION_HEADER]: JSON.stringify({ ...exact, id: "mixed-selector" }),
    }),
  ).toThrow();
});

test("the document read header carries the opaque key", () => {
  const key = "project:file:c:/models/A %2B+#.rvt";
  const header = { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(key) };
  expect(readSessionScope(header)).toEqual({ documentKey: key });
});

effectTest("exact SDK preparation refuses duplicate keys within the named session", () =>
  Effect.gen(function* () {
    const documentKey = "project:file:c:/models/admitted.rvt";
    const documentFence = fixtureFence({ openId: "admitted" });
    const startedAt = 1000;
    const bridge = {
      list: Effect.succeed([
        sessionView({
          ...hostOwnership,
          connected: true,
          sessionId: "attachment",
          processId: process.pid,
          processStartUtcUnixMs: startedAt,
          state: {
            openDocuments: [
              { key: documentKey, openId: "lagging" },
              { key: documentKey, openId: "admitted" },
            ],
          },
        }),
      ]),
    };
    const release = yield* Effect.acquireRelease(
      Effect.promise(() =>
        installFakeSdkCli(() =>
          replay("doc-list", {
            result: { documents: [] },
            resolved: {
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot: hostOwnership.sourceRoot,
              installedRoot: hostOwnership.installedRoot,
              pid: process.pid,
              processStartUtc: new Date(startedAt).toISOString(),
              id: null,
              how: null,
              buildStamp: null,
              observedAtUtc: new Date(startedAt).toISOString(),
              origin: null,
            },
          }),
        ),
      ),
      (fn) => Effect.sync(fn),
    );
    void release;
    const result = yield* sdkSession(bridge, {
      documentKey,
      documentFence,
      bridgeSessionId: "attachment",
    }).pipe(Effect.result);
    expect(result).toMatchObject({ _tag: "Failure", failure: { message: "ambiguous" } });
  }),
);

effectTest("a caller that names no Revit is refused even when exactly one is attached", () =>
  Effect.gen(function* () {
    const bridge = {
      list: Effect.succeed([
        sessionView({
          ...hostOwnership,
          connected: true,
          sessionId: "the-only-attachment",
          sdkSessionId: "sdk-session",
          processId: process.pid,
          processStartUtcUnixMs: 1000,
        }),
      ]),
    };
    const asked: (readonly string[])[] = [];
    yield* Effect.acquireRelease(
      Effect.promise(() =>
        installFakeSdkCli((argv) => {
          asked.push(argv);
          throw Error("the SDK default ladder must not run");
        }),
      ),
      (fn) => Effect.sync(fn),
    );
    const result = yield* sdkSession(bridge, {}).pipe(Effect.result);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { problem: "session-required", status: 409, nativeOutcome: "never-dispatched" },
    });
    expect(asked).toEqual([]);
  }),
);

effectTest(
  "scoped SDK cache invalidates on bridge changes and never falls back across incarnations or owners",
  () =>
    Effect.gen(function* () {
      let startedAt = 1000;
      let sdkStart = 1000;
      let sourceRoot = hostOwnership.sourceRoot;
      let calls = 0;
      let changesDuringResolution = 0;
      let changed: (() => void) | undefined;
      let duplicate = false;
      let namedConnected = true;
      let sdkSessionId: string | null = "sdk-session";
      const requests: (readonly string[])[] = [];
      let lifetime = "open";
      const documentKey = "project:file:c:/models/a.rvt";
      const bridge = detachedBridge({
        list: Effect.sync(() => [
          sessionView({
            ...hostOwnership,
            connected: namedConnected,
            sessionId: "attachment",
            sdkSessionId,
            processId: process.pid,
            processStartUtcUnixMs: startedAt,
            state: { openDocuments: [{ openId: lifetime, key: documentKey }] },
          }),
          ...(duplicate
            ? [
                sessionView({
                  ...hostOwnership,
                  connected: true,
                  sessionId: "another-attachment",
                  sdkSessionId: "sdk-session",
                  processId: process.pid + 1,
                  processStartUtcUnixMs: startedAt,
                  state: { openDocuments: [{ openId: "another-open", key: documentKey }] },
                }),
              ]
            : []),
        ]),
        subscribe: (listener: (event: HostBridgeEvent) => void) => {
          changed = () => listener({ kind: "state-sync", sessionId: "attachment" });
          return () => {
            changed = undefined;
          };
        },
      });
      const driver = (argv: readonly string[]) =>
        Effect.sync(() => {
          requests.push(argv);
          calls++;
          if (changesDuringResolution > 0) {
            changesDuringResolution--;
            changed!();
          }
          return replay("doc-list", {
            result: { documents: [] },
            resolved: {
              payload: hostOwnership.lane === "dev" ? "checkout" : "installed",
              sourceRoot,
              installedRoot: hostOwnership.installedRoot,
              pid: process.pid,
              processStartUtc: new Date(sdkStart).toISOString(),
              id: null,
              how: null,
              buildStamp: null,
              observedAtUtc: new Date(sdkStart).toISOString(),
              origin: null,
            },
          });
        });
      const services = yield* Layer.build(
        SdkSession.layer.pipe(
          Layer.provide(
            Layer.mergeAll(Layer.succeed(RevitBridge, bridge), Layer.succeed(SdkDriver, driver)),
          ),
        ),
      );
      const sdk = Context.get(services, SdkSession);
      const scope = { bridgeSessionId: "attachment", documentKey };
      const resolve = sdk
        .resolve(scope)
        .pipe(
          Effect.provideService(
            RequestIdentity,
            admittedRequestIdentity({ kind: "anonymous" }, scope),
          ),
        );
      expect((yield* resolve).processIncarnation).toEqual({ pid: process.pid, startedAt: 1000 });
      expect(requests.at(-1)).toContain("--id");
      expect(requests.at(-1)).toContain("sdk-session");
      expect(requests.at(-1)).not.toContain("--pid");
      yield* resolve;
      expect(calls).toBe(1);
      changed!();
      yield* resolve;
      expect(calls).toBe(2);
      // One frame mid-admission: the SDK owner re-admits from scratch (a second SDK read) and succeeds.
      changed!();
      changesDuringResolution = 1;
      expect((yield* resolve).processIncarnation).toEqual({ pid: process.pid, startedAt: 1000 });
      expect(calls).toBe(4);
      // Frames on every pass: bounded at one re-admission, then the refusal stands.
      changed!();
      changesDuringResolution = 2;
      const raced = yield* resolve.pipe(Effect.result);
      expect(raced._tag).toBe("Failure");
      if (raced._tag === "Failure")
        expect(raced.failure.message).toContain("SDK attachment changed during resolution");
      expect(calls).toBe(6);
      const closed = {
        bridgeSessionId: "attachment",
        documentKey: "project:file:c:/models/closed.rvt",
      };
      const closedRead = sdk
        .resolve(closed)
        .pipe(
          Effect.provideService(
            RequestIdentity,
            admittedRequestIdentity({ kind: "anonymous" }, closed),
          ),
          Effect.result,
        );
      expect((yield* closedRead)._tag).toBe("Failure");
      startedAt = 2000;
      changed!();
      expect((yield* resolve.pipe(Effect.result))._tag).toBe("Failure");
      sdkStart = 2000;
      sourceRoot = "C:/foreign-checkout";
      expect((yield* resolve.pipe(Effect.result))._tag).toBe("Failure");
      sourceRoot = hostOwnership.sourceRoot;
      const exact = {
        session: {
          session: "sdk-session",
          processIncarnation: { pid: process.pid, startedAt: 2000 },
        },
        documentKey,
      };
      const exactRead = (scope: typeof exact) =>
        sdk
          .resolve(scope)
          .pipe(
            Effect.provideService(
              RequestIdentity,
              admittedRequestIdentity({ kind: "anonymous" }, scope),
            ),
          );
      expect((yield* exactRead(exact)).processIncarnation).toEqual(
        exact.session.processIncarnation,
      );
      const beforeStale = calls;
      const stale = {
        ...exact,
        session: { ...exact.session, processIncarnation: { pid: process.pid, startedAt: 1000 } },
      };
      expect((yield* exactRead(stale).pipe(Effect.result))._tag).toBe("Failure");
      expect(calls).toBe(beforeStale);
      duplicate = true;
      expect((yield* exactRead(exact).pipe(Effect.result))._tag).toBe("Failure");
      expect(calls).toBe(beforeStale);
      duplicate = false;
      expect(
        (yield* exactRead({ ...exact, documentKey: "project:file:c:/models/closed.rvt" }).pipe(
          Effect.result,
        ))._tag,
      ).toBe("Failure");

      const keyed = { documentKey };
      const readByKey = sdk
        .resolve(keyed)
        .pipe(
          Effect.provideService(
            RequestIdentity,
            admittedRequestIdentity({ kind: "anonymous" }, keyed),
          ),
        );
      // The key outlives the open: the same key resolves the reopened lifetime under a new fence.
      expect((yield* readByKey).openDocumentLifetime).toEqual({
        key: documentKey,
        fence: fixtureFence({ openId: "open" }),
      });
      lifetime = "reopened";
      changed?.();
      expect((yield* readByKey).openDocumentLifetime).toEqual({
        key: documentKey,
        fence: fixtureFence({ openId: "reopened" }),
      });
      duplicate = true;
      const ambiguous = yield* readByKey.pipe(Effect.result);
      expect(ambiguous).toMatchObject({ _tag: "Failure", failure: { message: "ambiguous" } });
      expect((yield* resolve).sessionId).toBe("attachment");
      duplicate = false;
      sdkSessionId = null;
      changed?.();
      expect((yield* resolve).sessionId).toBe("attachment");
      expect(requests.at(-1)).toContain("--pid");
      expect(requests.at(-1)).toContain(String(process.pid));
      expect(requests.at(-1)).not.toContain("--id");
      namedConnected = false;
      changed?.();
      expect(yield* resolve.pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { message: "document-closed" },
      });
    }),
);
