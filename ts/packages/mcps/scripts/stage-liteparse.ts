import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** Both apps import the same ESM entry. LiteParse probes beside that module for its binding. */
export const liteParseNativeFiles = ["liteparse.win32-x64-msvc.node", "pdfium.dll"] as const;

export function liteParseNativePlugin(directory: string) {
  return {
    name: "stage-liteparse-native",
    async closeBundle() {
      const entry = new URL(import.meta.resolve("@llamaindex/liteparse"));
      const fromLiteParse = createRequire(entry);
      const source = dirname(
        fromLiteParse.resolve("@llamaindex/liteparse-win32-x64-msvc/package.json"),
      );
      await mkdir(directory, { recursive: true });
      await copyFile(entry, join(directory, "liteparse.mjs"));
      for (const file of liteParseNativeFiles)
        await copyFile(join(source, file), join(directory, file));
    },
  };
}
