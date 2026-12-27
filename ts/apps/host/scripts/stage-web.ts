import { webClient as src } from "../../../scripts/web-paths.ts";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classicRevit } from "../src/pages/classic.ts";
import { splitWebMaps } from "./web-maps.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const dest = join(here, "..", "dist-installed", "web", "client");

if (!existsSync(join(src, "index.html"))) {
  console.error(`web build not found at ${src} — run \`pnpm --filter @pe/web build\` first`);
  process.exit(1);
}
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
const maps = join(here, "..", "dist", "web-maps");
const split = splitWebMaps(src, dest, maps);
console.log(`staged web SPA -> ${dest}; ${split.length} private maps -> ${maps}`);

for (const name of readdirSync(join(here, "..", "dist")).filter((file) => file.endsWith(".mjs"))) {
  cpSync(join(here, "..", "dist", name), join(here, "..", "dist-installed", name));
}

cpSync(join(here, "..", "dist", "sdk"), join(here, "..", "dist-installed", "sdk"), {
  recursive: true,
});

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
  if (name === "ui/pe-ui.css") lowered(from);
  if (name === "ui/pe-ui.js" && readFileSync(from, "utf8").includes("jsxDEV"))
    throw Error(`${from} is a development build (jsxDEV); rebuild @pe/ui with NODE_ENV=production`);
  if (name === "revit.js") {
    writeFileSync(to, classicRevit(readFileSync(from, "utf8")));
    continue;
  }
  cpSync(from, to);
}
console.log(`staged page assets -> ${pages}`);

process.env.PE_LANE ??= "dev";
const { listPackages } = await createJiti(import.meta.url).import<
  typeof import("../src/pod-index.ts")
>("../src/pod-index.ts");
const examples = join(here, "..", "..", "..", "..", "examples", "pods");
const shipped = join(here, "..", "dist-installed", "pods");
rmSync(shipped, { recursive: true, force: true });
const listing = await listPackages({ podsRoots: examples });
if (listing.unreadable.length) {
  console.error(`unreadable example pods: ${JSON.stringify(listing.unreadable)}`);
  process.exit(1);
}
for (const pod of listing.packages) {
  const errors = pod.diagnostics.filter((d) => d.severity === "error");
  if (errors.length) {
    console.error(`invalid example pod ${pod.id}: ${JSON.stringify(errors)}`);
    process.exit(1);
  }
  const destDir = join(shipped, pod.id);
  for (const member of pod.members) {
    const target = join(destDir, member.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, member.bytes);
  }
  console.log(`staged pod ${pod.id} -> ${destDir} (${pod.members.length} files)`);
}
