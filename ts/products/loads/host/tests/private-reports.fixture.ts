import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "vite-plus/test";

const mainCheckout = () =>
  dirname(
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    }).trim(),
  );
const root = join(
  process.env.PE_PRIVATE_FIXTURES ?? join(mainCheckout(), ".private/fixtures"),
  "loads-revisions",
);

export const inspectedReport = (file: string): unknown =>
  JSON.parse(readFileSync(join(root, `${file}.json`), "utf8").replace(/^\uFEFF/, ""));
export const itWithReports: ReturnType<typeof it.skipIf> = it.skipIf(!existsSync(root));
