import { readFile, writeFile } from "node:fs/promises";

const pod = new URL("../../../../examples/pods/snowdon-circuits/", import.meta.url);
const page = new URL("pages/tour/", pod);
const read = async (name, base = page) =>
  (await readFile(new URL(name, base), "utf8")).replaceAll("\r\n", "\n");
const [template, calc, circuits, styles, instruments, app] = await Promise.all([
  read("index.source.html"),
  read("calc.mjs"),
  read("circuits.mjs"),
  read("styles.mjs"),
  read("instruments.mjs"),
  read("page.js"),
]);
// The snowdon-circuits tour's hosted index.html, projected from its authored modules (gate: --check).
// This authored graph contains only local, single-line imports. React and the UI belong to each shell.
const body = (source) => source.replace(/^import[^\n]*\n/gm, "").replace(/^export /gm, "");
const shared = [calc, circuits, styles, instruments].map(body).join("\n");
const sources = { calc, circuits, styles, instruments, app };
const safeScript = (text) => text.replace(/<\/script/gi, "<\\/script");
const html = template
  .replace("<!-- PE -->", () => '<script src="/pages/pe.js"></script>')
  .replace(
    "<!-- SOURCE -->",
    () =>
      `<script id="page-source" type="application/json">${safeScript(JSON.stringify(sources))}</script>`,
  )
  .replace("<!-- PAGE -->", () => `<script>${safeScript(shared)}\n${safeScript(app)}</script>`);

for (const [destination, text] of [[new URL("index.html", page), html]]) {
  if (process.argv.includes("--check")) {
    if ((await readFile(destination, "utf8")).replaceAll("\r\n", "\n") !== text)
      throw Error(
        `${destination.pathname} is stale; run node ts/apps/host/scripts/snowdon-tour-page.mjs`,
      );
  } else await writeFile(destination, text);
}
console.log(`Hosted Page: ${Buffer.byteLength(html)} bytes; portable export is owned by the host`);
