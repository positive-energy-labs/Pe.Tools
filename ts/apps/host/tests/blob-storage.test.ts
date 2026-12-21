import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit } from "effect";
import { expect } from "vite-plus/test";
import { makeDesktopBlobStore, makeDesktopCacheBlobStore } from "../src/local/blob-store.ts";
import { effectTest } from "./effect-test.ts";

effectTest.skipIf(process.platform === "win32", "directory symlinks")(
  "cache sweep and individual reclamation cannot follow a pool or shard link to retained evidence",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "pe-cache-alias-"))),
        (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
      );
      const authority = makeDesktopBlobStore(dir);
      const bytes = Buffer.from("retained");
      const { sha256 } = yield* authority.put(bytes, true);
      const path = authority.pathOf(sha256);
      const disposable = join(dir, "disposable");
      const cache = makeDesktopCacheBlobStore(disposable);
      const shard = join(disposable, "blobs", "sha256", sha256.slice(0, 2));
      mkdirSync(dirname(shard), { recursive: true });
      symlinkSync(dirname(path), shard);
      expect(cache.sweep(() => false)).toBe(0);
      expect(Exit.isFailure(yield* Effect.exit(cache.remove(sha256)))).toBe(true);
      expect(readFileSync(path)).toEqual(bytes);
      rmSync(disposable, { recursive: true });
      symlinkSync(dir, disposable);
      expect(() => cache.sweep(() => false)).toThrow();
      expect(Exit.isFailure(yield* Effect.exit(cache.remove(sha256)))).toBe(true);
      expect(readFileSync(path)).toEqual(bytes);
    }),
);
