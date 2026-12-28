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
  const host = join(root, "apps/host");
  const node = join(root, "apps/runtime/node.exe");
  try {
    mkdirSync(dirname(node), { recursive: true });
    mkdirSync(host);
    copyFileSync(process.execPath, node);
    copyFileSync(join(repo, "product.payloads.json"), join(root, "product.install.json"));
    await run({
      root,
      host,
      runApp(script, body, ...args) {
        const entry = join(root, "apps", script);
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
        } else await assert.rejects(read, e => e.message.includes("/apps/host/liteparse.mjs") && e.message.includes("Repair the installed host payload"));
      `,
          join(repo, "ts/products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf"),
        );
    }),
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "an installed browser launch leaves through the Host's breakaway door, records the browser's own PID and stops a browser that never opens its port",
  () =>
    withInstall(async ({ root, host, runApp }) => {
      const executable = realpathSync(await findBrowserExecutable());
      const silent = join(root, "silent.sh");
      const silentPid = join(root, "silent.pid");
      writeFileSync(silent, `#!/bin/sh\necho $$ > '${silentPid}'\nexec sleep 300\n`, {
        mode: 0o755,
      });
      const log = join(root, "breakaway.log");
      writeFileSync(
        join(host, "Pe.Host.exe"),
        `#!/bin/sh\n[ "$1 $2" = "--breakaway --pid-file" ] || exit 64\necho "$1" >> '${log}'\npid_file=$3\nshift 3\n"$@" &\necho $! > "$pid_file"\nwait $!\n`,
        { mode: 0o755 },
      );
      for (const script of apps)
        runApp(
          script,
          `
          import assert from "node:assert/strict";
          import { readFileSync, readlinkSync } from "node:fs";
          import { dirname } from "node:path";
          import { openBrowser } from ${source("browser/src/index.ts")};
          const [home, executablePath, silent, silentPid] = process.argv.slice(2);
          const session = await openBrowser({ direct: true, home, executablePath, lifetime: "session" });
          try {
            assert.equal(dirname(readlinkSync("/proc/" + session.info.pid + "/exe")), dirname(executablePath));
          } finally {
            await session.close();
          }
          await assert.rejects(
            openBrowser({ direct: true, home, executablePath: silent, lifetime: "session", timeoutMs: 1000 }),
            { code: "Timeout", message: /already be open/ },
          );
          assert.throws(() => process.kill(Number(readFileSync(silentPid, "utf8")), 0), { code: "ESRCH" });
        `,
          join(root, "browser-home"),
          executable,
          silent,
          silentPid,
        );
      expect(readFileSync(log, "utf8")).toBe("--breakaway\n".repeat(2 * apps.length));
    }),
  60_000,
);
