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
import { createUpdateFeed, updateRefusalWords, type UpdatePaths } from "./update-feed.ts";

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

function phaseFromSnapshot(
  snapshot: UpdaterStatusSnapshot | null,
  check: UpdaterExecutionOutcome | null = null,
): UpdateProgressPhase | null {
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
  readonly fact?: (fact: UpdateFact) => void;
  readonly onShutdownRequested?: () => void;
  readonly isBusyForStop?: () => string | false | Promise<string | false>;
  readonly now?: () => string;
}): UpdateReaderService {
  const config = options.config ?? resolveDesktopHostConfig();
  const now = options.now ?? (() => new Date().toISOString());
  const marker = automaticOffKind.in(config.stateTree());
  const installedDir = config.installedRoot ?? config.rootPath;
  const feed = createUpdateFeed(installedDir);
  const listeners = new Set<(update: Machine["update"]) => void>();
  let applying = false;
  let feedTurn: Promise<unknown> = Promise.resolve();
  const withFeed = <T>(use: () => Promise<T>): Promise<T> => {
    const turn = feedTurn.then(use, use);
    feedTurn = turn.catch(() => {});
    return turn;
  };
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

  const readOffer = async (operator: RevitOperatorService) => {
    const paths = await feed.readList();
    const answer = await operator.checkUpdate({
      productId: PE_TOOLS_PRODUCT_ID,
      installedDir,
      ...paths,
      ...(state.currentVersion ? { currentVersion: state.currentVersion } : {}),
    });
    if (!answer.ok && !isOfferedUpdate(answer)) throw new Error(updateRefusalWords(answer));
    return { paths, answer };
  };

  const refresh = async (checkFeed = true): Promise<Machine["update"]> => {
    const attemptedAtUtc = now();
    const currentVersion = safeCurrentVersion(config);
    const automatic = readAutomaticEnabled(marker);
    const operator = options.operator;
    if (config.lane !== "installed" || !operator) {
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
      status = await operator.getUpdateStatus({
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
    if (checkFeed && !applying) {
      state = { ...state, currentVersion, applyRefusal: null };
      try {
        check = await withFeed(async () => {
          const { answer } = await readOffer(operator);
          if (!isOfferedUpdate(answer)) await feed.forgetInstaller();
          else if (answer.ok) await feed.confirmInstaller(answer.targetSemVer);
          return answer;
        });
        planLeg = { observedAtUtc: now(), attemptedAtUtc, error: null };
      } catch (error) {
        check = null;
        planLeg = {
          ...planLeg,
          attemptedAtUtc,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const install = status?.latestReceipts?.install;
    const putBack = isOfferedUpdate(check) && check.targetSemVer === install?.targetSemVer;
    state = {
      ...state,
      check,
      status,
      pausedVersion: install && (!install.succeeded || putBack) ? install.targetSemVer : null,
      phase: applying ? state.phase : phaseFromSnapshot(status, check),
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
    const operator = options.operator;
    if (!operator) {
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
    const refuseWhenBusy = async () => {
      const busyReason = await options.isBusyForStop?.();
      if (busyReason) throw new Error(`Host is busy: ${busyReason}`);
    };
    const before = state.phase;
    applying = true;
    state = { ...state, phase: "checking-blockers", applyRefusal: null };
    emit();
    let paths: UpdatePaths;
    try {
      await refuseWhenBusy();
      paths = await withFeed(async () => {
        const { paths, answer } = await readOffer(operator);
        if (answer.targetSemVer !== offered.targetSemVer)
          throw new Error("A different release is published now. Check for updates again.");
        await feed.fetchInstaller(offered.targetSemVer);
        return paths;
      });
      await refuseWhenBusy();
    } catch (error) {
      applying = false;
      state = {
        ...state,
        phase: before,
        applyRefusal: error instanceof Error ? error.message : String(error),
      };
      emit();
      throw error;
    }
    const launchTargetExecutable = join(installedDir, productInstallLayout["VersionedApp:host"]);
    state = { ...state, phase: "installing" };
    emit();
    try {
      const answer = await operator.applyUpdate({
        productId: PE_TOOLS_PRODUCT_ID,
        installedDir,
        ...paths,
        ...(state.currentVersion ? { currentVersion: state.currentVersion } : {}),
        ...(offered.targetSemVer ? { targetVersion: offered.targetSemVer } : {}),
        launchTargetExecutable,
        waitForPid: process.pid,
        detach: true,
        verifySuccessorHealth: true,
      });
      const outcome = answer.ok ? answer : { ...answer, message: updateRefusalWords(answer) };
      const detachedHandoff = outcome.ok && !outcome.receipts?.install;
      if (detachedHandoff) {
        state = {
          ...state,
          check: outcome,
          phase: "installing",
          applyRefusal: null,
        };
        emit();
        options.onShutdownRequested?.();
        return outcome;
      }
      applying = false;
      const nextPhase: UpdateProgressPhase = outcome.ok ? "succeeded" : "failed";
      state = {
        ...state,
        check: outcome.ok ? outcome : offered,
        phase: nextPhase,
        applyRefusal: outcome.ok ? null : (outcome.message ?? "Update failed."),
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
