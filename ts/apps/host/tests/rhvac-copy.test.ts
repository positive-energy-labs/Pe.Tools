import { RhvacRunner, sha256Hex, HeavyReadCache } from "@pe/host-core";
import { cacheKey, heavyReadCacheLayer, jsonCacheCodec } from "@pe/host-core/cache";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { readRhvacFile } from "@pe/host-internal/rhvac-file";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { rhvacHashDesktop } from "../src/local/rhvac-runner.ts";
import { settle, settleExit } from "./effect-test.ts";

const bytes = "a load report";
const sha256 = sha256Hex(Buffer.from(bytes));
const file = (name: string) => {
  const path = join(mkdtempSync(join(tmpdir(), "pe-rhvac-copy-")), name);
  writeFileSync(path, bytes);
  return path;
};
const hash = (name: string) =>
  rhvacHashDesktop({ path: file(name) }).pipe(Effect.provide(NodeServices.layer));

test("A shared report copy, named by its hash alone, reads as a load report, and another file is still refused", async () => {
  expect(await settle(hash(sha256))).toBe(sha256);
  expect(await settle(hash("clinic.R10"))).toBe(sha256);
  expect((await settleExit(hash("notes.txt")))._tag).toBe("Failure");
});

test("A cached extraction from before systems were read is not used, and the new one is", async () => {
  let inspections = 0;
  const table = (row: object) => ({ rows: [row] });
  const runner = Layer.succeed(RhvacRunner, {
    run: ({ op }) =>
      Effect.sync(() => {
        if (op === "hash") return sha256;
        inspections += 1;
        const tables = {
          Room: table({ Identifier: 1 }),
          System: table({ Identifier: 31 }),
          OutdoorDesign: table({ SummerOutdoorDryBulb: 100 }),
        };
        return { schemaVersion: 1, source: { sha256 }, tables };
      }),
  });
  const layer = heavyReadCacheLayer.pipe(
    Layer.provideMerge(createInMemoryTestLayer({ serviceName: "rhvac-copy" }).layer),
  );
  const [first, second] = await settle(
    Effect.gen(function* () {
      const cache = yield* HeavyReadCache;
      yield* cache.put(cacheKey("rhvac-file", "sha256", sha256), jsonCacheCodec<unknown>(), {
        sha256,
        tables: { Room: table({ Identifier: 1 }) },
      });
      return [yield* readRhvacFile("clinic.r10", cache), yield* readRhvacFile("clinic.r10", cache)];
    }).pipe(Effect.provide(Layer.merge(layer, runner)), Effect.scoped),
  );
  expect(first!.tables.System.rows).toEqual([{ Identifier: 31 }]);
  expect(first!.tables).toMatchObject({ OutdoorDesign: table({ SummerOutdoorDryBulb: 100 }) });
  expect(second).toEqual(first);
  expect(inspections).toBe(1);
});
