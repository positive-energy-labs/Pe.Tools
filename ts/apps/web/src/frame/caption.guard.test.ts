import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";

// PURGE-20: the frame owns the caption. Outside src/frame, no code reads the Window Controls
// Overlay or titlebar-area geometry, and no code that handles the caption area measures layout.
// surface-host.tsx carries the adapter's area to the frame and the bar; it measures nothing.
const src = join(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : /\.(tsx?|css)$/.test(entry.name) && !/\.test\./.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );

test("caption geometry is read only in src/frame", () => {
  const outside = files(src).filter((file) => !relative(src, file).startsWith("frame"));
  const reads = outside.flatMap((file) => {
    const text = readFileSync(file, "utf8");
    const raw = /titlebar-area|windowControlsOverlay|getTitlebarAreaRect/.test(text);
    const measured =
      /titlebarArea/.test(text) && /getBoundingClientRect|ResizeObserver/.test(text);
    return raw || measured ? [relative(src, file).replaceAll("\\", "/")] : [];
  });
  expect(reads).toEqual([]);
});
