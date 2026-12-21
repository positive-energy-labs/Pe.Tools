import { Effect } from "effect";
import { z } from "zod";
import { relative } from "node:path";
import { sdkInstallationSchema, type Consumed } from "@pe/host-contracts/agent";
import { bootstrapAlignmentSchema, bootstrapBlockers } from "@pe/host-contracts/pe-api";
import {
  GENERATED_FROM,
  bootstrapInstallArgv,
  bootstrapVerifyArgv,
  sessionListArgv,
  type SessionListResult,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused, type ActionJournal, type Command, type Writer } from "@pe/host-core";
import { requireHuman } from "./gateway-catalog.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { bootstrapEvidence, sdkEnvelope, type SdkCliLaunchConfig } from "./local/sdk-cli-step.ts";

const bootstrapRefused = (message: string, problem = "bootstrap.refused", status = 409) =>
  new Refused({ problem, status, message });

const toBootstrapRefused = (error: unknown): Refused =>
  error instanceof Refused
    ? error
    : bootstrapRefused(error instanceof Error ? error.message : String(error));

/** Derive the directory from the SDK-reported base and year. Install must confirm it via action.dest. */
async function readBootstrapInstallation(year: string, config: SdkCliLaunchConfig, root?: string) {
  const argv = bootstrapVerifyArgv({ year, root });
  // effect-edge: island, phase 5
  const observed = await Effect.runPromise(sdkEnvelope(config, argv, "2 minutes"));
  const evidence = bootstrapEvidence(argv, observed);
  if (!evidence || evidence.kind === "rejected")
    throw bootstrapRefused(
      observed.diagnostics.map((d) => d.detail).join("; ") ||
        "The pinned SDK could not verify the bootstrap destination; installation refused.",
    );
  const { directory } = evidence;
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

async function readBootstrapIdle(config: SdkCliLaunchConfig): Promise<true> {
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

/** Only the composition root can direct the CLI to a disposable root. The request never supplies it. */
export const bootstrapExecutor = (
  config: SdkCliLaunchConfig = resolveDesktopHostConfig(),
  root?: string,
): Command<BootstrapInput, PreparedBootstrap> => ({
  key: "machine.bootstrap",
  bind: (input) =>
    Effect.gen(function* () {
      if (config.lane === "installed")
        return yield* bootstrapRefused(
          "Installed builds self-host their Revit add-in and do not use the shared dev bootstrap.",
        );
      if (input.confirmedVersion !== GENERATED_FROM)
        return yield* bootstrapRefused(
          `Confirm this host's pinned SDK ${GENERATED_FROM}, not ${input.confirmedVersion}.`,
        );
      const installation = yield* Effect.tryPromise({
        try: () => readBootstrapInstallation(input.year, config, root),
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
      const execute = (verb: "install" | "verify") =>
        Effect.gen(function* () {
          const argv =
            verb === "install"
              ? bootstrapInstallArgv({ year, root })
              : bootstrapVerifyArgv({ year, root });
          const { outcome } = yield* step.contributed({
            kind: "pe-revit-cli",
            key: `machine.bootstrap.${verb}`,
            input: { argv, limit: "2 minutes" },
          });
          if (outcome.kind !== "succeeded")
            return yield* bootstrapRefused(
              outcome.kind === "cancelled" ? `Bootstrap ${verb} was cancelled.` : outcome.message,
            );
          const evidence = bootstrapEvidence(argv, outcome.result);
          if (
            evidence?.kind !== "ok" ||
            relative(prepared.installation.directory, evidence.directory) ||
            evidence.binary.sha256 !== prepared.installation.image.sha256
          )
            return yield* bootstrapRefused(
              `Bootstrap ${verb} did not confirm the bound installation.`,
            );
          return outcome.result;
        });
      const installed = yield* execute("install");
      const verified = yield* execute("verify");
      return {
        result: {
          year,
          sdkVersion,
          installed,
          verified,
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
