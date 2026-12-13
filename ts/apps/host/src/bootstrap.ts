import { Effect } from "effect";
import { z } from "zod";
import { win32 } from "node:path";
import {
  canonicalRouteInput,
  sdkInstallationSchema,
  type Consumed,
} from "@pe/host-contracts/agent";
import { bootstrapAlignmentSchema, bootstrapBlockers } from "@pe/host-contracts/pe-api";
import {
  GENERATED_FROM,
  bootstrapInstallArgv,
  bootstrapVerifyArgv,
  sessionListArgv,
  type BootstrapResult,
  type SessionListResult,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused, type ActionJournal, type Command, type Writer } from "@pe/host-core";
import { requireHuman } from "./gateway-catalog.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { sdkEnvelope } from "./local/sdk-cli-step.ts";

const bootstrapRefused = (message: string, problem = "bootstrap.refused", status = 409) =>
  new Refused({ problem, status, message });

const toBootstrapRefused = (error: unknown): Refused =>
  error instanceof Refused
    ? error
    : bootstrapRefused(error instanceof Error ? error.message : String(error));

/** The SDK owns its installation directory; never reproduce its filenames or infer a destination. */
async function readBootstrapInstallation(
  year: string,
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
) {
  // effect-edge: island, phase 5
  const observed = await Effect.runPromise(
    sdkEnvelope<BootstrapResult>(config, bootstrapVerifyArgv({ year }), "2 minutes"),
  );
  if (observed.binary.informationalVersion?.split("+")[0] !== GENERATED_FROM)
    throw bootstrapRefused(
      `The answering SDK is not this host's pinned ${GENERATED_FROM}; installation refused.`,
    );
  const result = observed.result;
  const action = result?.actions?.[0];
  if (
    ![0, 3].includes(observed.exitCode) ||
    observed.diagnostics.length ||
    result?.verb !== "verify" ||
    result.years.length !== 1 ||
    result.years[0] !== Number(year) ||
    result.actions.length !== 1 ||
    action?.year !== Number(year) ||
    action.op !== "check" ||
    !["ok", "missing", "differs"].includes(action.status) ||
    !win32.isAbsolute(action.dest) ||
    !win32.isAbsolute(result.addinsBase)
  )
    throw bootstrapRefused(
      "The SDK's exact bootstrap installation destination is unavailable; installation refused.",
    );
  const directory = win32.dirname(action.dest);
  if (
    win32.basename(directory) !== year ||
    win32.normalize(win32.dirname(directory)).toLowerCase() !==
      win32.normalize(result.addinsBase).toLowerCase()
  )
    throw bootstrapRefused(
      "The SDK bootstrap installation destination does not match the chosen year; installation refused.",
    );
  return sdkInstallationSchema.parse({
    year,
    directory,
    image: {
      assembly: observed.binary.assembly,
      sha256: observed.binary.sha256,
      version: observed.binary.informationalVersion,
    },
  });
}

async function readBootstrapIdle(
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
): Promise<true> {
  // effect-edge: island, phase 5
  const census = await Effect.runPromise(
    sdkEnvelope<SessionListResult>(config, sessionListArgv({ all: true }), "2 minutes"),
  );
  if (
    census.exitCode !== 0 ||
    census.diagnostics.length ||
    census.result.processReadErrors.length ||
    census.result.unreadableReceipts.length
  )
    throw bootstrapRefused("The complete Revit census is unavailable; installation refused.");
  const open = bootstrapBlockers(census.result.sessions);
  if (open.length)
    throw bootstrapRefused(`Close every Revit before aligning add-ins: ${open.join("; ")}.`);
  return true;
}

const preparedBootstrap = z.strictObject({
  year: z.string(),
  sdkVersion: z.literal(GENERATED_FROM),
  installation: sdkInstallationSchema,
});

export type BootstrapInput = z.infer<typeof bootstrapAlignmentSchema>;
export type PreparedBootstrap = z.infer<typeof preparedBootstrap>;

/** The engine re-reads both typed probes at the final checkpoint; the domain does not compare them. */
export const bootstrapExecutor = (
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
): Command<BootstrapInput, PreparedBootstrap> => ({
  key: "machine.bootstrap",
  probeConsumed: (fact) =>
    Effect.tryPromise({
      try: async () => {
        if (fact.kind === "sdk-idle") return readBootstrapIdle(config);
        if (fact.kind !== "sdk-installation") return false;
        const installation = await readBootstrapInstallation(fact.probe.year, config);
        return canonicalRouteInput(installation) === canonicalRouteInput(fact.expected);
      },
      catch: toBootstrapRefused,
    }),
  bind: (input) =>
    Effect.gen(function* () {
      if (input.confirmedVersion !== GENERATED_FROM)
        return yield* bootstrapRefused(
          `Confirm this host's pinned SDK ${GENERATED_FROM}, not ${input.confirmedVersion}.`,
        );
      const installation = yield* Effect.tryPromise({
        try: () => readBootstrapInstallation(input.year, config),
        catch: toBootstrapRefused,
      });
      yield* Effect.tryPromise({
        try: () => readBootstrapIdle(config),
        catch: toBootstrapRefused,
      });
      const consumes: Consumed[] = [
        { kind: "sdk-installation", probe: { year: input.year }, expected: installation },
        { kind: "sdk-idle", probe: {}, expected: true },
      ];
      return {
        prepared: preparedBootstrap.parse({
          year: input.year,
          sdkVersion: GENERATED_FROM,
          installation,
        }),
        claims: [],
        consumes,
        footprint: [{ kind: "directory", path: installation.directory }],
        target: { kind: "host" },
      };
    }),
  run: (prepared, step) =>
    Effect.gen(function* () {
      const { year, sdkVersion } = prepared;
      const installed = yield* step.contributed({
        kind: "pe-revit-cli",
        key: "machine.bootstrap.install",
        input: { argv: bootstrapInstallArgv({ year }), limit: "2 minutes" },
      });
      if (installed.outcome.kind !== "succeeded") {
        return yield* bootstrapRefused(
          installed.outcome.kind === "cancelled"
            ? "Bootstrap installation was cancelled."
            : installed.outcome.message,
        );
      }
      const verified = yield* step.contributed({
        kind: "pe-revit-cli",
        key: "machine.bootstrap.verify",
        input: { argv: bootstrapVerifyArgv({ year }), limit: "2 minutes" },
      });
      if (verified.outcome.kind !== "succeeded") {
        return yield* bootstrapRefused(
          verified.outcome.kind === "cancelled"
            ? "Bootstrap verification was cancelled."
            : verified.outcome.message,
        );
      }
      const result = (verified.outcome.result as { readonly result?: BootstrapResult } | null)
        ?.result;
      if (
        !result ||
        result.years.length !== 1 ||
        result.years[0] !== Number(year) ||
        !result.actions.length ||
        result.actions.some((action) => action.year !== Number(year) || action.status !== "ok")
      )
        return yield* bootstrapRefused("Bootstrap verification failed; inspect the SDK envelope.");
      return {
        result: {
          year,
          sdkVersion,
          installed: installed.outcome.result,
          verified: verified.outcome.result,
        },
      };
    }),
});

export const alignBootstrap = Effect.fn("Bootstrap.align")(function* (
  raw: unknown,
  by: Writer,
  owner: ActionJournal["Service"],
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
) {
  requireHuman(by.caller, "/pe/machine/bootstrap", "Align Revit add-ins with this build");
  const input = bootstrapAlignmentSchema.parse(raw);
  return yield* owner.execute(bootstrapExecutor(config), input, by, {
    id: input.id,
    wait: true,
  });
});
