import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";
import { parseDocument } from "yaml";
import manifest from "../../../../product.payloads.json" with { type: "json" };
import host from "../../../apps/host/package.json" with { type: "json" };

const dependency = host.dependencies["@t3tools/contracts"];
const archive = fileURLToPath(
  new URL(`../../../apps/host/${dependency.replace(/^file:/, "")}`, import.meta.url),
);
const contracts: unknown = JSON.parse(
  execFileSync("tar", ["-xOf", archive, "package/package.json"], { encoding: "utf8" }),
);

test("Host's T3 contracts and staged payload use the same version", () => {
  const payload = manifest.payloads.find(({ name }) => name === "t3");
  expect(payload?.source, "t3 payload source in product.payloads.json").toBeDefined();
  const version = basename(payload?.source ?? "");
  expect(dependency, "Host dependency").toBe(`file:t3/t3tools-contracts-${version}.tgz`);
  expect(contracts, "packed contracts metadata").toMatchObject({ version });
});

test("T3 contracts and the workspace use the same exact Effect version", () => {
  const workspace = parseDocument(
    readFileSync(new URL("../../../pnpm-workspace.yaml", import.meta.url), "utf8"),
  );
  const effect = workspace.getIn(["catalog", "effect"]);
  expect(effect, "workspace Effect catalog pin").toEqual(expect.any(String));
  expect(contracts, "T3 contracts Effect peer").toMatchObject({ peerDependencies: { effect } });
});
