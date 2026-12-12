import { NodeServices } from "@effect/platform-node";
import { nativeProcessSchema } from "@pe/host-contracts/agent";
import { computeBridgeSessionId } from "@pe/host-contracts/contracts";
import {
  BridgeWireRoutes,
  SESSION_FILES_ROOT_ENV,
  sessionListArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { runtimeOwnerRejection } from "@pe/host-contracts/node/service-identity";
import { Context, Effect, FileSystem } from "effect";
import { join } from "node:path";
import { z } from "zod";
import { osLocalAppDataRoot } from "@pe/host-contracts/node/service-identity";
import { hostCapabilities, hostOwnership, hostRevitState } from "./host-ownership.ts";
import { SdkDriver, SdkDriverLive } from "./sdk-session.ts";
import { sdkBridgeJson, type SdkEndpoint } from "./sdk-bridge-transport.ts";

export type SdkBridgeSession = SdkEndpoint & {
  readonly sessionId: string;
  readonly sdkSessionId: string | null;
  readonly processId: number;
  readonly processStartUtc: string;
  readonly processStartUtcUnixMs: number;
  readonly year: number;
  readonly instanceId: string;
  readonly buildStamp?: string | null;
};

const census = z.object({
  exitCode: z.literal(0),
  result: z.object({
    sessions: z.array(z.unknown()),
    processReadErrors: z.array(z.unknown()),
    unreadableReceipts: z.array(z.unknown()),
  }),
});
const sessionRow = z.object({
  case: z.enum(["controlled-active", "observed-active"]),
  id: z.string().optional(),
  process: nativeProcessSchema,
  year: z.int(),
  bridge: z.object({ bridge: z.string() }),
  receipt: z.object({ payload: z.string(), buildStamp: z.string().nullish() }).optional(),
});
const endpointFile = z.object({
  pid: z.int().positive(),
  processStartUtc: z.string(),
  revitVersion: z.int(),
  port: z.int().min(1).max(65535),
  instanceId: z.string().min(1),
  token: z.string().min(1),
});
const identity = endpointFile.pick({
  pid: true,
  processStartUtc: true,
  revitVersion: true,
  instanceId: true,
});
const status = identity.extend({
  ok: z.literal(true),
  sessionId: z.string().nullish(),
  executionOwners: z.array(
    z.object({
      assembly: z.string(),
      payload: z.string(),
      sourceRoot: z.string().nullish(),
      installedRoot: z.string().nullish(),
    }),
  ),
});

type Discovery = {
  readonly sessions: readonly SdkBridgeSession[];
  readonly unreadable: ReadonlySet<string>;
  readonly complete: boolean;
};

const sessionRoots = (value: string | readonly string[]): readonly string[] =>
  (typeof value === "string" ? value.split(";") : value.flatMap((entry) => entry.split(";")))
    .map((segment) => segment.trim())
    .filter(Boolean);

/** The SDK census proves the process. The pid-named SDK port file supplies its private token. */
const discoverSdkBridge = Effect.fn("RevitBridge.discoverSdkBridge")(function* (
  rootsInput: string | readonly string[],
) {
  const roots = sessionRoots(rootsInput);
  const driver = yield* SdkDriver;
  const fs = yield* FileSystem.FileSystem;
  const read = yield* driver(sessionListArgv({ all: true }));
  const result = yield* Effect.try(() => census.parse(JSON.parse(read)).result);
  const sessions: SdkBridgeSession[] = [];
  const unreadable = new Set<string>();
  for (const raw of result.sessions) {
    const row = sessionRow.safeParse(raw).data;
    if (!row || (hostRevitState.kind === "isolated" && row.case !== "controlled-active")) continue;
    const { pid, processStartUtc } = row.process;
    const start = Date.parse(processStartUtc);
    const sessionId = yield* Effect.promise(() =>
      computeBridgeSessionId({ processId: pid, processStartUtcUnixMs: start }),
    );
    if (!sessionId) continue;
    unreadable.add(sessionId);
    if (row.bridge.bridge !== "ready" && row.bridge.bridge !== "answering") continue;
    let endpoint: z.infer<typeof endpointFile> | undefined;
    for (const root of roots) {
      const file = yield* Effect.option(fs.readFileString(join(root, `${pid}.json`)));
      if (file._tag === "None") continue;
      const candidate = yield* Effect.try(() => endpointFile.parse(JSON.parse(file.value))).pipe(
        Effect.option,
      );
      if (
        candidate._tag === "Some" &&
        candidate.value.pid === pid &&
        candidate.value.revitVersion === row.year &&
        Date.parse(candidate.value.processStartUtc) === start
      ) {
        endpoint = candidate.value;
        break;
      }
    }
    if (!endpoint) continue;
    const response = yield* Effect.option(sdkBridgeJson(endpoint, BridgeWireRoutes.Status));
    const active = response._tag === "Some" ? status.safeParse(response.value).data : undefined;
    if (
      !active ||
      active.pid !== pid ||
      Date.parse(active.processStartUtc) !== start ||
      active.revitVersion !== row.year ||
      active.instanceId !== endpoint.instanceId ||
      (row.id !== undefined && active.sessionId !== row.id)
    )
      continue;
    const owned = active.executionOwners.some(
      (owner) =>
        owner.assembly === "Pe.App" &&
        !runtimeOwnerRejection(hostOwnership, {
          lane: owner.payload === "checkout" ? "dev" : owner.payload,
          sourceRoot: owner.sourceRoot,
          installedRoot: owner.installedRoot,
          serviceName: hostOwnership.serviceName,
        }),
    );
    unreadable.delete(sessionId);
    if (!owned) continue;
    sessions.push({
      sessionId,
      sdkSessionId: row.id ?? active.sessionId ?? null,
      processId: pid,
      processStartUtc,
      processStartUtcUnixMs: start,
      year: row.year,
      instanceId: active.instanceId,
      buildStamp: row.receipt?.payload === "checkout" ? (row.receipt.buildStamp ?? null) : null,
      port: endpoint.port,
      token: endpoint.token,
    });
  }
  return {
    sessions,
    unreadable,
    complete: !result.processReadErrors.length && !result.unreadableReceipts.length,
  } satisfies Discovery;
});

export const SdkBridgeDiscovery = Context.Reference<Effect.Effect<Discovery, unknown>>(
  "SdkBridgeDiscovery",
  {
    defaultValue: () => {
      const override =
        hostRevitState.kind === "isolated"
          ? hostRevitState.sdkEnv[SESSION_FILES_ROOT_ENV]
          : process.env[SESSION_FILES_ROOT_ENV];
      const localAppData = osLocalAppDataRoot();
      const roots = override
        ? sessionRoots(override)
        : localAppData
          ? [join(localAppData, "Pe.Revit.Sdk", "sessions")]
          : [];
      return roots.length > 0 && hostCapabilities.revit && process.platform === "win32"
        ? discoverSdkBridge(roots).pipe(
            Effect.provide(SdkDriverLive),
            Effect.provide(NodeServices.layer),
          )
        : Effect.succeed({ sessions: [], unreadable: new Set(), complete: true });
    },
  },
);
