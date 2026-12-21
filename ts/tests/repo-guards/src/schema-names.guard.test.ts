import {
  settingsSchemaPath,
  settingsSchemaPathPattern,
} from "../../../apps/host/src/settings-schema.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const storedSchemaPath = new RegExp(`^${settingsSchemaPathPattern.source}$`);
const isStored = (value: string) => storedSchemaPath.test(value);
const isLibrary = (value: string) => settingsSchemaPath(value.replace(/\\+/g, "/")) !== null;

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const schemaValue = /\\?"\$schema\\?"\s*:\s*\\?"((?:[^"\\]|\\[^"])*)/g;
test("every checked-in JSON file stores a library $schema as its path", () => {
  const census = execFileSync("git", ["ls-files", "--cached", "*.json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .trim()
    .split(/\r?\n/)
    .filter((file) => existsSync(resolve(root, file)))
    .flatMap((file) =>
      [...readFileSync(resolve(root, file), "utf8").matchAll(schemaValue)]
        .map((match) => match[1]!)
        .filter((value) => isLibrary(value))
        .map((value) => ({ file, value })),
    );
  expect(census.filter(({ value }) => !isStored(value))).toEqual([]);
  expect(census.map(({ file }) => file)).toContain(
    "dotnet/Pe.Revit.Tests/Fixtures/FamilyModel/a-box.json",
  );
});

test.each(["/Schemas/Settings/a/B.JSON", String.raw`C:\\x\\schemas\\settings\\a\\b.json`])(
  "rejects a noncanonical stored library schema: %s",
  (value) => {
    expect(isLibrary(value)).toBe(true);
    expect(isStored(value)).toBe(false);
  },
);
