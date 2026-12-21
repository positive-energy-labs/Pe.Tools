import {
  ActionJournal,
  HostContributions,
  hostCoreLayer,
  RequestIdentity,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { bootstrapExecutor } from "../src/bootstrap.ts";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  GENERATED_FROM,
  bootstrapInstallArgv,
  bootstrapVerifyArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { beforeAll, expect } from "vite-plus/test";
import { Context, Effect, Layer } from "effect";
import { makeRevitLaunchStep } from "../src/local/contributions.ts";
import {
  bootstrapEvidence,
  classifyRevitCliReply,
  sdkEnvelope,
} from "../src/local/sdk-cli-step.ts";
import { effectTest } from "./effect-test.ts";

// --root redirects Addins, but Windows still uses a machine-wide Revit census and
// the user's known folders for signing. Keep routine runs off that desktop.
const bootstrapTest = effectTest.skipIf(process.platform !== "linux", "Linux scratch CLI");
beforeAll(() => {
  const prior = process.env.PeDevSignDisabled;
  process.env.PeDevSignDisabled = "true";
  return () => {
    if (prior === undefined) delete process.env.PeDevSignDisabled;
    else process.env.PeDevSignDisabled = prior;
  };
});

const config = {
  sourceRoot: resolve(import.meta.dirname, "../../../.."),
  lane: "dev",
  revitState: { kind: "machine" },
} as const;

bootstrapTest("bootstrap verifies only the installed year and root and detects damaged bytes", () =>
  Effect.gen(function* () {
    const root = mkdtempSync(join(process.env.PE_TEST_HOME_ROOT!, "bootstrap-"));
    const year = "2025";
    const verify = bootstrapVerifyArgv({ year, root });
    const install = bootstrapInstallArgv({ year, root });
    const read = (argv: string[]) => sdkEnvelope(config, argv);
    const classify = (args: string[], envelope: typeof missing) =>
      classifyRevitCliReply(args, args, crypto.randomUUID(), envelope).kind;
    const missing = yield* read(verify);
    expect(bootstrapEvidence(verify, missing)?.kind).toBe("repairable");
    expect(missing.exitCode).toBe(3);
    expect(classify(verify, missing)).toBe("failed");
    const installed = yield* read(install);
    expect(classify(install, installed)).toBe("succeeded");
    const healthy = yield* read(verify);
    expect(healthy.exitCode).toBe(0);
    expect(classify(verify, healthy)).toBe("succeeded");
    expect(classify(install, healthy)).not.toBe("succeeded");
    expect(classify(verify, installed)).not.toBe("succeeded");
    for (const other of [
      { year: "2026", root },
      { year, root: join(root, "other") },
    ]) {
      expect(classify(bootstrapVerifyArgv(other), healthy)).not.toBe("succeeded");
      expect(classify(bootstrapInstallArgv(other), installed)).not.toBe("succeeded");
    }
    const invalid = [...verify, "--unknown"];
    expect(classify(invalid, yield* read(invalid))).toBe("refused");
    const file = join(root, "addins", year, "Pe.Revit.Sdk.Bootstrap", "Pe.Revit.Loader.dll");
    writeFileSync(file, "damaged");
    const damaged = yield* read(verify);
    expect(damaged.exitCode).toBe(3);
    expect(classify(verify, damaged)).toBe("failed");
    expect(bootstrapEvidence(verify, damaged)?.kind).toBe("repairable");
    if (process.getuid?.() !== 0) {
      chmodSync(file, 0);
      const unreadable = yield* read(verify);
      expect(unreadable.exitCode).toBe(3);
      expect(bootstrapEvidence(verify, unreadable)).toBeNull();
    }
  }),
);

bootstrapTest(
  "the journal aligns a missing bootstrap and verifies a repeat install",
  () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(process.env.PE_TEST_HOME_ROOT!, "align-"));
      const ports = Layer.merge(
        createInMemoryTestLayer().layer,
        Layer.succeed(HostContributions, {
          routes: [],
          steps: [makeRevitLaunchStep("pe-revit-cli", config)],
        }),
      );
      const context = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(ports)));
      const journal = Context.get(context, ActionJournal);
      const human = {
        requestId: crypto.randomUUID(),
        caller: { kind: "human", via: "cli" },
        readOnly: false,
      } as const;
      for (const id of ["install", "repeat"]) {
        const receipt = yield* Effect.gen(function* () {
          return yield* journal.execute(
            bootstrapExecutor(config, root),
            { id, year: "2026", confirmedVersion: GENERATED_FROM },
            yield* writer(human),
            { id, wait: true },
          );
        }).pipe(
          Effect.provide(context),
          Effect.provideService(RequestIdentity, human),
          Effect.provide(FeedDepsNoopLayer),
        );
        expect(receipt.state, JSON.stringify(receipt)).toBe("succeeded");
        expect(receipt.steps.map((step) => step.key)).toEqual([
          "machine.bootstrap.install",
          "machine.bootstrap.verify",
        ]);
        expect(receipt.effects).toEqual([
          { kind: "directory", path: join(root, "addins", "2026") },
        ]);
        const verified = receipt.steps[1];
        if (verified.state !== "succeeded") throw Error("Verification did not succeed");
        expect(
          bootstrapEvidence(bootstrapVerifyArgv({ year: "2026", root }), verified.result)?.kind,
        ).toBe("ok");
      }
    }),
  30000,
);

bootstrapTest("installed hosts refuse dev bootstrap alignment", () =>
  Effect.gen(function* () {
    const installedConfig = {
      lane: "installed",
      sourceRoot: null,
      revitState: { kind: "machine" },
    } as const;
    const ports = Layer.merge(
      createInMemoryTestLayer().layer,
      Layer.succeed(HostContributions, {
        routes: [],
        steps: [makeRevitLaunchStep("pe-revit-cli", installedConfig)],
      }),
    );
    const context = yield* Layer.build(hostCoreLayer().pipe(Layer.provideMerge(ports)));
    const journal = Context.get(context, ActionJournal);
    const human = {
      requestId: crypto.randomUUID(),
      caller: { kind: "human", via: "cli" },
      readOnly: false,
    } as const;
    const error = yield* Effect.flip(
      Effect.gen(function* () {
        return yield* journal.execute(
          bootstrapExecutor(installedConfig),
          { id: "installed-refuse", year: "2026", confirmedVersion: GENERATED_FROM },
          yield* writer(human),
          { id: "installed-refuse", wait: true },
        );
      }).pipe(
        Effect.provide(context),
        Effect.provideService(RequestIdentity, human),
        Effect.provide(FeedDepsNoopLayer),
      ),
    );
    expect(error.message).toContain("self-host");
  }),
);
