import {
  isOfferedUpdate,
  updateFailure,
  updateInProgress,
  updatePlanRefusal,
  type Machine,
} from "@pe/host-contracts/agent";
import { productInstallLayout } from "@pe/host-contracts/contracts";
import { stateKind, type StoredFile } from "@pe/host-contracts/node/kinds";
import type {
  UpdateProgressPhase,
  UpdaterExecutionOutcome,
  UpdaterStatusSnapshot,
} from "@pe/host-contracts/pe-revit-contract";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse as Response } from "effect/http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { requireHostMount } from "./command-registry.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { resolveHostVersion } from "./host-lifecycle.ts";
import {
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  type RevitOperatorService,
} from "./local/revit-transport.ts";
import { recordUpdateFact, type ReceiptExporter } from "./receipt-export.ts";

export type UpdateFact =
  | { readonly kind: "available"; readonly version: string; readonly automatic: boolean }
  | {
      readonly kind: "settled";
      readonly requestId: string;
      readonly state: "ok" | "warning" | "failed" | "refused";
      readonly version: string;
      readonly fromVersion: string | null;
      readonly automatic: boolean | null;
      readonly failedLeg?: string | null;
      readonly exitCode?: number | null;
    };

const updateSurfaceSchema = z.enum(["web", "pwa", "tray", "revit-pane", "revit-strip"]);

export const unreadLeg = (): Machine["update"]["planLeg"] => ({
  observedAtUtc: null,
  attemptedAtUtc: null,
  error: null,
});

export const automaticOffKind = stateKind({
  schema: z.string(),
  place: () => "Automatic update pause",
  segments: () => ["host-update-automatic-off"],
});

export interface UpdateReaderService {
  current(): Machine["update"];
  refresh(checkFeed?: boolean): Promise<Machine["update"]>;
  apply(
    planId: string,
    surface?: z.infer<typeof updateSurfaceSchema> | "automatic" | "command",
  ): Promise<UpdaterExecutionOutcome>;
  setAutomatic(enabled: boolean): Promise<Machine["update"]>;
  observe(listener: (update: Machine["update"]) => void): () => void;
  announce(fact: UpdateFact): void;
  stopping(): void;
}

export class UpdateReader extends Context.Service<UpdateReader, UpdateReaderService>()(
  "pe/UpdateReader",
) {}

export interface UpdateFeedConfig {
  readonly manifestPath?: string;
  readonly signaturePath?: string;
  readonly policyPath?: string;
}

interface UpdateManifestPaths {
  readonly installedDir: string;
  readonly manifestPath: string;
  readonly signaturePath: string;
  readonly policyPath: string;
  readonly missing: readonly string[];
}

function resolveManifestPaths(
  config: DesktopHostConfigValue,
  feed?: UpdateFeedConfig,
): UpdateManifestPaths {
  const installedDir = config.installedRoot ?? config.rootPath;
  const manifestPath =
    feed?.manifestPath?.trim() ||
    process.env.PE_UPDATE_MANIFEST_PATH?.trim() ||
    join(installedDir, "releases.json");
  const signaturePath =
    feed?.signaturePath?.trim() ||
    process.env.PE_UPDATE_SIGNATURE_PATH?.trim() ||
    `${manifestPath}.p7s`;
  const policyPath =
    feed?.policyPath?.trim() ||
    process.env.PE_UPDATE_POLICY_PATH?.trim() ||
    join(installedDir, "release-publisher-policy.json");
  const missing: string[] = [];
  if (!existsSync(manifestPath)) missing.push(`releases manifest (${manifestPath})`);
  if (!existsSync(signaturePath)) missing.push(`detached CMS signature (${signaturePath})`);
  if (!existsSync(policyPath)) missing.push(`publisher policy (${policyPath})`);
  return {
    installedDir,
    manifestPath,
    signaturePath,
    policyPath,
    missing,
  };
}

function phaseFromSnapshot(
  snapshot: UpdaterStatusSnapshot | null,
  applying: boolean,
  check: UpdaterExecutionOutcome | null = null,
): UpdateProgressPhase | null {
  if (applying) return "installing";
  const receipts = snapshot?.latestReceipts;
  if (!receipts) return null;
  const receiptPhase: UpdateProgressPhase | null = receipts.successorHealth
    ? receipts.successorHealth.healthy
      ? "succeeded"
      : "failed"
    : receipts.launch
      ? receipts.launch.succeeded
        ? "relaunching"
        : "failed"
      : receipts.install
        ? receipts.install.succeeded
          ? "succeeded"
          : "failed"
        : null;
  if (
    receiptPhase === "succeeded" &&
    isOfferedUpdate(check) &&
    receipts.planId !== check.planId &&
    receipts.install?.targetSemVer !== check.targetSemVer
  ) {
    return null;
  }
  return receiptPhase;
}

function readAutomaticEnabled(marker: StoredFile<string, "state">): boolean {
  try {
    return !existsSync(marker.path);
  } catch {
    return true;
  }
}

function writeAutomaticEnabled(marker: StoredFile<string, "state">, enabled: boolean): void {
  if (enabled) {
    rmSync(marker.path, { force: true });
    return;
  }
  mkdirSync(dirname(marker.path), { recursive: true });
  writeFileSync(marker.path, JSON.stringify(new Date().toISOString()), "utf8");
}

function safeCurrentVersion(config: DesktopHostConfigValue): string | null {
  if (config.lane !== "installed") return null;
  try {
    return resolveHostVersion(config);
  } catch {
    return null;
  }
}

export function createInstalledUpdateReader(options: {
  readonly operator?: RevitOperatorService;
  readonly config?: DesktopHostConfigValue;
  readonly feed?: UpdateFeedConfig;
  readonly fact?: (fact: UpdateFact) => void;
  readonly onShutdownRequested?: () => void;
  readonly isBusyForStop?: () => string | false | Promise<string | false>;
  readonly now?: () => string;
}): UpdateReaderService {
  const config = options.config ?? resolveDesktopHostConfig();
  const now = options.now ?? (() => new Date().toISOString());
  const marker = automaticOffKind.in(config.stateTree());
  const listeners = new Set<(update: Machine["update"]) => void>();
  let applying = false;
  let state: Machine["update"] = {
    check: null,
    status: null,
    phase: null,
    currentVersion: safeCurrentVersion(config),
    planLeg: unreadLeg(),
    statusLeg: unreadLeg(),
    automatic: readAutomaticEnabled(marker),
    applyRefusal: null,
    pausedVersion: null,
  };

  const emit = () => {
    for (const listener of listeners) listener(state);
  };

  const refresh = async (checkFeed = true): Promise<Machine["update"]> => {
    const attemptedAtUtc = now();
    const currentVersion = safeCurrentVersion(config);
    const automatic = readAutomaticEnabled(marker);
    if (config.lane !== "installed" || !options.operator) {
      const changed = state.currentVersion !== currentVersion || state.automatic !== automatic;
      state = {
        ...state,
        currentVersion,
        automatic,
        planLeg: { observedAtUtc: attemptedAtUtc, attemptedAtUtc, error: null },
        statusLeg: { observedAtUtc: attemptedAtUtc, attemptedAtUtc, error: null },
      };
      if (changed) emit();
      return state;
    }

    let status = state.status;
    let statusLeg = state.statusLeg;
    try {
      status = await options.operator.getUpdateStatus({
        productId: PE_TOOLS_PRODUCT_ID,
      });
      statusLeg = { observedAtUtc: now(), attemptedAtUtc, error: null };
    } catch (error) {
      statusLeg = {
        ...statusLeg,
        attemptedAtUtc,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    let check = state.check;
    let planLeg = state.planLeg;
    if (checkFeed) {
      const paths = resolveManifestPaths(config, options.feed);
      if (paths.missing.length === 0) {
        try {
          check = await options.operator.checkUpdate({
            productId: PE_TOOLS_PRODUCT_ID,
            installedDir: paths.installedDir,
            manifestPath: paths.manifestPath,
            signaturePath: paths.signaturePath,
            policyPath: paths.policyPath,
            ...(currentVersion ? { currentVersion } : {}),
          });
          planLeg = { observedAtUtc: now(), attemptedAtUtc, error: null };
        } catch (error) {
          planLeg = {
            ...planLeg,
            attemptedAtUtc,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      } else {
        planLeg = {
          ...planLeg,
          attemptedAtUtc,
          error: `Update feed is not configured: missing ${paths.missing.join(", ")}.`,
        };
      }
    }

    state = {
      ...state,
      check,
      status,
      phase: phaseFromSnapshot(status, applying, check),
      currentVersion,
      planLeg,
      statusLeg,
      automatic,
    };
    emit();
    return state;
  };

  const apply = async (
    planId: string,
    surface: z.infer<typeof updateSurfaceSchema> | "automatic" | "command" = "command",
  ): Promise<UpdaterExecutionOutcome> => {
    if (config.lane !== "installed") {
      throw new Error("Updates only apply to an installed Pe.Tools host.");
    }
    if (!options.operator) {
      throw new Error("The Revit SDK operator client is unavailable for updates.");
    }
    if (updateInProgress(state.phase) || applying) {
      throw new Error("An update is already in progress.");
    }
    const offered = state.check;
    if (!isOfferedUpdate(offered) || offered.planId !== planId) {
      throw new Error("This update plan is no longer current. Check for updates again.");
    }
    const refusal = updatePlanRefusal(offered);
    if (refusal) {
      throw new Error(refusal);
    }
    const paths = resolveManifestPaths(config, options.feed);
    if (paths.missing.length > 0) {
      throw new Error(`Update feed is not configured: missing ${paths.missing.join(", ")}.`);
    }
    if (options.isBusyForStop) {
      const busyReason = await options.isBusyForStop();
      if (busyReason) {
        throw new Error(`Host is busy: ${busyReason}`);
      }
    }
    const launchTargetExecutable = join(
      paths.installedDir,
      productInstallLayout["VersionedApp:host"],
    );
    applying = true;
    state = { ...state, phase: "installing", applyRefusal: null };
    emit();
    try {
      const outcome = await options.operator.applyUpdate({
        productId: PE_TOOLS_PRODUCT_ID,
        installedDir: paths.installedDir,
        manifestPath: paths.manifestPath,
        signaturePath: paths.signaturePath,
        policyPath: paths.policyPath,
        ...(state.currentVersion ? { currentVersion: state.currentVersion } : {}),
        ...(offered.targetSemVer ? { targetVersion: offered.targetSemVer } : {}),
        launchTargetExecutable,
        waitForPid: process.pid,
        detach: true,
        verifySuccessorHealth: true,
      });
      const detachedHandoff = outcome.ok && !outcome.receipts?.install;
      if (detachedHandoff) {
        state = {
          ...state,
          check: outcome,
          phase: "installing",
          applyRefusal: null,
          pausedVersion: null,
        };
        emit();
        options.onShutdownRequested?.();
        return outcome;
      }
      applying = false;
      const nextPhase: UpdateProgressPhase = outcome.ok ? "succeeded" : "failed";
      state = {
        ...state,
        check: outcome,
        phase: nextPhase,
        applyRefusal: outcome.ok ? null : (outcome.message ?? "Update failed."),
        pausedVersion: outcome.ok ? null : offered.targetSemVer,
      };
      emit();
      options.fact?.({
        kind: "settled",
        requestId: planId,
        state: outcome.ok ? "ok" : "failed",
        version: offered.targetSemVer,
        fromVersion: state.currentVersion,
        automatic: surface === "automatic",
      });
      if (outcome.ok) options.onShutdownRequested?.();
      return outcome;
    } catch (error) {
      applying = false;
      const message = error instanceof Error ? error.message : String(error);
      state = {
        ...state,
        phase: "failed",
        applyRefusal: message,
        pausedVersion: offered.targetSemVer,
      };
      emit();
      options.fact?.({
        kind: "settled",
        requestId: planId,
        state: "failed",
        version: offered.targetSemVer,
        fromVersion: state.currentVersion,
        automatic: surface === "automatic",
      });
      throw error;
    }
  };

  const setAutomatic = async (enabled: boolean): Promise<Machine["update"]> => {
    writeAutomaticEnabled(marker, enabled);
    state = { ...state, automatic: enabled };
    emit();
    return state;
  };

  return {
    current: () => state,
    refresh,
    apply,
    setAutomatic,
    observe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    announce: (fact) => options.fact?.(fact),
    stopping: () => {
      state = { ...state, phase: "relaunching" };
      emit();
    },
  };
}

export const makeInstalledUpdateReader = (
  fact?: (fact: UpdateFact) => void,
  onShutdownRequested?: () => void,
  operator?: RevitOperatorService,
  config: DesktopHostConfigValue = resolveDesktopHostConfig(),
) => createInstalledUpdateReader({ operator, config, fact, onShutdownRequested });

const readJson = (request: { readonly json: Effect.Effect<unknown, unknown> }) =>
  request.json.pipe(Effect.catch(() => Effect.succeed(null)));
const json = (data: unknown, status = 200) => Response.jsonUnsafe(data, { status });

export const updateRoutes = Layer.mergeAll(
  HttpRouter.add(...requireHostMount("GET", "/host/update", "Reading").address, (request) =>
    Effect.gen(function* () {
      const reader = yield* UpdateReader;
      const query = new URL(request.url, "http://host").searchParams;
      const current = reader.current();
      const status =
        !query.has("recheck") && current.planLeg.attemptedAtUtc
          ? current
          : yield* Effect.promise(() => reader.refresh());
      return json(status);
    }),
  ),
  HttpRouter.add(...requireHostMount("POST", "/host/update/automatic", "Act").address, (request) =>
    Effect.gen(function* () {
      const enabled = ((yield* readJson(request)) as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== "boolean") return json({ error: "Say enabled: true or false." }, 400);
      const reader = yield* UpdateReader;
      return yield* Effect.tryPromise(() => reader.setAutomatic(enabled)).pipe(
        Effect.map((update) => json(update)),
        Effect.catch((error) => Effect.succeed(json({ error: String(error) }, 409))),
      );
    }),
  ),
  HttpRouter.add(...requireHostMount("POST", "/host/update", "Command").address, (request) =>
    Effect.gen(function* () {
      const body = (yield* readJson(request)) as {
        planId?: unknown;
        surface?: unknown;
      } | null;
      const reader = yield* UpdateReader;
      const planId = typeof body?.planId === "string" && body.planId.trim() ? body.planId : null;
      if (!planId) return json({ error: "An update planId is required." }, 400);
      const surface = updateSurfaceSchema.optional().safeParse(body?.surface);
      if (!surface.success) return json({ error: "Unknown update surface." }, 400);
      return yield* Effect.tryPromise({
        try: () => reader.apply(planId, surface.data ?? "command"),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(
        Effect.map((outcome) =>
          json(
            {
              accepted: outcome.ok,
              status: outcome.ok
                ? outcome.receipts?.install
                  ? "succeeded"
                  : "installing"
                : "failed",
              planId,
              receiptsPath: outcome.receiptsPath ?? null,
              outcome,
              error: outcome.ok ? null : (outcome.message ?? updateFailure(reader.current())),
            },
            outcome.ok ? 202 : 409,
          ),
        ),
        Effect.catch((error) =>
          Effect.succeed(json({ accepted: false, status: "refused", planId, error }, 409)),
        ),
      );
    }),
  ),
);

export const hostUpdateLifecycle = Effect.fn("HostUpdates.lifecycle")(function* (
  telemetry: ReceiptExporter,
  _boundPort: () => number | null,
  shutdown: () => void,
  isBusyForStop?: () => string | false | Promise<string | false>,
) {
  const operator = yield* RevitOperatorClient;
  const reader = createInstalledUpdateReader({
    operator,
    fact: (fact) => recordUpdateFact(telemetry, fact),
    onShutdownRequested: shutdown,
    isBusyForStop,
  });
  return {
    reader,
    recovering: null as { readonly requestId: string } | null,
    requestId: () => null as string | null,
  };
});
