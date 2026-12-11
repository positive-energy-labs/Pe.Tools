// The host serves `ui/pe-ui.js` and `ui/pe-ui.css` from `@pe/ui`'s Pages bundle on the dev lane
// (`PAGE_LIBRARY_SOURCES`), and that output is never committed. Every host test run builds it here,
// so a run of one file reads the same bytes the whole suite does.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export default function buildUi() {
  execSync("pnpm --filter @pe/ui build", {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    // Vitest runs this under NODE_ENV=test, and a build there compiles JSX to `jsxDEV` against
    // production React: every control then throws "jsxDEV is not a function" in a Page.
    env: { ...process.env, NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  // The built bytes are the proof, not the flag: a development bundle fails every host test here.
  const bundle = new URL("../../../packages/ui/dist/pe-ui.js", import.meta.url);
  if (readFileSync(bundle, "utf8").includes("jsxDEV"))
    throw Error("@pe/ui built a development bundle (jsxDEV); host tests need the production one");
}
