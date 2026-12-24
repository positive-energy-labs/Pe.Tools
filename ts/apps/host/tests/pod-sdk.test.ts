import { podNodeArgs } from "@pe/host-contracts/node/service-identity";
import { execHostFileSync } from "@pe/host-internal/host-child";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { listPackages } from "../src/pod-index.ts";
import { runPodScript } from "../src/pod-jobs.ts";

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

test("a TypeScript entrypoint is a script Pea can find, and may ask to run on an interval", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-pod-ts-"));
  const pod = (id: string, entrypoints: unknown) => {
    mkdirSync(join(root, id, "jobs"), { recursive: true });
    writeFileSync(join(root, id, "jobs/typed.ts"), typed);
    writeFileSync(join(root, id, "jobs/Old.cs"), "");
    writeFileSync(
      join(root, id, "pod.json"),
      JSON.stringify({ schemaVersion: 2, id, name: id, version: "1", entrypoints }),
    );
  };
  pod("good", [{ sourcePath: "jobs/typed.ts", name: "Typed", everyMinutes: 5 }]);
  pod("bad", [{ sourcePath: "jobs/Old.cs", everyMinutes: 5 }]);
  const { packages } = await listPackages({ podsRoots: root });
  const byId = Object.fromEntries(packages.map((each) => [each.id, each]));
  expect(byId.good?.entrypoints).toEqual([
    { sourcePath: "jobs/typed.ts", name: "Typed", description: null, everyMinutes: 5 },
  ]);
  expect(byId.good?.contributions.map(({ kind, key }) => [kind, key])).toEqual([
    ["script", "script:@good/jobs/typed.ts"],
  ]);
  expect(byId.good?.diagnostics).toEqual([]);
  expect(byId.bad?.diagnostics.map((each) => each.code)).toEqual(["InvalidEntrypoint"]);
});

test("a TypeScript script takes JSON in and gives JSON out, and is stopped when it overruns", async () => {
  const pod = mkdtempSync(join(tmpdir(), "pe-pod-run-"));
  writeFileSync(
    join(pod, "echo.ts"),
    'const input: { wait?: number } = JSON.parse(process.argv[2] ?? "{}");\nawait new Promise((done) => setTimeout(done, input.wait ?? 0));\nconsole.log(JSON.stringify({ got: input, context: process.env.PE_CONTEXT }));\n',
  );
  expect(await runPodScript(join(pod, "echo.ts"), { context: "c", input: { a: 1 } })).toEqual({
    exitCode: 0,
    output: { got: { a: 1 }, context: "c" },
    problems: "",
  });
  const late = await runPodScript(join(pod, "echo.ts"), {
    context: "c",
    input: { wait: 20_000 },
    timeoutSeconds: 1,
  });
  expect(late).toMatchObject({ exitCode: null, problems: "stopped after 1 s" });
});
