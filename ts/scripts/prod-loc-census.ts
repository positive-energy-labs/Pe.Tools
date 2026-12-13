/**
 * Production LOC census (ADR 0072, docs/features/host/LEDGER.md): non-test `.ts`/`.tsx` lines per
 * package at two commits. On demand only; the gate never runs it.
 *   node scripts/prod-loc-census.ts [base=fc18defb3] [head=HEAD]
 * A line is a newline (`wc -l`); a test file is `*.test.*` or `*.spec.*`, which reproduces MAP's
 * baseline for every row but `apps/web/src`, whose MAP figure also counted `.js` and `.css`.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const checkout = resolve(import.meta.dirname, "../..");
const [base = "fc18defb3", head = "HEAD"] = process.argv.slice(2);
const SCOPES = [
  "apps/host/src",
  "packages/host-core/src",
  "packages/host-internal/src",
  "packages/mcps/src",
  "packages/runtime/src",
  "packages/host-contracts/src",
  "packages/product-catalog/src",
  "packages/ui/src",
  "apps/web/src",
  "packages/browser/src",
  "products",
];

function git(args: string[], input?: string): Buffer {
  const out = spawnSync("git", ["-C", checkout, ...args], { input, maxBuffer: 1 << 30 });
  if (out.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr.toString()}`);
  return out.stdout;
}

/** Lines per scope at `ref`, read in one `git cat-file --batch` pass. */
function census(ref: string): Map<string, number> {
  const paths = SCOPES.flatMap((scope) =>
    git(["ls-tree", "-r", "-z", "--name-only", ref, "--", `ts/${scope}`])
      .toString()
      .split("\0")
      .filter((path) => /\.tsx?$/.test(path) && !/\.(?:test|spec)\.tsx?$/.test(path)),
  );
  const totals = new Map(SCOPES.map((scope) => [scope, 0]));
  if (!paths.length) return totals;
  const batch = git(["cat-file", "--batch"], paths.map((path) => `${ref}:${path}\n`).join(""));
  let offset = 0;
  for (const path of paths) {
    const headerEnd = batch.indexOf(0x0a, offset);
    const size = Number(batch.subarray(offset, headerEnd).toString().split(" ")[2]);
    const body = batch.subarray(headerEnd + 1, headerEnd + 1 + size);
    offset = headerEnd + 1 + size + 1;
    let lines = 0;
    for (const byte of body) if (byte === 0x0a) lines++;
    const scope = SCOPES.find((name) => path.startsWith(`ts/${name}/`));
    if (scope) totals.set(scope, (totals.get(scope) ?? 0) + lines);
  }
  return totals;
}

const before = census(base);
const after = census(head);
const fmt = (n: number) => n.toLocaleString("en-US");
const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(-n)}` : "0");
const rows = SCOPES.map((scope) => {
  const a = before.get(scope) ?? 0;
  const b = after.get(scope) ?? 0;
  return [scope, fmt(a), fmt(b), signed(b - a)];
});
const sum = (m: Map<string, number>) => [...m.values()].reduce((x, y) => x + y, 0);
rows.push(["total", fmt(sum(before)), fmt(sum(after)), signed(sum(after) - sum(before))]);
const header = ["package", base, head, "delta"];
const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
const line = (cells: string[]) =>
  cells.map((cell, i) => (i ? cell.padStart(widths[i]!) : cell.padEnd(widths[i]!))).join("  ");
console.log(line(header));
for (const row of rows) console.log(line(row));
