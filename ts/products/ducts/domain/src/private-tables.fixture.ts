import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "vite-plus/test";
import { toGrids } from "./loss-grid.ts";

const mainCheckout = () =>
  dirname(
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    }).trim(),
  );
const root = process.env.PE_PRIVATE_FIXTURES ?? join(mainCheckout(), ".private/fixtures");
const file = join(root, "ashrae/fitting-tables.json");
const present = existsSync(file);

export const privateGrids = toGrids({
  tables: present ? JSON.parse(readFileSync(file, "utf8")) : {},
});
export const itWithPrivateTables: ReturnType<typeof it.skipIf> = it.skipIf(!present);
