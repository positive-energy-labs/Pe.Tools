import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { expect } from "vite-plus/test";
import { resolveCodexBinary } from "../src/engine/codex-setup.ts";
import { effectTest } from "./effect-test.ts";

effectTest(
  "prefers T3 Codex, then PATH, then the newest complete Pe release",
  Effect.fnUntraced(function* () {
    const t3 = "t3-codex";
    const pe = "pe-codex";
    const path = "path-codex";
    const t3Binary = join(t3, "1.0.0", "bin", process.platform === "win32" ? "codex.exe" : "codex");
    const older = join(pe, "1.9.0", "bin", "codex.exe");
    const newer = join(pe, "1.10.0", "bin", "codex.exe");
    const resolve = (onPath: string | undefined, ...found: string[]) =>
      resolveCodexBinary(t3, pe, Effect.succeed(onPath)).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            readFileString: () => Effect.succeed('{"version":"1.0.0"}'),
            exists: (file) => Effect.succeed(file === pe || found.includes(file)),
            readDirectory: () => Effect.succeed(["1.9.0", "1.10.0", "2.0.0", ".install-stage"]),
          }),
        ),
      );

    expect(yield* resolve(path, t3Binary, newer)).toEqual({ source: "t3", path: t3Binary });
    expect(yield* resolve(path, newer)).toEqual({ source: "path", path });
    expect(yield* resolve(undefined, older, newer)).toEqual({
      source: "pe",
      path: newer,
      version: "1.10.0",
    });
    expect(yield* resolve(undefined)).toBeUndefined();
  }),
);
