import { startHostInstance } from "@pe/host/scripts/host-instance.ts";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { checkout } from "../src/prepare.ts";

const examples = join(checkout, "examples", "pods");
const authored = (pod: string) =>
  execFileSync("git", ["ls-files", "-z"], { cwd: join(examples, pod), encoding: "utf8" })
    .split("\0")
    .filter(Boolean)
    .sort();
const installed = (folder: string) =>
  readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => statSync(join(folder, name)).isFile())
    .map((name) => name.replaceAll("\\", "/"))
    .sort();

test("a proof's Host installs the example Pods in its own home, as authored and without build output", async () => {
  const host = await startHostInstance({ web: false });
  onTestFinished(host.stop);
  const roster = async () => {
    const answer = await host.fetch("/pe/reads/value", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ read: "pods.roster", args: {} }),
    });
    const { value } = (await answer.json()) as {
      value: { pods: { id: string; home: { path: string } }[] };
    };
    return new Map(value.pods.map(({ id, home }) => [id, home.path]));
  };
  for (const pod of ["document-profiler", "snowdon-circuits", "snowdon-ducts"]) {
    await expect.poll(async () => (await roster()).get(pod)).toBe(host.paths.home);
    expect(installed(join(host.paths.home, "Pods", pod))).toEqual(authored(pod));
  }
});
