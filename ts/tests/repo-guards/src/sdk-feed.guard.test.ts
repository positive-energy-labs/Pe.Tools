import { readFileSync } from "node:fs";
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
