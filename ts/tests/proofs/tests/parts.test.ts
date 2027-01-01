import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { listModels, sourceModel } from "../src/models.ts";
import {
  checkClient,
  planFor,
  preparedFor,
  readPrepareTiming,
  recordPrepareTiming,
  selectProofs,
} from "../src/prepare.ts";
import { revitMatchOf } from "../src/with-revit.ts";

const words = (command: string) => planFor(command.split(" "));

test("prepare knows the commands it has to build for", () => {
  expect(words("pnpm --dir ts/tests/proofs exec vp test run rooms -t flags")).toEqual({
    kind: "proofs",
    words: ["rooms", "-t", "flags"],
  });
  const project = "dotnet/Pe.App/Pe.App.csproj";
  expect(words(`dotnet tool run pe-sdk -- test --project ${project} --year 2026`)).toEqual({
    kind: "project",
    project,
    configuration: "Debug.R26",
  });
  expect(words(`pe-sdk session match --project=${project} --configuration Release.R25`)).toEqual({
    kind: "project",
    project,
    configuration: "Release.R25",
  });
  expect(words(`mise run test-revit --project ${project}`)).toEqual({ kind: "project", project });
  expect(words("pnpm --dir ts/apps/host exec vp test run tests/a.test.ts").kind).toBe("nothing");
  expect(words(`other --project ${project}`).kind).toBe("nothing");
});

test("only the exact proof selection prepared in this checkout can skip setup", () => {
  const command = "pnpm --dir ts/tests/proofs exec vp test run".split(" ");
  const args = ["pe-run", "-t", String.raw`Revit\s+2024`];
  const prepared = JSON.stringify([...command, ...args]);
  expect(preparedFor(args, prepared)).toBe(true);
  expect(preparedFor(["pe-run", "-t", "Revit 2026"], prepared)).toBe(false);
  expect(preparedFor(args)).toBe(false);
  expect(preparedFor(args, "invalid")).toBe(false);
  expect(preparedFor(args, JSON.stringify(["wrapper", ...command, ...args]))).toBe(false);
  for (const other of [["--mode", "self"], ["--config=tests/sample/vite.config.ts"]])
    expect(preparedFor(other, JSON.stringify([...command, ...other]))).toBe(false);
});

test("Vitest selects each required year once before taking a seat", () => {
  expect(selectProofs(["pe-run", "-t", String.raw`Revit\s+2024`])).toEqual({
    years: [2024],
    screen: false,
  });
  const mixed = selectProofs(["pe-run", "screen.proof.ts"]);
  expect(mixed.years.sort((a, b) => a - b)).toEqual([2024, 2026]);
  expect(mixed.screen).toBe(true);
});

test("missing and mismatched SDK clients explain how to restore the pin before building", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-client-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const client = join(root, "ts/tests/proofs/node_modules/@positive-energy/sdk-client");
  const pin = { "msbuild-sdks": { PeSdk: "2.0.0" } };
  writeFileSync(join(root, "global.json"), JSON.stringify(pin));
  expect(() => checkClient(root)).toThrow(
    "The SDK client @positive-energy/sdk-client is missing. Run `mise run setup`.",
  );
  mkdirSync(client, { recursive: true });
  const install = (version: string) =>
    writeFileSync(join(client, "package.json"), JSON.stringify({ version }));
  install("2.0.0-beta.3");
  expect(() => checkClient(root)).toThrow(
    "The installed SDK client is 2.0.0-beta.3, but this repo pins 2.0.0. Run `mise run setup`.",
  );
  install("2.0.0");
  checkClient(root);
  checkClient();
});

function catalogue() {
  const root = mkdtempSync(join(tmpdir(), "pe-models-"));
  const model = join(root, "a.rvt");
  const file = join(root, "models", "catalog.json");
  writeFileSync(model, "model");
  mkdirSync(join(root, "models"));
  const row = (key: string, path: string | null, median?: number) => ({
    key,
    path: { value: path },
    revitYear: { value: 2026 },
    openSeconds: { value: median ? { median } : null },
  });
  const models = [row("project-a", model, 28), row("project-b", model), row("elsewhere", null)];
  writeFileSync(file, JSON.stringify({ defaults: {}, models }));
  const cleanups: (() => unknown)[] = [];
  const scope = { cleanup: (_: string, run: () => unknown) => void cleanups.push(run) };
  return { model, file, cleanups, scope };
}

test("a model is found by alias, and a wrong one says what there is", async () => {
  const { model, file, scope } = catalogue();
  expect(listModels(file).map(({ alias, opens }) => [alias, opens])).toEqual([
    ["project-a", "28 s"],
    ["project-b", "unknown"],
  ]);
  expect((await sourceModel({ model: "project-a", year: 2026 }, scope, file)).path).toBe(model);
  expect((await sourceModel({ model, year: 2026 }, scope, file)).path).toBe(model);
  await expect(sourceModel({ model: "nosuch", year: 2026 }, scope, file)).rejects.toMatchObject({
    outcome: "infrastructure-error",
    message: expect.stringContaining("project-a  Revit 2026  opens in 28 s"),
  });
  await expect(sourceModel({ model: "project-a", year: 2025 }, scope, file)).rejects.toThrow(
    "was saved in Revit 2026; this proof asks for Revit 2025",
  );
});

test("a source model that changed or vanished fails the cleanup", async () => {
  const { model, file, scope, cleanups } = catalogue();
  await sourceModel({ model: "project-a", year: 2026 }, scope, file);
  await cleanups[0]!();
  writeFileSync(model, "other");
  await expect(cleanups[0]!()).rejects.toThrow("its bytes changed");
  rmSync(model);
  await expect(cleanups[0]!()).rejects.toThrow("it is gone");
});

test("revitMatchOf maps every session match action to reused, reloaded, or started-fresh", () => {
  expect(revitMatchOf("reuse")).toBe("reused");
  expect(revitMatchOf("reload")).toBe("reloaded");
  expect(revitMatchOf("restart")).toBe("started-fresh");
  expect(revitMatchOf("start")).toBe("started-fresh");
});

test("prepare timing is keyed to the prepared proof selection", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-prepare-timing-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  recordPrepareTiming(["fixture.proof.ts"], 14.25, root);
  expect(readPrepareTiming(["fixture.proof.ts"], root)).toBe(14.25);
  expect(readPrepareTiming(["rooms.proof.ts"], root)).toBeUndefined();
});
