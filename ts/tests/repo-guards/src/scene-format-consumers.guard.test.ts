import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

// C# owns the PSC1 scene format. Hand-written consumers outside the generated contracts restate
// its format string and vocabulary, so they must change in the same commit as the writer.
const root = resolve(import.meta.dirname, "../../../..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");
const one = (text: string, pattern: RegExp, file: string) => {
  const found = [...text.matchAll(pattern)].map((m) => m[1]);
  expect(found, `${file} ${pattern}`).toHaveLength(1);
  return found[0];
};
const enumValues = (contracts: string, name: string) =>
  [
    ...one(contracts, new RegExp(`public enum ${name} \\{([^}]*)\\}`, "g"), name)!.matchAll(
      /Value = "([^"]+)"/g,
    ),
  ].map((m) => m[1]);
const pyTuple = (text: string, name: string) =>
  [...one(text, new RegExp(`^${name} = \\(([^)]*)\\)`, "gm"), name)!.matchAll(/"([^"]+)"/g)].map(
    (m) => m[1],
  );

it("scene consumers read the format and vocabulary the C# writer emits", () => {
  const writer = "dotnet/Pe.Space/SceneProjector.cs";
  const format = one(read(writer), /public const string Format = "(space-scene-v\d+)"/g, writer);
  const contracts = read("dotnet/Pe.Shared.RevitData/Space/SceneContracts.cs");
  const pod = read("examples/pods/document-profiler/tools/scene_readability.py");
  const web = "ts/apps/web/src/scene/psc1.ts";

  expect(one(read(web), /SCENE_FORMAT = "([^"]+)"/g, web)).toBe(format);
  expect(one(pod, /^FORMAT = "([^"]+)"/gm, "pod FORMAT")).toBe(format);
  expect(pyTuple(pod, "REPRESENTATIONS")).toEqual(enumValues(contracts, "SceneRepresentation"));
  expect(pyTuple(pod, "FRAMES")).toEqual(enumValues(contracts, "SceneBoxFrame"));
});
