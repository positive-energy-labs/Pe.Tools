import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** LiteParse resolves the binding relative to its bundled module, and the binding loads pdfium. */
export const liteParseNativeFiles = ["liteparse.win32-x64-msvc.node", "pdfium.dll"] as const;

export function liteParseNativePlugin(directory: string) {
  return {
    name: "stage-liteparse-native",
    async closeBundle() {
      const fromLiteParse = createRequire(
        createRequire(import.meta.url).resolve("@llamaindex/liteparse"),
      );
      const source = dirname(
        fromLiteParse.resolve("@llamaindex/liteparse-win32-x64-msvc/package.json"),
      );
      await mkdir(directory, { recursive: true });
      for (const file of liteParseNativeFiles)
        await copyFile(join(source, file), join(directory, file));
    },
  };
}
