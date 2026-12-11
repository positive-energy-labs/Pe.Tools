import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { tierHome } from "@pe/host-internal/settings-files";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { applyHomeFile, homeFileKind } from "../src/home-apply.ts";
import { hostPeDb, hostState } from "../src/host-ownership.ts";
import { homeWriteSource } from "../src/tiered-settings.ts";
import { human } from "./callers.ts";
import { removeTestRoot } from "./storage.ts";

/** Runs at the rename that publishes a home file: the moment `pe.db` must already hold the record. */
const atRename = vi.hoisted(() => ({
  hook: null as null | ((from: string, to: string) => void),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    atRename.hook?.(String(from), String(to));
    fs.renameSync(from, to);
  };
  return { ...fs, default: { ...fs, renameSync }, renameSync };
});
afterEach(() => {
  atRename.hook = null;
});

/** A firm home with `Settings/ducts.json`, and what a second `pe.db` connection sees of it. */
function firmHome() {
  const root = mkdtempSync(join(tmpdir(), "pe-file-apply-order-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", join(root, "firm"));
  mkdirSync(join(root, "firm", "Settings"), { recursive: true });
  const home = tierHome("firm", null).home!;
  const path = join(home, "Settings", "ducts.json");
  const initial = '{"designFriction":0.07}';
  writeFileSync(path, initial);
  const file = homeFileKind.in(hostState().home({ root: home, tier: "firm" }), [
    "Settings",
    "ducts.json",
  ]);
  /** Another reader of `pe.db`: it sees only what has committed. */
  const committed = () => {
    const reader = new DatabaseSync(hostPeDb().path, { readOnly: true });
    try {
      return reader
        .prepare("SELECT sha256, undone_at FROM home_write WHERE path = ? ORDER BY seq")
        .all(path) as { sha256: string; undone_at: string | null }[];
    } finally {
      reader.close();
    }
  };
  return {
    path,
    file,
    initial,
    committed,
    leftovers: () => readdirSync(join(home, "Settings")).filter((name) => name !== "ducts.json"),
    apply: { place: "ducts", home, owner: "ducts", tier: "firm", by: human, at: "now" } as const,
    async close() {
      vi.unstubAllEnvs();
      await removeTestRoot(root);
    },
  };
}

test("apply(file) commits its home_write row before the rename publishes the file", async () => {
  const f = firmHome();
  try {
    const bytes = '{"designFriction":0.09}';
    const seen: unknown[] = [];
    atRename.hook = (_from, to) => {
      if (to !== f.path) return;
      // The file has not moved yet, and another connection already reads the committed row.
      seen.push({ onDisk: readFileSync(f.path, "utf8"), rows: f.committed() });
    };
    const wrote = applyHomeFile(f.file, bytes, sha256Hex(f.initial), f.apply);
    expect(wrote).toMatchObject({ ok: true, sha256: sha256Hex(bytes) });
    expect(seen).toEqual([
      { onDisk: f.initial, rows: [{ sha256: sha256Hex(bytes), undone_at: null }] },
    ]);
    expect(readFileSync(f.path, "utf8")).toBe(bytes);
  } finally {
    await f.close();
  }
});

test("a rename that fails after the record retracts the row and leaves no temp file", async () => {
  const f = firmHome();
  try {
    atRename.hook = (_from, to) => {
      if (to === f.path) throw Object.assign(Error("denied"), { code: "EACCES" });
    };
    expect(() =>
      applyHomeFile(f.file, '{"designFriction":0.09}', sha256Hex(f.initial), f.apply),
    ).toThrow("denied");
    expect(readFileSync(f.path, "utf8")).toBe(f.initial);
    expect(f.committed()).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("undo commits its mark before the restore publishes; a failed restore clears the mark", async () => {
  const f = firmHome();
  try {
    const bytes = '{"designFriction":0.09}';
    const saved = applyHomeFile(f.file, bytes, sha256Hex(f.initial), f.apply);
    if (!saved.ok) throw Error("Expected the save to land");
    const ref = { home: f.path, sha256: saved.sha256 };

    atRename.hook = (_from, to) => {
      if (to === f.path) throw Object.assign(Error("denied"), { code: "EACCES" });
    };
    await expect(homeWriteSource.step(ref, human)).rejects.toThrow("denied");
    expect(readFileSync(f.path, "utf8")).toBe(bytes);
    expect(f.committed()).toEqual([{ sha256: saved.sha256, undone_at: null }]);
    expect(f.leftovers()).toEqual([]);

    const seen: unknown[] = [];
    atRename.hook = (_from, to) => {
      if (to !== f.path) return;
      seen.push({ onDisk: readFileSync(f.path, "utf8"), rows: f.committed() });
    };
    expect(await homeWriteSource.step(ref, human)).toMatchObject({ ok: true });
    expect(seen).toEqual([
      { onDisk: bytes, rows: [{ sha256: saved.sha256, undone_at: expect.any(String) }] },
    ]);
    expect(readFileSync(f.path, "utf8")).toBe(f.initial);
  } finally {
    await f.close();
  }
});
