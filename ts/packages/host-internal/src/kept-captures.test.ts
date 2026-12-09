import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("KeptCaptures forensic conflict refusal", () => {
  test("CASQ2(b): refuses a schema-valid conflicting capture whether static or published concurrently before put/link/rename", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pe-kept-captures-"));
    const storage = stateTree(join(dir, "capture")).directory("captures");
    const cache = new CacheReadings(storage, join(dir, "aps"), () => new Date().toISOString());
    const target = documentKeySchema.parse("cold-probe-document");
    const collect = Effect.succeed({ capture: { value: "expected" } });
    const realOpenSync = fs.openSync;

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

    try {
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

      // 1. Static conflicts (same length and longer).
      for (const conflict of [sameLength, longer]) {
        atomicExternalPublish(conflict);
        await expect(refresh()).rejects.toMatchObject({ code: "ContentAddressCorruption" });
        expect(readFileSync(address, "utf8")).toBe(conflict);
      }

      // 2. TOCTOU between check and putBytes (Sol probe-fixed.log Q3 mode: between-check-and-put).
      writeFileSync(address, expected, "utf8");
      publishBeforePut = () => atomicExternalPublish(sameLength);
      await expect(refresh()).rejects.toMatchObject({ code: "ContentAddressCorruption" });
      expect(readFileSync(address, "utf8")).toBe(sameLength);

      // 3. TOCTOU during fresh write: target is absent when putBytes starts, conflict arrives before linkSync.
      rmSync(address);
      let injectedOnFresh = false;
      fs.openSync = ((path, flags, mode) => {
        const fd = realOpenSync(path, flags, mode);
        if (!injectedOnFresh && String(path).endsWith(".tmp")) {
          injectedOnFresh = true;
          atomicExternalPublish(sameLength);
        }
        return fd;
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      await expect(refresh()).rejects.toMatchObject({ code: "ContentAddressCorruption" });
      expect(injectedOnFresh).toBe(true);
      expect(readFileSync(address, "utf8")).toBe(sameLength);

      // 4. TOCTOU during heal: target is invalid JSON when putBytes starts, conflict arrives before renameSync.
      writeFileSync(address, "corrupt-not-json", "utf8");
      let injectedOnHeal = false;
      fs.openSync = ((path, flags, mode) => {
        const fd = realOpenSync(path, flags, mode);
        if (!injectedOnHeal && String(path).endsWith(".tmp")) {
          injectedOnHeal = true;
          atomicExternalPublish(sameLength);
        }
        return fd;
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      await expect(refresh()).rejects.toMatchObject({ code: "ContentAddressCorruption" });
      expect(injectedOnHeal).toBe(true);
      expect(readFileSync(address, "utf8")).toBe(sameLength);

      // 5. Genuine corrupt bytes (not schema-valid) still heal cleanly.
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
      writeFileSync(address, Buffer.alloc(expected.length, 0));
      const healed = await refresh();
      expect(healed.capture).toEqual(initial.capture);
      expect(readFileSync(address, "utf8")).toBe(expected);
    } finally {
      fs.openSync = realOpenSync;
      syncBuiltinESMExports();
      await cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
