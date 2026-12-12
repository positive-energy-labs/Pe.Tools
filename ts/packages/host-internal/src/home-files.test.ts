/**
 * Zero-mock real-filesystem witnesses for `desktopHomeDirectorySource` symlink/traversal containment (P-044a / I1 & I2).
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { desktopHomeDirectorySource } from "./home-files.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("desktopHomeDirectorySource real-filesystem containment (I1 & I2)", () => {
  test("listCatalogFolders refuses symlinked subfolders escaping the home root (I1)", async () => {
    const base = mkdtempSync(join(tmpdir(), "pe-home-files-i1-"));
    temps.push(base);
    const homeRoot = join(base, "home");
    const outsideRoot = join(base, "outside-secret");
    mkdirSync(join(homeRoot, "Catalogs", "valid-cat"), { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });
    writeFileSync(join(outsideRoot, "secret.txt"), "do-not-read");
    symlinkSync(outsideRoot, join(homeRoot, "Catalogs", "escaped-cat"), "dir");

    const listed = await desktopHomeDirectorySource.listCatalogFolders(
      { root: homeRoot, tier: "user" },
      "Catalogs",
    );
    expect(listed.error).toBeUndefined();
    expect(listed.folders).toEqual(["valid-cat"]);
  });

  test("readFileBytes refuses symlinked files escaping the home root and parent traversal (I2)", async () => {
    const base = mkdtempSync(join(tmpdir(), "pe-home-files-i2-"));
    temps.push(base);
    const homeRoot = join(base, "home");
    const outsideFile = join(base, "secret.json");
    mkdirSync(join(homeRoot, "Settings"), { recursive: true });
    writeFileSync(join(homeRoot, "Settings", "ok.json"), '{"safe":true}');
    writeFileSync(outsideFile, '{"secret":true}');
    symlinkSync(outsideFile, join(homeRoot, "Settings", "escape.json"), "file");

    const home = { root: homeRoot, tier: "user" as const };
    const ok = await desktopHomeDirectorySource.readFileBytes(home, "Settings/ok.json");
    const symlinked = await desktopHomeDirectorySource.readFileBytes(home, "Settings/escape.json");
    const traversed = await desktopHomeDirectorySource.readFileBytes(home, "../secret.json");
    expect({
      ok: ok ? Buffer.from(ok).toString("utf8") : null,
      symlinked,
      traversed,
    }).toEqual({
      ok: '{"safe":true}',
      symlinked: null,
      traversed: null,
    });
  });
});
