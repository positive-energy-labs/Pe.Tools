import { Effect, Option } from "effect";
import { expect } from "vite-plus/test";
import { BlobStore } from "../src/ports.ts";
import { sha256Hex } from "../src/sha256.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

effectTest("Space chunks deduplicate in the single BlobStore CAS by sha256", () =>
  Effect.gen(function* () {
    const blobs = yield* BlobStore;
    const chunks = Array.from({ length: 16 }, (_, i) => new Uint8Array([i >> 8, i & 255, 0xaa]));
    for (const chunk of chunks) {
      const first = yield* blobs.put(chunk, true);
      const second = yield* blobs.put(chunk, true);
      expect(first.sha256).toBe(sha256Hex(chunk));
      expect(second).toEqual(first);
      expect(Option.getOrThrow(yield* blobs.get(first.sha256))).toEqual(chunk);
    }
  }).pipe(Effect.provide(createInMemoryTestLayer().layer)),
);
