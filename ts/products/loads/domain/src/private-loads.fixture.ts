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
  "loads",
);

export const privatePath = (file: string) => join(root, file);
export const readPrivate = (file: string): unknown =>
  JSON.parse(readFileSync(privatePath(file), "utf8"));
export const itWithManualJ: ReturnType<typeof it.skipIf> = it.skipIf(
  !existsSync(join(root, "tables.json")) || !existsSync(join(root, "printed")),
);
