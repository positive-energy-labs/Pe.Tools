import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, test } from "vite-plus/test";

const src = join(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });

test.each(["frame", "line", "look"])("the shell has no %s URL selector", (key) => {
  const selector = new RegExp(
    `(?:\\?${key}=|\\.get\\(\\s*["']${key}["']|search\\.${key}\\b|search\\[["']${key}["']\\])`,
  );
  expect(
    files(src)
      .filter((file) => selector.test(readFileSync(file, "utf8")))
      .map((file) => relative(src, file)),
  ).toEqual([]);
});

test("the document word belongs to the sentence alone", () => {
  const legacy = /\b(?:FrameDocument|DocumentPicker|ChosenFrame|AppBar)\b/;
  expect(
    files(src)
      .filter((file) => legacy.test(readFileSync(file, "utf8")))
      .map((file) => relative(src, file)),
  ).toEqual([]);
});

test.each([
  { file: "navigation/directory.tsx", old: /from ["'][^"']*\/directory["']/ },
  { file: "navigation/global-search.tsx", old: /\b(?:GlobalSearch|globalItems)\b/ },
  { file: "navigation/ledger.tsx", old: /\b(?:useLedgerList|LEDGER_PRESENTATIONS)\b/ },
  { file: "navigation/situation-drawer.tsx", old: /\b(?:SituationDrawer|useSituationDock)\b/ },
  {
    file: "route/situation-marks.tsx",
    old: /\b(?:PagePaletteButton|usePublishPagePalette|searchSerial|usePalette)\b/,
  },
])("$file has no retired shell search behavior", ({ file, old }) => {
  if (file !== "route/situation-marks.tsx") expect(existsSync(join(src, file))).toBe(false);
  expect(
    files(src)
      .filter((path) => old.test(readFileSync(path, "utf8")))
      .map((path) => relative(src, path)),
  ).toEqual([]);
});
