import { NodeServices } from "@effect/platform-node";
import { nativeProcessSchema } from "@pe/host-contracts/agent";
import { runtimeOwnerRejection } from "@pe/host-contracts/node/service-identity";
import { osLocalAppDataRoot } from "../desktop-config.ts";
import { computeBridgeSessionId } from "../sdk-document-identity.ts";

import {
  BridgeWireRoutes,
  SESSION_FILES_ROOT_ENV,
  sessionListArgv,
} from "@pe/host-contracts/pe-revit-contract";
import { Context, Effect, FileSystem } from "effect";
import { join } from "node:path";
import { z } from "zod";
import type { DesktopHostConfigValue } from "../desktop-config.ts";
import { runPeRevitCliWithConfig } from "./sdk-cli-step.ts";

interface SdkEndpoint {
  readonly port: number;
  readonly token: string;
}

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

export interface SdkBridgeDiscoveryResult {
  readonly sessions: readonly SdkBridgeSession[];
  readonly unreadable: ReadonlySet<string>;
  readonly complete: boolean;
}

export type RevitDiscoveryConfig = Pick<
  DesktopHostConfigValue,
  "lane" | "serviceName" | "sourceRoot" | "installedRoot" | "revit" | "revitState"
>;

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

const sessionRoots = (value: string | readonly string[]): readonly string[] =>
  (typeof value === "string" ? value.split(";") : value.flatMap((entry) => entry.split(";")))
    .map((segment) => segment.trim())
    .filter(Boolean);

const fetchBridgeJson = (
  endpoint: SdkEndpoint,
  path: string,
  fetchImpl: typeof fetch,
): Effect.Effect<unknown, unknown> =>
  Effect.tryPromise({
    try: async (signal): Promise<unknown> => {
      const response = await fetchImpl(`http://127.0.0.1:${endpoint.port}${path}`, {
        method: "GET",
        redirect: "error",
        headers: { [BridgeWireRoutes.TokenHeader]: endpoint.token },
        signal,
      });
      return JSON.parse(await response.text()) as unknown;
    },
    catch: (cause) => cause,
  }).pipe(Effect.timeout("7 seconds"));

/** The SDK census proves the process. The pid-named SDK port file supplies its private token. */
const discoverSdkBridge = Effect.fn("DesktopRevitDiscovery.discover")(function* (
  config: RevitDiscoveryConfig,
  rootsInput: string | readonly string[],
  fetchImpl: typeof fetch = fetch,
): Effect.fn.Return<SdkBridgeDiscoveryResult, unknown, FileSystem.FileSystem> {
  const roots = sessionRoots(rootsInput);
  const fs = yield* FileSystem.FileSystem;
  const read = yield* runPeRevitCliWithConfig(config, sessionListArgv({ all: true })).pipe(
    Effect.timeout("30 seconds"),
  );
  const result = yield* Effect.try(() => census.parse(JSON.parse(read)).result);
  const sessions: SdkBridgeSession[] = [];
  const unreadable = new Set<string>();
  for (const raw of result.sessions) {
    const row = sessionRow.safeParse(raw).data;
    if (!row || (config.revitState.kind === "isolated" && row.case !== "controlled-active")) {
      continue;
    }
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
    const response = yield* Effect.option(
      fetchBridgeJson(endpoint, BridgeWireRoutes.Status, fetchImpl),
    );
    const active = response._tag === "Some" ? status.safeParse(response.value).data : undefined;
    if (
      !active ||
      active.pid !== pid ||
      Date.parse(active.processStartUtc) !== start ||
      active.revitVersion !== row.year ||
      active.instanceId !== endpoint.instanceId ||
      (row.id !== undefined && active.sessionId !== row.id)
    ) {
      continue;
    }
    const owned = active.executionOwners.some(
      (owner) =>
        owner.assembly === "Pe.App" &&
        !runtimeOwnerRejection(config, {
          lane: owner.payload === "checkout" ? "dev" : owner.payload,
          sourceRoot: owner.sourceRoot,
          installedRoot: owner.installedRoot,
          serviceName: config.serviceName,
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
  } satisfies SdkBridgeDiscoveryResult;
});

/** Empty discovery result used when Revit discovery is disabled or non-Windows. */
export const EMPTY_SDK_DISCOVERY: Effect.Effect<SdkBridgeDiscoveryResult> = Effect.succeed({
  sessions: [],
  unreadable: new Set<string>(),
  complete: true,
});

/** Build a live SDK discovery Effect for an explicit desktop config (zero module globals). */
export function makeSdkBridgeDiscovery(
  config: RevitDiscoveryConfig,
  fetchImpl: typeof fetch = fetch,
): Effect.Effect<SdkBridgeDiscoveryResult, unknown> {
  const override =
    config.revitState.kind === "isolated"
      ? config.revitState.sdkEnv[SESSION_FILES_ROOT_ENV]
      : process.env[SESSION_FILES_ROOT_ENV];
  const localAppData = osLocalAppDataRoot();
  const roots = override
    ? sessionRoots(override)
    : localAppData
      ? [join(localAppData, "Pe.Revit.Sdk", "sessions")]
      : [];
  return roots.length > 0 && config.revit && process.platform === "win32"
    ? discoverSdkBridge(config, roots, fetchImpl).pipe(Effect.provide(NodeServices.layer))
    : EMPTY_SDK_DISCOVERY;
}

/**
 * Optional test/harness override for Revit endpoint discovery.
 * Defaults to `null` (zero import-time globals); `desktopRevitTransportLayer` falls back to
 * `makeSdkBridgeDiscovery(config)` when `null`.
 */
export const SdkBridgeDiscovery = Context.Reference<Effect.Effect<
  SdkBridgeDiscoveryResult,
  unknown
> | null>("pe/SdkBridgeDiscovery", {
  defaultValue: () => null,
});
