import { Effect } from "effect";
import { expect } from "vite-plus/test";
import { AuthorityDb } from "../src/ports.ts";
import { sha256Hex } from "../src/sha256.ts";
import {
  abandonGeometry,
  readGeometry,
  retainGeometry,
  stageGeometry,
} from "../src/space/geometry.ts";
import { geometryChunk, pendingGeometry } from "../src/space/geometry-schema.ts";
import { effectTest } from "./effect-test.ts";
import { createInMemoryTestLayer } from "./in-memory-layer.ts";

effectTest(
  "overlapping publications share pending chunks until the first commit or the last cancellation",
  () =>
    Effect.gen(function* () {
      const db = yield* AuthorityDb;
      const input = Array.from({ length: 260 }, (_, i) => new Uint8Array([i >> 8, i & 255]));
      const refs = (parts: Uint8Array[]) => new Map(parts.map((b) => [sha256Hex(b), b.byteLength]));
      const stage = (id: string, parts: Uint8Array[]) =>
        stageGeometry(db, id, new Map(parts.map((b) => [sha256Hex(b), b])), refs(parts));
      const a = input.slice(0, 200),
        b = input.slice(60);
      const counts = db.read((tx) => [
        tx.select({ sha: geometryChunk.sha }).from(geometryChunk).all().length,
        tx.select().from(pendingGeometry).all().length,
      ]);
      yield* stage("A", a);
      yield* stage("B", b);
      expect(yield* counts).toEqual([260, 400]);
      const invisible = yield* readGeometry(db, refs(input));
      expect([...invisible.values()].every((r) => r.kind === "missing")).toBe(true);
      yield* abandonGeometry(db, "A");
      expect(yield* counts).toEqual([200, 200]);
      yield* abandonGeometry(db, "B");
      expect(yield* counts).toEqual([0, 0]);

      yield* stage("C", a);
      yield* stage("D", b);
      yield* db.tx("commit overlapping geometry", (tx) => retainGeometry(tx, "D"));
      expect(yield* counts).toEqual([260, 60]);
      yield* abandonGeometry(db, "C");
      expect(yield* counts).toEqual([200, 0]);
      const retained = yield* readGeometry(db, refs(input));
      for (const [i, bytes] of input.entries()) {
        expect(retained.get(sha256Hex(bytes))).toEqual(
          i < 60 ? { kind: "missing" } : { kind: "verified", bytes },
        );
      }
    }).pipe(Effect.provide(createInMemoryTestLayer().layer)),
);
