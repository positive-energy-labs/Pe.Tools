import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openCacheDbSync, reading as rows } from "@pe/host-internal/sqlite";
import { createCasStore } from "@pe/host-internal/cas";
import { Effect } from "effect";
import { desc } from "drizzle-orm";
import { expect, test } from "vite-plus/test";
import { reading, withStore } from "./cache-crash-writer.ts";

test("cache.db rolls back a killed save and indexes concurrent schedules in commit order across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-cache-crash-"));
  try {
    await withStore(root, (store) => store.saveSchedule(reading(0)));
    const started = performance.now();
    const child = spawn(
      process.execPath,
      [
        "--import",
        "jiti/register",
        fileURLToPath(new URL("./cache-crash-writer.ts", import.meta.url)),
        "--interrupt-cache",
        root,
      ],
      { stdio: "inherit", timeout: 25000 },
    );
    const [code, signal] = await once(child, "exit");
    // Names the stop: still loading, stalled before the marker, or the wrong exit.
    const exit = {
      code,
      signal,
      elapsedMs: Math.round(performance.now() - started),
      loaded: existsSync(join(root, "loaded")),
      beforeCommit: existsSync(join(root, "before-commit")),
    };
    expect(exit, JSON.stringify(exit)).toMatchObject({
      loaded: true,
      beforeCommit: true,
      ...(process.platform === "win32" ? { code: 1 } : { signal: "SIGKILL" }),
    });
    expect(readFileSync(join(root, "before-commit"), "utf8")).toBe("999");
    await withStore(root, async (store) => {
      await expect(store.schedule(reading(999).id)).rejects.toThrow("re-read");
      expect(await store.scheduleWork("sheet")).toEqual(reading(0));
      expect(await store.scheduleHistory("sheet")).toEqual([
        { id: reading(0).id, at: reading(0).capturedAt, label: "grid read" },
      ]);
    });
    await Promise.all(
      [0, 1].map((offset) =>
        withStore(root, (store) =>
          Effect.all(
            Array.from({ length: 28 }, (_, n) => store.saveSchedule(reading(n * 2 + offset + 1))),
            { concurrency: "unbounded" },
          ),
        ),
      ),
    );
    // Re-saving a prior observation moves it to the front without changing its capture time.
    await withStore(root, (store) => store.saveSchedule(reading(0)));
    const db = openCacheDbSync(join(root, "cache.db"));
    const committed = (() => {
      try {
        return db.db.select().from(rows).orderBy(desc(rows.seq)).all();
      } finally {
        db.close();
      }
    })();
    expect(committed).toHaveLength(57);
    expect(committed[0]?.observationId).toBe(reading(0).id);
    const saved = new Map(Array.from({ length: 57 }, (_, n) => [reading(n).id, reading(n)]));
    await withStore(root, async (store) => {
      expect(await store.scheduleWork("sheet")).toEqual(reading(0));
      for (const [id, value] of saved) expect(await store.schedule(id)).toEqual(value);
      expect(await store.scheduleHistory("sheet")).toEqual(
        committed.slice(0, 50).map(({ observationId: id }) => ({
          id,
          at: saved.get(id!)!.capturedAt,
          label: "grid read",
        })),
      );
    });
    rmSync(createCasStore(join(root, "blobs")).pathOf(committed[0]!.blobSha!));
    await withStore(root, async (store) => {
      await expect(store.schedule(reading(0).id)).rejects.toThrow("re-read");
      expect(await store.scheduleWork("sheet")).toBeNull();
      expect((await store.scheduleHistory("sheet")).some((row) => row.id === reading(0).id)).toBe(
        false,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
