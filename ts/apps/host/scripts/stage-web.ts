// Stages the built web SPA and the single-server plugin into the host payload (contract with the
// C# installer: static root = <dir of Pe.Host.exe>/web/client, plugin beside the executable). Run via `pnpm --filter @pe/host build:payload`.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { splitWebMaps } from "./web-maps.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "..", "web", "dist", "client");
const dest = join(here, "..", "dist-installed", "web", "client");

if (!existsSync(src)) {
  console.error(`web build not found at ${src} — run \`pnpm --filter @pe/web build\` first`);
  process.exit(1);
}
// light-dark() lowered to a prefers-color-scheme query ignores a saved theme (ground's inline
// color-scheme): the web and Pages CSS must be built for Chromium (apps/web/vite.config.ts).
// Any @supports left is a branch for another engine the build did not strip (tools/chromium-css.ts).
const lowered = (file: string) => {
  const css = readFileSync(file, "utf8");
  if (css.includes("--lightningcss-dark"))
    throw Error(`${file} lowers light-dark(); build its CSS for Chromium 123+ (cssTarget)`);
  if (css.includes("@supports"))
    throw Error(
      `${file} carries an @supports branch; strip it for Chromium (tools/chromium-css.ts)`,
    );
};
for (const name of readdirSync(join(src, "assets")).filter((n) => n.endsWith(".css")))
  lowered(join(src, "assets", name));
// Maps stay private: outside dist-installed (the installer payload), keyed by chunk debug id.
const maps = join(here, "..", "dist", "web-maps");
const split = splitWebMaps(src, dest, maps);
console.log(`staged web SPA -> ${dest}; ${split.length} private maps -> ${maps}`);

// The single-server plugin ships beside the web root it serves: <dir of Pe.Host.exe>/pe-plugin.mjs.
const plugin = join(here, "..", "dist", "pe-plugin.mjs");
if (!existsSync(plugin)) {
  console.error(
    `plugin build not found at ${plugin} — run \`pnpm --filter @pe/host build:plugin\` first`,
  );
  process.exit(1);
}
cpSync(plugin, join(here, "..", "dist-installed", "pe-plugin.mjs"));
console.log(`staged host plugin -> ${join(here, "..", "dist-installed", "pe-plugin.mjs")}`);

// Page assets (pages-route.ts reads them from <dir of Pe.Host.exe>/pages when installed).
const pages = join(here, "..", "dist-installed", "pages");
rmSync(pages, { recursive: true, force: true });
const { createJiti } = await import("jiti");
const { PAGE_LIBRARY_SOURCES } = await createJiti(import.meta.url).import<
  typeof import("../src/page-library-sources.ts")
>("../src/page-library-sources.ts");
for (const [name, source] of Object.entries(PAGE_LIBRARY_SOURCES)) {
  const from = fileURLToPath(
    new URL(source, new URL("../src/page-library-sources.ts", import.meta.url)),
  );
  const to = join(pages, name);
  mkdirSync(dirname(to), { recursive: true });
  // A UI bundle built outside NODE_ENV=production calls jsxDEV, which production React lacks: no control would draw.
  if (name === "ui/pe-ui.css") lowered(from);
  if (name === "ui/pe-ui.js" && readFileSync(from, "utf8").includes("jsxDEV"))
    throw Error(`${from} is a development build (jsxDEV); rebuild @pe/ui with NODE_ENV=production`);
  cpSync(from, to);
}
console.log(`staged page assets -> ${pages}`);

// Shipped Pods (installed-pods.ts imports <dir of Pe.Host.exe>/pods/*.zip on first run). Each
// examples/pods/<folder> is exported by the production exporter, so the zip is exactly what a
// user's own export would carry. An empty capture store: a shipped Pod that names a capture refuses.
// The exporter's module graph resolves host ownership on load; staging is a build step on the source lane.
process.env.PE_LANE ??= "dev";
const { exportPod } = await createJiti(import.meta.url).import<
  typeof import("../src/pod-transfer.ts")
>("../src/pod-transfer.ts");
const { PictureCaptures } = await createJiti(import.meta.url).import<
  typeof import("../src/captures-route.ts")
>("../src/captures-route.ts");
const { listPackages } = await createJiti(import.meta.url).import<
  typeof import("../src/packages.ts")
>("../src/packages.ts");
const { stateTree } = await createJiti(import.meta.url).import<
  typeof import("@pe/host-contracts/service-identity")
>("@pe/host-contracts/service-identity");
const examples = join(here, "..", "..", "..", "..", "examples", "pods");
const shipped = join(here, "..", "dist-installed", "pods");
rmSync(shipped, { recursive: true, force: true });
const noCaptures = new PictureCaptures(
  stateTree(join(shipped, ".no-captures")).directory("captures"),
  0,
  () => 0,
);
const listing = await listPackages({ podsRoots: examples });
if (listing.unreadable.length) {
  console.error(`unreadable example pods: ${JSON.stringify(listing.unreadable)}`);
  process.exit(1);
}
for (const pod of listing.packages) {
  const result = await exportPod(
    { pod: pod.id, archivePath: join(shipped, `${pod.id}.zip`) },
    { podsRoot: examples, captures: noCaptures },
  );
  console.log(`staged pod ${result.id} -> ${result.archivePath} (sha256 ${result.archiveSha256})`);
}
