import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Rolldown } from "vite-plus";

const vite = createRequire(import.meta.url).resolve("vite-plus/package.json");
const entry = createRequire(vite).resolve("@voidzero-dev/vite-plus-core/rolldown");
const { rolldown } = (await import(pathToFileURL(entry).href)) as {
  rolldown: typeof Rolldown.rolldown;
};
const bundle = await rolldown({
  input: fileURLToPath(import.meta.resolve("@pe/ducts-domain")),
  platform: "neutral",
  onLog(level, log, forward) {
    if (log.code === "UNRESOLVED_IMPORT") throw Error(log.message);
    forward(level, log);
  },
});
try {
  const file = new URL("../dist/ducts-domain.mjs", import.meta.url);
  const { output } = await bundle.generate({ format: "esm", file: fileURLToPath(file) });
  const [chunk] = output;
  if (output.length !== 1 || chunk?.type !== "chunk") throw Error("Expected one ESM file");
  const external = [...chunk.imports, ...chunk.dynamicImports];
  if (external.length) throw Error(`External imports: ${external.join(", ")}`);
  // Check every resolved file, including modules the final optimizer could remove.
  const inputs = await bundle.watchFiles;
  const forbidden = inputs.filter((file) =>
    /\/(generated|effect|@pe\/revit-client|fixtures)\/|\.generated\.|[.-]fixture\.|\/agent\/(index|product|handle|command-handle)\.ts$/.test(
      file.replaceAll("\\", "/"),
    ),
  );
  if (forbidden.length) throw Error(`Unexpected dependencies:\n${forbidden.join("\n")}`);
  if (!process.argv.includes("--check")) {
    await mkdir(new URL(".", file), { recursive: true });
    await writeFile(file, chunk.code);
  }
  console.log(`${chunk.fileName}: ${inputs.length} inputs, 0 external imports`);
} finally {
  await bundle.close();
}
