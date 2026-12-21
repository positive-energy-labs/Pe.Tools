import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function buildUi() {
  execSync("pnpm --filter @pe/ui build", {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const bundle = new URL("../../../packages/ui/dist/pe-ui.js", import.meta.url);
  if (readFileSync(bundle, "utf8").includes("jsxDEV"))
    throw Error("@pe/ui built a development bundle (jsxDEV); host tests need the production one");
}
