// SDK state ratchet (crusade sdk-unwind-20261202, contracts K6 and K7).
// K6: a consumer never reads an SDK state file; the SDK owes a verb for every fact.
// K7: no hand-copied SDK file survives the run.
// This census counts the known bypass shapes in every tracked or new file of the repo, and the
// hand-copied SDK files under vendor/ folders. Every count only falls.
//
// Counting rule (the denominator, stated once):
// - Files: `git ls-files --cached --others --exclude-standard`, minus *.md, *.json and this guard's
//   own three files. Test code counts; fixture data and docs do not.
// - vendor/ and Vendor/ files count only in the vendor inventory (lines per file), never as sites.
// - A site is one line matching at least one category below. Patterns name the private layouts
//   themselves (service dir, update sidecars, session descriptor, receipt roots), not generic
//   words like "receipt". It is an upper bound: imports, writes and comments that name a layout
//   count too. The 2026-12-02 independent census found 155 substantive reads where this counts 189.
// ponytail: line regexes, not a syntax tree; a second read on an already-counted line is not seen.
//
// `node src/sdk-state-census.ts` prints the census; `--tighten` lowers the baseline and refuses a
// rise. A new bypass shape needs a new pattern here; re-record by deleting the baseline and
// running `--tighten`, so the widening shows in the baseline diff. Wave 3's end state is zero.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Count = Record<string, number>;
type SdkState = { sites: Count; categories: Count; vendor: Count };

export const CATEGORIES = {
  // state/service dir reads, host-source-* globs, the .context credential path helper, pair-file
  // service reads, the tray's direct parse, and callers of acceptance.py's `service()` reader (each
  // caller is a read the replacement verb must absorb). The lookahead after `service` keeps dict keys
  // like state["serviceBefore"] out.
  "service-files":
    /host-source-|state.{0,14}?service(?=[/\\'",\])\s]|$)|hostContextTokenPath|pair\.serviceFile|ReadAllText\(ServiceFile\)|\baccept(?:ance)?\.service\(/i,
  // update receipt tree and its sidecars (legs, timings, msi log), the SDK installer receipt, and
  // update-timing witness markers beside the service file. `\\?` because PowerShell regexes
  // write timings\.json escaped.
  "update-receipts":
    /receipts[/\\]_update|timings\\?\.json|legs\\?\.jsonl|started\\?\.json|msi\\?\.log|\.installer\.json|\.(unpack|renderer|revit)\.json/i,
  // session descriptor and private session-registry roots
  "session-descriptor":
    /PE_REVIT_SESSION_DESCRIPTOR|BridgeSessionDescriptor|PE_SESSION_FILES_ROOT|PE_SESSION_REGISTRY_ROOT/,
  // SDK receipt and session roots on disk (receipts, update plans, services)
  "receipt-roots":
    /Pe\.Revit\.Sdk[/\\]sessions|sessions[/\\](receipts|updates|services)|ReceiptDirectories\(\)/,
  // reads through the remaining hand-copied vendored C# client (TS service client calls moved to
  // packaged @pe/revit-client in Wave 0 w0-b2; C# PeServiceDiscovery.TryDiscover retires in w1-3a)
  "vendored-client-calls": /TryDiscover\(/,
} as const;

const ANY = new RegExp(
  Object.values(CATEGORIES)
    .map((pattern) => pattern.source)
    .join("|"),
  "im",
);
const VENDOR = /(^|\/)[Vv]endor\//;
/** Retired vendored SDK client files that may not be reintroduced anywhere in the repo. */
export const RETIRED_VENDOR_FILES = new Set(["pe-service.ts", "pe-service-host.ts"]);
const SELF = new Set([
  "ts/tests/repo-guards/src/sdk-state-census.ts",
  "ts/tests/repo-guards/src/sdk-state.guard.test.ts",
  "ts/tests/repo-guards/src/sdk-state.baseline.json",
]);
const repoRoot = resolve(import.meta.dirname, "../../../..");

/** The categories one line hits. */
export const hits = (line: string) =>
  Object.entries(CATEGORIES)
    .filter(([, pattern]) => pattern.test(line))
    .map(([name]) => name);

/** The census of one set of files, keyed by repo-relative path with forward slashes. */
export const censusOf = (files: Record<string, string>): SdkState => {
  const state: SdkState = { sites: {}, categories: {}, vendor: {} };
  for (const [file, text] of Object.entries(files)) {
    if (SELF.has(file) || /\.(md|json)$/i.test(file)) continue;
    if (VENDOR.test(file)) {
      state.vendor[file] = text.split("\n").length;
      continue;
    }
    // One case-insensitive pass over the whole file first: most files hold no SDK state shape.
    if (!ANY.test(text)) continue;
    let count = 0;
    for (const line of text.split(/\r\n|\r|\n/)) {
      const names = hits(line);
      if (names.length === 0) continue;
      count++;
      for (const name of names) state.categories[name] = (state.categories[name] ?? 0) + 1;
    }
    if (count) state.sites[file] = count;
  }
  return state;
};

const listFiles = () =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file && existsSync(join(repoRoot, file)));

/** The repo's census plus every file name, for the escaped-copy check. */
export const census = () => {
  const files = listFiles();
  return {
    files,
    state: censusOf(
      Object.fromEntries(files.map((file) => [file, readFileSync(join(repoRoot, file), "utf8")])),
    ),
  };
};

export const total = (count: Count) => Object.values(count).reduce((sum, n) => sum + n, 0);

const rises = (what: string, actual: Count, baseline: Count) =>
  Object.entries(actual)
    .filter(([key, n]) => n > (baseline[key] ?? 0))
    .map(([key, n]) => `${what} ${key}: ${baseline[key] ?? 0} -> ${n}`);

/**
 * Every way the census may not move: a file or category rising (a new file starts at 0), the
 * total rising, a vendor file appearing or growing, or a file outside vendor/ named like a
 * baseline vendor file (a copy moved out of the inventory instead of deleted).
 */
export const violations = (actual: SdkState, baseline: SdkState, files: string[]): string[] => {
  const vendored = new Set([
    ...Object.keys(baseline.vendor).map((file) => basename(file)),
    ...RETIRED_VENDOR_FILES,
  ]);
  return [
    ...rises("sites in", actual.sites, baseline.sites),
    ...rises("category", actual.categories, baseline.categories),
    ...(total(actual.sites) > total(baseline.sites)
      ? [`total sites: ${total(baseline.sites)} -> ${total(actual.sites)}`]
      : []),
    // Vendor lines rise only with an SDK pin bump; K7 packaged-client cutover (W2-packages/W3-pt-adopt) takes them to zero.
    ...rises("vendor lines in", actual.vendor, baseline.vendor),
    ...files
      .filter((file) => !VENDOR.test(file) && vendored.has(basename(file)))
      .map((file) => `vendored SDK file outside vendor/: ${file}`),
  ];
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = join(import.meta.dirname, "sdk-state.baseline.json");
  const { files, state: actual } = census();
  if (process.argv.includes("--tighten")) {
    if (existsSync(path)) {
      const bad = violations(actual, JSON.parse(readFileSync(path, "utf8")) as SdkState, files);
      if (bad.length) throw new Error(`sdk-state: a ratchet only tightens.\n${bad.join("\n")}`);
    }
    writeFileSync(path, `${JSON.stringify(actual, null, 2)}\n`);
  }
  console.log(
    `sdk-state: ${total(actual.sites)} sites in ${Object.keys(actual.sites).length} files ${JSON.stringify(actual.categories)}; ` +
      `vendor ${Object.keys(actual.vendor).length} files, ${total(actual.vendor)} lines`,
  );
}
