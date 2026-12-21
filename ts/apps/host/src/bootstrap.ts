import { Effect } from "effect";
import type { z } from "zod";
import { relative } from "node:path";
import { sdkInstallationSchema } from "@pe/host-contracts/agent";
import { type bootstrapAlignmentSchema, bootstrapBlockers } from "@pe/host-contracts/pe-api";
import {
  GENERATED_FROM,
  bootstrapInstallArgv,
  bootstrapVerifyArgv,
  decodeVerbEnvelope,
  sessionListArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused, type ActionJournal, type Command, type Writer } from "@pe/host-core";
import { requireHuman } from "./gateway-catalog.ts";
import { resolveDesktopHostConfig } from "./desktop-config.ts";
import { bootstrapEvidence, sdkEnvelope, type SdkCliLaunchConfig } from "./local/sdk-cli-step.ts";

type Installation = z.infer<typeof sdkInstallationSchema>;
type BootstrapInput = z.infer<typeof bootstrapAlignmentSchema>;

const refused = (message: string) =>
  new Refused({ problem: "bootstrap.refused", status: 409, message });

/** Bind and recheck the same SDK image, destination and complete machine census. */
const inspect = Effect.fn("Bootstrap.inspect")(function* (
  config: SdkCliLaunchConfig,
  year: string,
  root?: string,
) {
  const read = (argv: string[]) =>
    sdkEnvelope(config, argv, "2 minutes").pipe(Effect.mapError((error) => refused(error.message)));
  const argv = bootstrapVerifyArgv({ year, root });
  const observed = yield* read(argv);
  const evidence = bootstrapEvidence(argv, observed);
  if (!evidence || evidence.kind === "rejected")
    return yield* refused(
      observed.diagnostics.map((d) => d.detail).join("; ") ||
        "The pinned SDK could not verify the bootstrap destination; installation refused.",
    );
  const { assembly, sha256, informationalVersion: version } = evidence.binary;
  const installation = sdkInstallationSchema.safeParse({
    year,
    directory: evidence.directory,
    image: { assembly, sha256, version },
  });
  if (!installation.success) return yield* refused("The SDK did not identify its bootstrap image.");

  const census = yield* read(sessionListArgv({ all: true }));
  const unavailable = refused("The complete Revit census is unavailable; installation refused.");
  const { result } = yield* Effect.try({
    try: () => decodeVerbEnvelope("session list", census),
    catch: () => unavailable,
  });
  if (
    census.exitCode !== 0 ||
    census.diagnostics.length ||
    !result ||
    !("sessions" in result) ||
    result.state !== "ok" ||
    result.phase === "unrecognised" ||
    result.processReadErrors.length ||
    result.unreadableReceipts.length
  )
    return yield* unavailable;
  const open = bootstrapBlockers(result.sessions);
  if (open.length)
    return yield* refused(`Close every Revit before aligning add-ins: ${open.join("; ")}.`);
  return installation.data;
});

/** Only the composition root can direct the CLI to a disposable root. The request never supplies it. */
export const bootstrapExecutor = (
  config: SdkCliLaunchConfig = resolveDesktopHostConfig(),
  root?: string,
): Command<BootstrapInput, Installation> => ({
  key: "machine.bootstrap",
  bind: ({ year, confirmedVersion }) =>
    Effect.gen(function* () {
      if (config.lane === "installed")
        return yield* refused(
          "Installed builds self-host their Revit add-in and do not use the shared dev bootstrap.",
        );
      if (confirmedVersion !== GENERATED_FROM)
        return yield* refused(
          `Confirm this host's pinned SDK ${GENERATED_FROM}, not ${confirmedVersion}.`,
        );
      const installation = yield* inspect(config, year, root);
      return {
        prepared: installation,
        claims: [],
        consumes: [
          { kind: "sdk-installation", probe: { year }, expected: installation },
          { kind: "sdk-idle", probe: {}, expected: true },
        ] as const,
        footprint: [{ kind: "directory", path: installation.directory }],
        target: { kind: "host" },
      };
    }),
  run: ({ year, directory, image }, step) =>
    Effect.gen(function* () {
      const execute = Effect.fn("Bootstrap.step")(function* (verb: "install" | "verify") {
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
          return yield* refused(
            outcome.kind === "cancelled" ? `Bootstrap ${verb} was cancelled.` : outcome.message,
          );
        const evidence = bootstrapEvidence(argv, outcome.result);
        if (
          evidence?.kind !== "ok" ||
          relative(directory, evidence.directory) ||
          evidence.binary.sha256 !== image.sha256
        )
          return yield* refused(`Bootstrap ${verb} did not confirm the bound installation.`);
        return outcome.result;
      });

      // The journal records consumes at admission. It does not re-read them before dispatch.
      const current = yield* inspect(config, year, root);
      if (relative(directory, current.directory) || current.image.sha256 !== image.sha256)
        return yield* refused("The bootstrap installation changed before dispatch.");
      const installed = yield* execute("install");
      const verified = yield* execute("verify");
      return { result: { year, sdkVersion: GENERATED_FROM, installed, verified } };
    }),
});

export const alignBootstrap = Effect.fn("Bootstrap.align")(function* (
  input: BootstrapInput,
  by: Writer,
  owner: ActionJournal["Service"],
  config: SdkCliLaunchConfig,
) {
  requireHuman(by.caller, "/pe/machine/bootstrap", "Align Revit add-ins with this build");
  return yield* owner.execute(bootstrapExecutor(config), input, by, { id: input.id, wait: true });
});
