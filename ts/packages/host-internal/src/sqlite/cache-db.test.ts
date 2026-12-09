import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect } from "vite-plus/test";
import { z } from "zod";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { contract } from "@pe/host-contracts/agent/handle";
import { product } from "@pe/host-contracts/agent/product";
import { effectTest } from "../tests/effect-test.ts";
import { RetainedReadings, declareRetained, openCacheDbSync } from "./index.ts";

const makeTempDir = () => mkdtempSync(join(tmpdir(), "pe-cache-db-test-"));

describe("cache.db", () => {
  effectTest(
    "RetainedReadings indexes reading_element rows in cache.db and invalidates granularly by UniqueId",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (d) =>
          Effect.sync(() => rmSync(d, { recursive: true, force: true })),
        );
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => openCacheDbSync(join(dir, "cache.db"))),
          (handle) => Effect.sync(() => handle.close()),
        );
        const key = "revit.context.summary";
        declareRetained(
          product({
            id: "cache-retained-el-test",
            says: "Element invalidation probe",
            homes: {},
            cells: {},
            routes: {},
            commands: {},
            preflights: [],
            readings: {
              probe: {
                handle: contract("cache.retained.probe", {
                  input: z.object({ kind: z.literal("cache-el-probe"), target: documentKeySchema }),
                  data: z.object({}),
                  uses: [key],
                }),
                sources: [],
                load: { resource: true, scope: "document", calls: { [key]: {} } },
              },
            },
          }),
        );
        const docKey = documentKeySchema.parse("project:file:C:/Models/test.rvt");
        const readings = new RetainedReadings(undefined, db);
        const req = { kind: "cache-el-probe", target: docKey } as const;
        const first = yield* readings.read(
          req,
          Effect.succeed({
            value: { ok: true },
            nativeRequestId: "r-1",
            target: {
              session: "s1",
              document: "C:/Models/test.rvt",
              documentKey: docKey,
              ranOn: {
                key: docKey,
                fence: { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 },
              },
            },
            elementUniqueIds: ["uid-duct-42", "uid-fan-7"],
          }),
        );
        expect(first.reused).toBe(false);

        // Unrelated element does not invalidate.
        expect(readings.invalidateByUniqueIds(["uid-unrelated"])).toBe(0);

        // Touched element invalidates via reading_element lookup!
        expect(readings.invalidateByUniqueIds(["uid-duct-42"])).toBe(1);
      }),
  );
});
