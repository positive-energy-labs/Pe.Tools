import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import Module from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { findBrowserExecutable, playwrightCacheCandidates } from "../src/discover.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function touch(path: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "#!/bin/sh\n", { mode: 0o755 });
  return path;
}

test("playwrightCacheCandidates orders newest full chromium ahead of older revisions and headless shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-pw-cache-"));
  tempDirs.push(root);
  const older = await touch(join(root, "chromium-1100", "chrome-linux", "chrome"));
  const newer = await touch(join(root, "chromium-1255", "chrome-linux64", "chrome"));
  const shell = await touch(
    join(
      root,
      "chromium_headless_shell-1300",
      "chrome-headless-shell-linux64",
      "chrome-headless-shell",
    ),
  );

  const candidates = await playwrightCacheCandidates([root]);
  const iNew = candidates.indexOf(newer);
  const iOld = candidates.indexOf(older);
  const iShell = candidates.indexOf(shell);
  expect(iNew).toBeGreaterThanOrEqual(0);
  expect(iOld).toBeGreaterThan(iNew);
  expect(iShell).toBeGreaterThan(iOld);
});

test.skipIf(process.platform !== "linux")(
  "findBrowserExecutable resolves Playwright cache on Linux when playwright-core cannot be required",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pe-pw-fallback-"));
    tempDirs.push(root);
    const fakeChrome = await touch(join(root, "chromium-9999", "chrome-linux64", "chrome"));
    const prevPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const mod = Module as unknown as {
      _resolveFilename: (request: string, ...rest: unknown[]) => string;
    };
    const origResolve = mod._resolveFilename;
    process.env.PLAYWRIGHT_BROWSERS_PATH = root;
    mod._resolveFilename = function (request: string, ...rest: unknown[]) {
      if (request === "playwright-core") {
        const err = new Error("Cannot find module 'playwright-core'") as NodeJS.ErrnoException;
        err.code = "MODULE_NOT_FOUND";
        throw err;
      }
      return origResolve.call(this, request, ...rest);
    };
    try {
      const found = await findBrowserExecutable();
      expect(found).toBe(resolve(fakeChrome));
    } finally {
      mod._resolveFilename = origResolve;
      if (prevPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      else process.env.PLAYWRIGHT_BROWSERS_PATH = prevPath;
    }
  },
);
