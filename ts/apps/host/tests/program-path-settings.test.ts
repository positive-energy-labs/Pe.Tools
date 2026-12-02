import { Effect } from "effect";
import { expect, vi } from "vite-plus/test";
import type { T3SettingsClient } from "../src/engine/agent-settings.ts";
import { engineDiagnostics } from "../src/engine/diagnostic.ts";
import { programPathSettings } from "../src/engine/program-path-settings.ts";
import { T3SettingsFailure } from "../src/engine/rpc.ts";
import { effectTest } from "./effect-test.ts";

type Input = Parameters<T3SettingsClient["updateSettings"]>[0];
const instance = (displayName: string, binaryPath = "old.exe") => ({
  displayName,
  driver: "codex",
  enabled: false,
  config: { binaryPath, homePath: "fixture-home", launchArgs: "fixture-args" },
  environment: [{ name: "FIXTURE", sensitive: true, valueRedacted: true }],
});

effectTest("the path save carries the immediately preceding rename, add and retire", () =>
  Effect.gen(function* () {
    const retained = { renamed: instance("New name"), added: instance("Added") };
    const settings = { providerInstances: retained };
    const calls: string[] = [];
    const read = () =>
      Effect.sync(() => {
        calls.push("read");
        return settings;
      });
    const write = vi.fn(({ patch }: Input) =>
      Effect.sync(() => {
        calls.push("write");
        return Object.assign(settings, patch);
      }),
    );
    const paths = programPathSettings(
      { getSettings: read, updateSettings: write },
      engineDiagnostics,
    );
    yield* paths.apply("codex", ["renamed", "retired"], "new.exe");
    expect(write).toHaveBeenCalledExactlyOnceWith({
      patch: {
        providerInstances: {
          renamed: instance("New name", "new.exe"),
          added: retained.added,
        },
      },
    });
    expect(calls).toEqual(["read", "write", "read"]);
    yield* paths.apply("codex", ["renamed"], undefined);
    expect(settings).toMatchObject({
      providerInstances: { renamed: { config: { homePath: "fixture-home" } } },
    });
    expect(settings.providerInstances.renamed.config).not.toHaveProperty("binaryPath");
  }),
);

effectTest("an unconfirmed late path save fences further writes until readback", () =>
  Effect.gen(function* () {
    const settings = { providerInstances: { target: instance("Setup") } };
    let landed: Input | undefined;
    const write = vi.fn((input: Input) => {
      if (!landed) {
        landed = input;
        return new T3SettingsFailure({ operation: "update", uncertain: true });
      }
      return Effect.succeed(Object.assign(settings, input.patch));
    });
    const paths = programPathSettings(
      { getSettings: () => Effect.succeed(settings), updateSettings: write },
      engineDiagnostics,
    );
    expect(yield* Effect.flip(paths.apply("codex", ["target"], "new.exe"))).toMatchObject({
      observed: "previous",
    });
    expect(yield* Effect.flip(paths.update({ patch: { providerInstances: {} } }))).toMatchObject({
      observed: "previous",
    });
    expect(yield* Effect.flip(paths.apply("codex", ["target"], "third.exe"))).toMatchObject({
      observed: "previous",
    });
    expect(write).toHaveBeenCalledTimes(1);
    Object.assign(settings, landed?.patch);
    yield* paths.confirm();
    expect(settings.providerInstances.target.config.binaryPath).toBe("new.exe");
    expect(yield* paths.apply("codex", ["target"], "new.exe")).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  }),
);

effectTest("a separate writer between read and commit still needs an upstream field merge", () =>
  Effect.gen(function* () {
    const settings = {
      providerInstances: { target: instance("Before rename"), retired: instance("Retired") },
    };
    const write = vi.fn(({ patch }: Input) =>
      Effect.sync(() => {
        Object.assign(settings, {
          providerInstances: { target: instance("New name"), added: instance("Added") },
        });
        return Object.assign(settings, patch);
      }),
    );
    const paths = programPathSettings(
      { getSettings: () => Effect.succeed(settings), updateSettings: write },
      engineDiagnostics,
    );
    yield* paths.apply("codex", ["target"], "new.exe");
    expect(settings.providerInstances.target.displayName).toBe("Before rename");
    expect(settings.providerInstances).toHaveProperty("retired");
    expect(settings.providerInstances).not.toHaveProperty("added");
  }),
);
