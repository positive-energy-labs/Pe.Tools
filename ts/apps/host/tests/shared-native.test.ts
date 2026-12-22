import { browserGuardianPlugin } from "@pe/browser/build";
import { liteParseNativePlugin } from "@pe/mcps/build";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "vite-plus/test";

test("the installed host, Pea and both browser workers share the host's native files", async () => {
  const repo = resolve(import.meta.dirname, "../../../..");
  const root = mkdtempSync(join(tmpdir(), "Pe native ü # "));
  const host = join(root, "bin/host");
  const node = join(root, "bin/runtime/node.exe");
  const source = (file: string) => JSON.stringify(pathToFileURL(join(repo, "ts/packages", file)));
  try {
    mkdirSync(dirname(node), { recursive: true });
    copyFileSync(process.execPath, node);
    copyFileSync(join(repo, "product.payloads.json"), join(root, "product.payloads.json"));
    if (process.platform === "win32") {
      await browserGuardianPlugin(host).closeBundle();
      await liteParseNativePlugin(host).closeBundle();
    }

    for (const script of [
      "t3/dist/bin.mjs",
      "host/worker-entry.mjs",
      "pea/main.mjs",
      "pea/worker-entry.mjs",
    ]) {
      const entry = join(root, "bin", script);
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(
        entry,
        `
        import assert from "node:assert/strict";
        import { windowsGuardianExecutable } from ${source("browser/src/native-guardian.ts")};
        import { createReadDocumentTool } from ${source("mcps/src/shared/read-document.ts")};
        const [expected, pdf] = process.argv.slice(2);
        const guardian = windowsGuardianExecutable("unused");
        if (process.platform === "win32") assert.equal(await guardian, expected);
        else await assert.rejects(guardian, e => e.code === "UnsupportedRuntime" && e.message.includes(expected));
        if (!process.argv[1].endsWith("worker-entry.mjs")) {
          const tool = createReadDocumentTool(() => async () => null);
          const read = tool.execute({path: pdf, pages: "1", image: true}, {});
          if (process.platform === "win32") {
            const result = await read;
            assert.match(result.text, /Linear Bar Grille/);
            assert.equal(result.images[0].data.slice(0, 8), "iVBORw0K");
          } else await assert.rejects(read, e => e.message.includes("/bin/host/liteparse.mjs") && e.message.includes("Repair the installed host payload"));
        }
      `,
      );
      execFileSync(
        node,
        [
          entry,
          join(host, "Pe.Browser.Guardian.exe"),
          join(repo, "ts/products/ducts/domain/src/fixtures/catalogs/price-lbp/lbp.pdf"),
        ],
        {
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
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);
