import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { listModels, savedYear, sourceModel } from "../src/models.ts";
import { planFor } from "../src/prepare.ts";

const words = (command: string) => planFor(command.split(" "));

test("prepare knows the commands it has to build for", () => {
  expect(words("pnpm --dir ts/tests/proofs exec vp test run rooms -t flags")).toEqual({
    kind: "proofs",
    words: ["rooms", "-t", "flags"],
  });
  const project = "dotnet/Pe.App/Pe.App.csproj";
  expect(words(`dotnet tool run pe-revit -- test --project ${project} --year 2026`)).toEqual({
    kind: "project",
    project,
    configuration: "Debug.R26",
  });
  expect(words(`pe-revit session match --project=${project} --configuration Release.R25`)).toEqual({
    kind: "project",
    project,
    configuration: "Release.R25",
  });
  expect(words(`mise run test-revit --project ${project}`)).toEqual({ kind: "project", project });
  expect(words("pnpm --dir ts/apps/host exec vp test run tests/a.test.ts").kind).toBe("nothing");
  expect(words(`other --project ${project}`).kind).toBe("nothing");
});

function catalogue() {
  const root = mkdtempSync(join(tmpdir(), "pe-models-"));
  const model = join(root, "a.rvt");
  const file = join(root, "models", "catalog.json");
  const header = Buffer.from("Worksharing: Not enabled\r\nFormat: 2026\r\n", "utf16le");
  writeFileSync(model, Buffer.concat([Buffer.alloc((1 << 20) - 31), header, Buffer.alloc(64)]));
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
  expect(await savedYear(model)).toBe(2026);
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
