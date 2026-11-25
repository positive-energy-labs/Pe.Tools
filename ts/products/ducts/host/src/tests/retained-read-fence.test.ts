import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { addressSchema, type DocumentActTarget } from "@pe/agent-contracts";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { RetainedReadings } from "@pe/host-internal/retained-readings";
import { NativeReadRecorder } from "@pe/host-internal/dispatch";
import { admittedRequestIdentity, RequestIdentity } from "@pe/host-internal/request-identity";

import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../../packages/agent-contracts/tests/document-fixture.ts";
import { retainedNativeRead } from "../../../../../apps/host/src/call-route.ts";
import { recordRead, writeAct } from "../../../../../apps/host/src/read-fences.ts";
import { pea } from "../../../../../apps/host/tests/callers.ts";
import { effectTest } from "../../../../../apps/host/tests/effect-test.ts";

const ref = { session: "session", openId: "open-a" };
const ranOn: DocumentActTarget = { key: fixtureDocumentKey(ref), fence: fixtureFence(ref) };
const target = { kind: "document" as const, ref, ...ranOn };
const descriptor = {
  operationKey: "ducts.snapshot.roster",
  operation: { key: "ducts.snapshot.roster", intent: "Read" as const },
  processIncarnation: { pid: 42, startedAt: 1000 },
  openDocumentLifetime: { openId: ref.openId },
  freshnessGeneration: "generation:0",
  representation: "overview" as const,
  responseSchemaVersion: "1",
};

effectTest("a retained cache hit fences the agent's write unless recording is suppressed", () =>
  Effect.gen(function* () {
    const owner = new RetainedReadings();
    const actualTarget = {
      processIncarnation: descriptor.processIncarnation,
      openDocumentLifetime: descriptor.openDocumentLifetime,
    };
    let reads = 0;
    const read = retainedNativeRead(
      owner,
      {
        key: "ducts.snapshot.roster",
        input: { selector: { kind: "roster" } },
        scope: { bridgeSessionId: ref.session, openDocumentId: ref.openId },
      },
      {},
      {
        document: () =>
          Effect.succeed({ ...ref, key: ranOn.key, address: addressSchema.parse("C:/model.rvt") }),
        basis: undefined,
      },
    ).pipe(
      Effect.provideService(HostNativeRead, {
        resolve: () => Effect.succeed({ ...descriptor, normalizedInput: "{}" }),
        read: () =>
          Effect.gen(function* () {
            const identity = yield* RequestIdentity;
            const recorder = yield* NativeReadRecorder;
            (recorder ?? ((act) => recordRead(identity.caller, act)))(ranOn);
            return {
              value: {},
              nativeRequestId: `native-${++reads}`,
              actualTarget,
              freshness: { freshnessGeneration: "generation:0" },
              cost: {},
              outcome: "committed" as const,
            };
          }),
      }),
    );
    const agent = pea("retained-fence");
    yield* read.pipe(
      Effect.provideService(
        RequestIdentity,
        admittedRequestIdentity({ kind: "human", via: "local" }, {}),
      ),
    );
    const cached = yield* read.pipe(
      Effect.provideService(RequestIdentity, admittedRequestIdentity(agent, {})),
    );
    expect(cached.headers["x-pe-reading-reused"]).toBe("true");
    expect(reads).toBe(1);
    expect(writeAct(agent, target, false)).toEqual(ranOn);

    const noRecord = pea("retained-no-record");
    yield* read.pipe(
      Effect.provideService(RequestIdentity, admittedRequestIdentity(noRecord, {})),
      Effect.provideService(NativeReadRecorder, null),
    );
    expect(() => writeAct(noRecord, target, false)).toThrow("Read this document before writing it");
  }),
);
