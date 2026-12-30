import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const json = (rel: string): unknown =>
  JSON.parse(readFileSync(resolve(REPO, rel), "utf8").replace(/^﻿/, ""));

const sdkPin = (json("global.json") as { "msbuild-sdks": { "Pe.Revit.Sdk": string } })[
  "msbuild-sdks"
]["Pe.Revit.Sdk"];
const cliPin = (
  json(".config/dotnet-tools.json") as { tools: { "pe.revit.cli": { version: string } } }
).tools["pe.revit.cli"].version;

it("pins Pe.Revit.Sdk and pe.revit.cli in lockstep", () => {
  expect(cliPin).toBe(sdkPin);
});

it("does not hardcode sdkVersion in Pe.Revit.LoopbackHost", () => {
  const source = readFileSync(resolve(REPO, "dotnet/Pe.Revit.LoopbackHost/Program.cs"), "utf8");
  expect(source).not.toMatch(/sdkVersion:\s*"2\./);
});

it("pins installed @positive-energy/revit-client to the same version as Pe.Revit.Sdk", () => {
  const pkgPath = resolve(
    REPO,
    "ts/apps/host/node_modules/@positive-energy/revit-client/package.json",
  );
  if (!existsSync(pkgPath)) return;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { readonly version: string };
  expect(pkg.version).toBe(sdkPin);
});
