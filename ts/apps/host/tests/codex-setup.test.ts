import { delimiter, join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { resolveCodexBinary } from "../src/engine/codex-setup.ts";
import { effectTest } from "./effect-test.ts";

effectTest("prefers T3 Codex, then PATH, then the newest complete Pe release", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const t3 = join(root, "t3");
    const pe = join(root, "pe");
    const t3Bin = join(t3, "1.0.0", "bin");
    const t3Binary = join(t3Bin, process.platform === "win32" ? "codex.exe" : "codex");
    const firstPath = join(root, "first bin");
    const secondPath = join(root, "second bin");
    const older = join(pe, "1.9.0", "bin");
    const newer = join(pe, "1.10.0", "bin");
    const searchPath = ["", `"${firstPath}"`, secondPath, ""].join(delimiter);
    const resolve = () => resolveCodexBinary(t3, pe, searchPath);

    expect(yield* resolve()).toBeUndefined();
    for (const directory of [t3Bin, join(firstPath, "codex.exe"), secondPath, older, newer])
      yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.makeDirectory(join(pe, "2.0.0"));
    for (const path of [secondPath, older, newer])
      yield* fs.writeFileString(join(path, "codex.exe"), "");
    yield* fs.writeFileString(join(t3, "active.json"), '{"version":"1.0.0"}');
    yield* fs.writeFileString(t3Binary, "");

    expect(yield* resolve()).toEqual({ source: "t3", path: t3Binary });
    yield* fs.remove(t3Binary);
    if (process.platform === "win32") {
      expect(yield* resolve()).toEqual({ source: "path", path: join(secondPath, "codex.exe") });
      yield* fs.remove(join(firstPath, "codex.exe"), { recursive: true });
      yield* fs.writeFileString(join(firstPath, "codex.exe"), "");
      expect(yield* resolve()).toEqual({ source: "path", path: join(firstPath, "codex.exe") });
    }
    expect(yield* resolveCodexBinary(t3, pe, undefined)).toEqual({
      source: "pe",
      path: join(newer, "codex.exe"),
      version: "1.10.0",
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
