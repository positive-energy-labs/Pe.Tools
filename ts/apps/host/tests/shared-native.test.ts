import { findBrowserExecutable } from "@pe/browser";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
const source = (file: string) => JSON.stringify(pathToFileURL(join(repo, "ts/packages", file)));

async function withInstall(
  run: (install: {
    root: string;
    host: string;
    runApp: (script: string, body: string, ...args: string[]) => void;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "Pe native ü # "));
  const host = join(root, "bin/host");
  const node = join(root, "bin/runtime/node.exe");
  try {
    mkdirSync(dirname(node), { recursive: true });
    mkdirSync(host);
    copyFileSync(process.execPath, node);
    copyFileSync(join(repo, "product.payloads.json"), join(root, "product.payloads.json"));
    await run({
      root,
      host,
      runApp(script, body, ...args) {
        const entry = join(root, "bin", script);
        mkdirSync(dirname(entry), { recursive: true });
        writeFileSync(entry, body);
        execFileSync(node, [entry, ...args], {
          cwd: root,
          windowsHide: true,
          env: {
            ...process.env,
            PE_LANE: "installed",
            PE_HOST_LANE: "",
            PE_HOST_RUNTIME_ROOT: "",
            PE_TOOLS_PRODUCT_HOME: "",
            PE_TOOLS_SOURCE_ROOT: "",
            T3CODE_PLUGIN_ENTRY: join(host, "pe-plugin.mjs"),
          },
        });
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const apps = ["t3/dist/bin.mjs", "pea/main.mjs"];

test(
  "the installed host and Pea share the host's LiteParse files",
  () =>
    withInstall(async ({ host, runApp }) => {
      if (process.platform === "win32") await liteParseNativePlugin(host).closeBundle();
      for (const script of apps)
        runApp(
          script,
          `
        import assert from "node:assert/strict";
        import { createReadDocumentTool } from ${source("mcps/src/shared/read-document.ts")};
        const tool = createReadDocumentTool(() => async () => null);
        const read = tool.execute({path: process.argv[2], pages: "1", image: true}, {});
        if (process.platform === "win32") {
          const result = await read;
          assert.match(result.text, /Linear Bar Grille/);
          assert.equal(result.images[0].data.slice(0, 8), "iVBORw0K");
        } else await assert.rejects(read, e => e.message.includes("/bin/host/liteparse.mjs") && e.message.includes("Repair the installed host payload"));
      `,
          join(repo, "ts/products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf"),
        );
    }),
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "an installed browser launch leaves through the Host's breakaway door and records the browser's own PID",
  () =>
    withInstall(async ({ root, host, runApp }) => {
      const executable = realpathSync(await findBrowserExecutable());
      const log = join(root, "breakaway.log");
      writeFileSync(
        join(host, "Pe.Host.exe"),
        `#!/bin/sh\n[ "$1" = --breakaway ] || exit 64\necho "$1" >> '${log}'\nshift\n"$@" &\nwait $!\n`,
        { mode: 0o755 },
      );
      for (const script of apps)
        runApp(
          script,
          `
          import assert from "node:assert/strict";
          import { readlinkSync } from "node:fs";
          import { openBrowser } from ${source("browser/src/index.ts")};
          const [home, executablePath] = process.argv.slice(2);
          const session = await openBrowser({ direct: true, home, executablePath, lifetime: "session" });
          try {
            assert.equal(readlinkSync("/proc/" + session.info.pid + "/exe"), executablePath);
          } finally {
            await session.close();
          }
        `,
          join(root, "browser-home"),
          executable,
        );
      expect(readFileSync(log, "utf8")).toBe("--breakaway\n".repeat(apps.length));
    }),
  60_000,
);
