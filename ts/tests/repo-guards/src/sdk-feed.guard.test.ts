import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
import { parse } from "yaml";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const json = (rel: string): unknown =>
  JSON.parse(readFileSync(resolve(REPO, rel), "utf8").replace(/^﻿/, ""));

const sdkPin = (json("global.json") as { "msbuild-sdks": { "Pe.Revit.Sdk": string } })[
  "msbuild-sdks"
]["Pe.Revit.Sdk"];
const cliPin = (
  json(".config/dotnet-tools.json") as { tools: { "pe.revit.cli": { version: string } } }
).tools["pe.revit.cli"].version;
const workspace = parse(readFileSync(resolve(REPO, "ts/pnpm-workspace.yaml"), "utf8")) as {
  catalog: Record<string, string>;
};

it("pins Pe.Revit.Sdk, pe.revit.cli, and @positive-energy/revit-client in lockstep", () => {
  expect(cliPin).toBe(sdkPin);
  expect(workspace.catalog["@positive-energy/revit-client"]).toBe(sdkPin);
});

it("configures nuget.config with nuget.org only", () => {
  const xml = readFileSync(resolve(REPO, "nuget.config"), "utf8");
  const sources = [...xml.matchAll(/<add\s+key="([^"]+)"\s+value="([^"]+)"\s*\/>/g)].map(
    ([, key, value]) => ({ key, value }),
  );
  expect(sources).toEqual([{ key: "nuget.org", value: "https://api.nuget.org/v3/index.json" }]);
});

it("does not hardcode sdkVersion in Pe.Revit.LoopbackHost", () => {
  const source = readFileSync(resolve(REPO, "dotnet/Pe.Revit.LoopbackHost/Program.cs"), "utf8");
  expect(source).not.toMatch(/sdkVersion:\s*"2\./);
});
