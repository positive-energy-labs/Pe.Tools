import { podNodeArgs } from "@pe/host-contracts/node/service-identity";
import { execHostFileSync } from "@pe/host-internal/host-child";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { listPackages } from "../src/pod-index.ts";

const host = resolve(import.meta.dirname, "..");
const typed =
  'import { connectBrowser, listBrowsers } from "@pe/browser";\nimport { toCapture } from "@pe/ducts-domain";\nimport { hostClient } from "@pe/mcps/host-client";\n\nconst shape: { kind: string } = { kind: [typeof listBrowsers, typeof toCapture].join() };\nconsole.log(JSON.stringify(shape));\n\nexport async function never() {\n  const session = await connectBrowser("x");\n  const page = await session.page({ targetId: "t" });\n  // @ts-expect-error\n  await page.send("Page.navigate", { url: 42 });\n  const host = await hostClient();\n  // @ts-expect-error\n  await host.call("activity.observe", { body: { rows: [] } });\n  // @ts-expect-error\n  await host.call("activity.nope", {});\n  // @ts-expect-error\n  toCapture.nope();\n}\n';
const run = (...args: string[]) =>
  execHostFileSync(process.execPath, args, { encoding: "utf8", windowsHide: true });

test("a Pod TypeScript file outside the checkout runs and type-checks against the shipped packages", () => {
  run(join(host, "scripts/build-sdk-types.ts"));
  const pod = mkdtempSync(join(tmpdir(), "pe-pod-sdk-"));
  writeFileSync(join(pod, "typed.ts"), typed);
  cpSync(resolve(host, "../../../examples/pods/activity/jobs"), join(pod, "jobs"), {
    recursive: true,
  });
  writeFileSync(
    join(pod, "tsconfig.json"),
    JSON.stringify({ extends: join(host, "dist/sdk/tsconfig.json"), include: ["**/*.ts"] }),
  );
  expect(JSON.parse(run(...podNodeArgs(join(pod, "typed.ts"))))).toEqual({
    kind: "function,function",
  });
  let problems = "";
  try {
    run(resolve(host, "../../node_modules/tsrs/bin/tsrs"), "-p", join(pod, "tsconfig.json"));
  } catch (error) {
    problems = String((error as { stdout?: string }).stdout ?? error);
  }
  expect(problems).toBe("");
}, 120_000);

test("pod.json jobs name TypeScript files and how often to run them", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-pod-jobs-"));
  const pod = (id: string, jobs: unknown) => {
    mkdirSync(join(root, id, "jobs"), { recursive: true });
    writeFileSync(join(root, id, "jobs/typed.ts"), typed);
    writeFileSync(
      join(root, id, "pod.json"),
      JSON.stringify({ schemaVersion: 2, id, name: id, version: "1", jobs }),
    );
  };
  pod("good", [{ sourcePath: "jobs/typed.ts", everyMinutes: 5 }]);
  pod("bad", [{ sourcePath: "jobs/missing.js", everyMinutes: 0 }]);
  const { packages } = await listPackages({ podsRoots: root });
  const byId = Object.fromEntries(packages.map((each) => [each.id, each]));
  expect(byId.good?.jobs).toEqual([{ sourcePath: "jobs/typed.ts", everyMinutes: 5 }]);
  expect(byId.good?.diagnostics).toEqual([]);
  expect(byId.bad?.jobs).toEqual([]);
  expect(byId.bad?.diagnostics.map((each) => each.code)).toEqual(["InvalidJob"]);
});
