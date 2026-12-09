import fs, {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { documentKeySchema } from "@pe/agent-contracts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { sha256Hex } from "./cas/index.ts";
import { CaptureKinds } from "./kept-captures.ts";
import { CacheReadings } from "./sqlite/cache-readings.ts";
import { runEffect } from "./tests/effect-test.ts";

const probeSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/),
  value: z.string(),
});

describe("KeptCaptures quarantine-on-put and verified-read refusal (CAS-CONTRACT Invariant 7)", () => {
  test("verified read refuses mismatched bytes with ContentAddressCorruption; put quarantines and heals without erasing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-kept-captures-"));
    const storage = stateTree(join(dir, "capture")).directory("captures");
    const cache = new CacheReadings(storage, join(dir, "aps"), () => new Date().toISOString());
    const target = documentKeySchema.parse("cold-probe-document");
    const collect = Effect.succeed({ capture: { value: "expected" } });
    const realOpenSync = fs.openSync;
    const origWarn = console.warn;
    const warnings: string[] = [];

    let publishBeforePut: (() => void) | undefined;
    const forensicCas = {
      ...cache.cas,
      putBytes: (...args: Parameters<typeof cache.cas.putBytes>) => {
        publishBeforePut?.();
        publishBeforePut = undefined;
        return cache.cas.putBytes(...args);
      },
    };
    const captures = new CaptureKinds(storage, cache.db, forensicCas).of("cas-probe", probeSchema);
    const refresh = () => runEffect(captures.refresh(target, collect, Effect.succeed(true)));

    const quarantineFiles = () => {
      const qDir = join(cache.cas.rootDir, "quarantine");
      if (!existsSync(qDir)) return [];
      return readdirSync(qDir).map((name) => ({
        path: join(qDir, name),
        text: readFileSync(join(qDir, name), "utf8"),
      }));
    };

    try {
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      const initial = await refresh();
      const expected = JSON.stringify(initial.capture);
      const address = cache.cas.pathOf(sha256Hex(Buffer.from(expected, "utf8")));
      const sameLength = JSON.stringify(
        probeSchema.parse({ ...initial.capture, value: "conflict" }),
      );
      const longer = JSON.stringify(
        probeSchema.parse({ ...initial.capture, value: "longer conflicting value" }),
      );
      expect(sameLength.length).toBe(expected.length);

      const atomicExternalPublish = (data: string) => {
        const tmp = `${address}.external`;
        writeFileSync(tmp, data, "utf8");
        fs.renameSync(tmp, address);
      };

      // 1. Static schema-valid mismatch (same length and longer):
      // Verified reads refuse with ContentAddressCorruption; put quarantines and heals.
      for (const conflict of [sameLength, longer]) {
        atomicExternalPublish(conflict);
        await expect(captures.saved(initial.capture.id)).rejects.toMatchObject({
          code: "ContentAddressCorruption",
        });
        await expect(captures.savedText(initial.capture.id)).rejects.toMatchObject({
          code: "ContentAddressCorruption",
        });
        await expect(captures.list()).rejects.toMatchObject({
          code: "ContentAddressCorruption",
        });

        warnings.length = 0;
        const healed = await refresh();
        expect(healed.capture).toEqual(initial.capture);
        expect(readFileSync(address, "utf8")).toBe(expected);
        const quarantined = quarantineFiles();
        expect(quarantined.some((entry) => entry.text === conflict)).toBe(true);
        expect(warnings.some((line) => line.includes("quarantine"))).toBe(true);
      }

      // 2. Concurrent mismatch arriving right before putBytes: quarantined and healed.
      writeFileSync(address, expected, "utf8");
      const beforePutConflict = JSON.stringify(
        probeSchema.parse({ ...initial.capture, value: "raced-before-put" }),
      );
      publishBeforePut = () => atomicExternalPublish(beforePutConflict);
      const healedBeforePut = await refresh();
      expect(healedBeforePut.capture).toEqual(initial.capture);
      expect(readFileSync(address, "utf8")).toBe(expected);
      expect(quarantineFiles().some((entry) => entry.text === beforePutConflict)).toBe(true);

      // 3. Concurrent mismatch arriving during fresh write before linkSync: quarantined and healed.
      rmSync(address);
      const freshRaceConflict = JSON.stringify(
        probeSchema.parse({ ...initial.capture, value: "raced-before-link" }),
      );
      let injectedOnFresh = false;
      fs.openSync = ((path, flags, mode) => {
        const fd = realOpenSync(path, flags, mode);
        if (!injectedOnFresh && String(path).endsWith(".tmp")) {
          injectedOnFresh = true;
          atomicExternalPublish(freshRaceConflict);
        }
        return fd;
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      const healedFreshRace = await refresh();
      expect(injectedOnFresh).toBe(true);
      expect(healedFreshRace.capture).toEqual(initial.capture);
      expect(readFileSync(address, "utf8")).toBe(expected);
      expect(quarantineFiles().some((entry) => entry.text === freshRaceConflict)).toBe(true);

      // 4. Genuine corrupt bytes (not schema-valid) also quarantine and heal cleanly.
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
      writeFileSync(address, Buffer.alloc(expected.length, 0));
      const healedZero = await refresh();
      expect(healedZero.capture).toEqual(initial.capture);
      expect(readFileSync(address, "utf8")).toBe(expected);
    } finally {
      console.warn = origWarn;
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
      await cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
