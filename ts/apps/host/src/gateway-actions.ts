import {
  canonicalRouteInput,
  packageIdSchema,
  type Command,
  type Consumed,
  type Footprint,
} from "@pe/host-contracts/agent";
import { isViewImage } from "@pe/host-contracts/agent/native-output-read";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { type HostSessionScope } from "@pe/host-contracts/operation-types";
import { RevitFleet, type Dispatched, type HomeRead, type RevitRead } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { type ActionExecution, type AttemptHost } from "@pe/host-internal/action-execution";
import {
  actFor,
  CommandRejected,
  io,
  nativeStep,
  refused,
  StepFailure,
  type CommandContext,
  type CommandExecutor,
  type CommandFleet,
} from "@pe/host-internal/product";
import { projectSettingsHomeId, readSettingTiers } from "@pe/host-internal/settings-files";
import { commands } from "@pe/product-catalog/actions";
import { isTsOnlyOperationKey, tsOnlyOperationSchemas } from "@pe/product-catalog/operations";
import { type Context, Effect, Option, Schema } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { contentHomes, refreshProjectContent } from "./content-roots.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { checkFailure, fleetResolveSession } from "./fleet-helpers.ts";
import { preparedGatewaySchema, stepCheck } from "./gateway-action-contract.ts";
import {
  admitScript,
  consentedRead,
  gatewayTarget,
  operationDefinition,
  requireEligibleCaller,
} from "./gateway-catalog.ts";
import { scriptCallerEvidence } from "./guards.ts";
import { applyHomeEdits, withHomesServices, type HomesServices } from "./home-apply.ts";
import { podFolderConflict, pruneEmptyDirs } from "./installed-pods.ts";
import { validateNativeInput } from "./native-input.ts";
import { projectNativeOutput } from "./native-output.ts";
import { readNativeReceipt, type NativeProcess } from "./native-receipts.ts";
import {
  freezeScript,
  runPodScript,
  scriptMemberFacts,
  scriptNeedsDocument,
} from "./operation-script.ts";
import { sha256Hex, validatePageHtml } from "./page-artifacts.ts";
import {
  activateImportedPackage,
  captureDirectory,
  listPackages,
  productPodsRoots,
  reconcilePackageChanges,
} from "./pod-index.ts";
import { scratchPageDirectory } from "./page-libraries.ts";
import {
  archiveExportKind,
  installArchive,
  preparePodExport,
  readArchive,
  writePodExport,
} from "./pod-transfer.ts";
import { productLocal } from "./product-executors.generated.ts";
import { productPodsRootPath } from "./product-paths.ts";
import {
  bindProjectFolder,
  projectFolderSchema,
  projectHomeOperation,
} from "./project-home-action.ts";

/** The gateway observes availability before invoking a public native action. */
const gatewayNativeLeaves = (key: string): readonly string[] =>
  isTsOnlyOperationKey(key)
    ? []
    : ["host.ops.catalog", ...(key === "scripting.execute" ? ["revit.detail.elements"] : []), key];

/** A host-leaf operation, run on the journal-owned attempt fiber with the journal's services. */
type GatewayLocalContext = {
  receiptId: string;
  settingPath?: string;
  caller: import("@pe/host-contracts/agent").Caller;
};
export type GatewayLocal = (
  key: string,
  input: unknown,
  scope?: HostSessionScope,
  context?: GatewayLocalContext,
) => Effect.Effect<unknown, unknown, AttemptHost>;

/** Generated native metadata is the fallback contract; public semantic implementations are hidden. */
function projectRecoveredStep(
  step: import("@pe/host-contracts/agent").ActionStep,
  dispatched: Dispatched,
): import("@pe/host-contracts/agent").ActionStep {
  const { outcome } = dispatched;
  const { id, key, kind, input, process: proc } = step;
  const base = { id, key, kind, input, ...(proc ? { process: proc } : {}) };
  switch (outcome.kind) {
    case "succeeded":
      return { ...base, state: "succeeded", result: (outcome.result ?? null) as {} | null };
    case "failed":
      return { ...base, state: "failed", error: outcome.message, status: outcome.status };
    case "cancelled":
      return {
        ...base,
        state: "cancelled",
        error: "Cancelled",
        status: 499,
        ...(outcome.notDispatched ? { notDispatched: true } : {}),
      };
    case "refused":
      return {
        ...base,
        state: "failed",
        error: outcome.message,
        status: 409,
        notDispatched: true,
      };
    default:
      return { ...base, state: "unknown", error: outcome.message, status: 503 };
  }
}

export function gatewayExecutor(
  key: string,
  bridge: CommandFleet,
  local: GatewayLocal,
  pictures: import("./captures-route.ts").PictureCaptures,
  options?: {
    readonly config?: DesktopHostConfigValue;
    readonly homeRead?: HomeRead["Service"];
    readonly revitRead?: RevitRead["Service"];
    readonly homesServices?: Context.Context<HomesServices>;
  },
): CommandExecutor {
  const observe = async ({ admission }: CommandContext) => {
    if (
      Object.values(commands).some(
        (command) =>
          "native" in command && (command.native as readonly string[] | undefined)?.includes(key),
      )
    )
      throw refused("This native implementation is owned by its public command");
    if (admission.target.kind === "sdk-session")
      throw refused("Native operations require an exact attachment");
    const target = admission.target;
    const session =
      admission.target.kind === "host" || isTsOnlyOperationKey(key)
        ? undefined
        : // effect-edge: island, phase 5
          await Effect.runPromise(
            fleetResolveSession(
              bridge,
              target.kind === "document"
                ? {
                    documentKey: target.key,
                    bridgeSessionId: target.session,
                    documentFence: "fence" in target ? target.fence : undefined,
                  }
                : { bridgeSessionId: target.kind === "session" ? target.session : undefined },
            ),
          );
    // effect-edge: island, phase 5
    const roster = await Effect.runPromise(bridge.roster);
    const revitRead = options?.revitRead;
    return {
      roster,
      session,
      metadata: await operationDefinition(key, revitRead, session?.sessionId),
    };
  };
  const validateInput = (
    input: unknown,
    metadata: Awaited<ReturnType<typeof operationDefinition>>,
  ) => {
    if (isTsOnlyOperationKey(key)) {
      const contract = tsOnlyOperationSchemas[key];
      if (!("request" in contract)) throw refused("Operation has no request contract");
      Schema.decodeUnknownSync(contract.request, { onExcessProperty: "error" })(input);
    } else {
      if (!("requestSchemaJson" in metadata) || !metadata.requestSchemaJson)
        throw refused("Native request schema unavailable");
      validateNativeInput(key, input, metadata.requestSchemaJson);
    }
  };
  return {
    definition: async (ctx): Promise<Command> => {
      const { metadata } = await observe(ctx);
      return {
        native: gatewayNativeLeaves(key),
        says: metadata.description ?? key,
        needs:
          key === "settings.tiers.write" && ctx.admission.target.kind === "document"
            ? "document"
            : !isTsOnlyOperationKey(key) && metadata.needs === "nothing"
              ? "session"
              : metadata.needs,
        principal: "principal" in metadata ? metadata.principal : undefined,
        effect: "command",
        dirties: [],
        input: z.record(z.string(), z.unknown()),
      };
    },
    prepared: preparedGatewaySchema,
    bind: async (ctx) => {
      const { admission, caller } = ctx;
      const target = admission.target.kind === "document" ? admission.target : undefined;
      const readTarget = consentedRead(caller, key, admission.input, target) ? target : undefined;
      const { roster, session, metadata } = await observe(ctx);
      const consumes: Consumed[] = [];
      const effects: Footprint = [];
      let payload: z.infer<typeof preparedGatewaySchema> = { kind: "host-leaf" };
      let process: NativeProcess | undefined;
      let script: Awaited<ReturnType<typeof freezeScript>>;
      let projectFolder: z.infer<typeof projectFolderSchema> | undefined;
      requireEligibleCaller(metadata, caller, "/actions");
      if (
        (metadata.effect === "Read" || metadata.effect === "TransactRead") &&
        key !== "scripting.execute"
      )
        throw refused("Only catalogued commands enter action admission");
      const expected =
        target &&
        (key === "settings.tiers.write" ||
          (key !== projectHomeOperation && "fence" in target && metadata.needs !== "nothing"))
          ? { kind: "document" as const, key: target.key }
          : gatewayTarget(key, metadata.needs, roster, session?.sessionId, target?.key);
      const actual = admission.target;
      if (expected.kind === "document" && actual.kind === "document") {
        if (expected.key !== actual.key) throw refused("Target does not match operation needs");
      } else if (canonicalRouteInput(expected) !== canonicalRouteInput(actual)) {
        throw refused("Target does not match operation needs");
      }
      validateInput(admission.input, metadata);
      if (session) {
        if (target && !session.document) throw refused("The document has no exact opening fence");
        if (!Number.isFinite(session.processStartUtcUnixMs)) {
          throw refused("Cannot prove the original Revit process incarnation.");
        }
        process = {
          pid: session.processId,
          processStartUtc: new Date(session.processStartUtcUnixMs).toISOString(),
          executable: "Revit.exe",
        };
        consumes.push({
          kind: "incarnation",
          probe: {
            target: session.document
              ? { kind: "document", ...session.document, session: session.sessionId }
              : admission.target,
            process,
          },
          expected: true,
        });
        if (key === projectHomeOperation) {
          // The native fence owns the pointer write, and the pointer alone binds the home (ADR 0064).
          ctx.act();
          try {
            projectFolder = await bindProjectFolder(z.string().parse(admission.input.path));
          } catch (error) {
            throw refused(error instanceof Error ? error.message : String(error));
          }
        }
        if (key === "scripting.execute") {
          script = await freezeScript(admission.input);
          if (script && admission.input.sourceBundle == null) {
            const manifest = script.sourceBundle.files.find((file) => file.path === "pod.json");
            const pod = manifest
              ? (JSON.parse(
                  Buffer.from(manifest.bytesBase64, "base64")
                    .toString("utf8")
                    .replace(/^\uFEFF/, ""),
                ) as { id?: string })
              : null;
            if (!pod?.id) throw refused("The captured script has no exact Pod identity");
            consumes.push(
              ...scriptMemberFacts(pod.id, script.sourceBundle.files, admission.input.sourcePath),
            );
          }
          if (!target) throw refused("Scripts require an exact document target");
          // The run is fenced natively to its target, so its footprint is that document alone.
          effects.push(...admitScript(caller, target, "/actions", !!readTarget));
        } else
          effects.push(
            target
              ? { kind: "document", key: target.key }
              : { kind: "session", session: session.sessionId },
          );
      } else {
        const authored = admission.input;
        switch (key) {
          case "settings.tiers.write": {
            // Host-owned settings use the document pointer, without dispatching a native operation.
            if (authored.tier === "project") ctx.act();
            const home =
              target && options?.homeRead
                ? // effect-edge: island, phase 5
                  await Effect.runPromise(
                    options.homeRead.projectHome(target.key).pipe(
                      Effect.provide(FeedDepsNoopLayer),
                      Effect.orElseSucceed(() => Option.none()),
                    ),
                  )
                : Option.none();
            const pointer = Option.isSome(home) ? home.value.label : undefined;
            const tier = readSettingTiers(String(authored.owner), pointer).find(
              (tier) => tier.tier === authored.tier,
            );
            if (authored.owner === "toolbar" && authored.tier === "project") {
              const homeId = projectSettingsHomeId(pointer);
              if (!homeId || homeId !== authored.expectedHomeId)
                throw refused("Project toolbar settings home changed. Reopen the toolbar menu.");
            }
            if (!tier?.path) throw refused(tier?.notFound ?? "The setting home was not found");
            payload = { kind: "host-leaf", settingPath: tier.path };
            effects.push({ kind: "file", path: tier.path });
            break;
          }
          case "pod.member.write":
          case "pod.member.save":
            effects.push({
              kind: "member",
              pod: String(authored.pod),
              path: String(authored.path),
            });
            if (key === "pod.member.save")
              consumes.push({
                kind: "member",
                probe: { pod: String(authored.pod), path: String(authored.path) },
                expected: String(authored.expectedSha256),
              });
            break;
          case "pod.export": {
            const captured = await preparePodExport(
              {
                pod: String(authored.pod),
                archivePath: String(authored.archivePath),
              },
              { captures: pictures },
            );
            consumes.push({ kind: "catalog", probe: {}, expected: captured.versions });
            payload = {
              kind: "host-leaf",
              export: { bytesBase64: captured.bytesBase64, result: captured.result },
            };
            effects.push({ kind: "file", path: resolve(String(authored.archivePath)) });
            break;
          }
          case "pod.import": {
            const {
              bytes,
              entries,
              id,
              archivePath: path,
            } = await readArchive(String(authored.archivePath));
            consumes.push({
              kind: "file",
              probe: { path },
              expected: createHash("sha256").update(bytes).digest("hex"),
            });
            effects.push(
              ...[...entries.keys()].map((path) => ({
                kind: "member" as const,
                pod: id,
                path,
              })),
            );
            payload = {
              kind: "host-leaf",
              archive: {
                // Commit installs the admitted bytes; a changed or missing source is refused as stale.
                bytesBase64: bytes.toString("base64"),
                locator: path,
                ...(typeof authored.folder === "string" ? { folder: authored.folder } : {}),
              },
            };
            break;
          }
          case "pod.promote": {
            const parsedId = packageIdSchema.safeParse(authored.id);
            if (!parsedId.success) throw refused(`Invalid Pod id '${String(authored.id)}'`);
            const id = parsedId.data;
            const page = String(authored.page);
            const source = (await scratchPageDirectory(page))?.dir;
            if (!source) throw refused("Not a scratch Page slug");
            const captured = await captureDirectory(source);
            if (
              captured.diagnostics.some((issue) => issue.severity === "error") ||
              !captured.members.some((m) => m.path === "index.html")
            )
              throw refused("Page source cannot be captured safely");
            for (const member of captured.members) {
              if (member.path === "index.html")
                validatePageHtml(Buffer.from(member.bytes).toString("utf8"), true);
              const cap = /^captures\/([0-9a-f]{64})\.png$/.exec(member.path);
              if (cap && sha256Hex(member.bytes) !== cap[1])
                throw refused(`Capture '${member.path}' does not hash to its name.`);
            }
            consumes.push({
              kind: "directory",
              probe: { path: source },
              expected: {
                members: captured.members.map(({ path, sha256 }) => ({ path, sha256 })),
                diagnostics: captured.diagnostics,
              },
            });
            const manifest = Buffer.from(
              `${JSON.stringify({ schemaVersion: 2, id, name: authored.name === undefined ? page : String(authored.name), version: "0.1.0", entrypoints: [] }, null, 2)}\n`,
            );
            const files = [
              ...captured.members.map((member) => ({
                path: `pages/${page}/${member.path}`,
                bytesBase64: Buffer.from(member.bytes).toString("base64"),
              })),
              { path: "pod.json", bytesBase64: manifest.toString("base64") },
            ];
            // The promote also removes these scratch files once the Pod holds them.
            effects.push(
              ...captured.members.map((member) => ({
                kind: "file" as const,
                path: join(source, member.path),
              })),
            );
            effects.push(
              ...files.map(({ path }) => ({
                kind: "member" as const,
                pod: id,
                path,
              })),
            );
            payload = {
              kind: "host-leaf",
              promote: {
                id,
                page,
                source,
                files,
                scratch: captured.members.map(({ path, sha256 }) => ({ path, sha256 })),
              },
            };
            break;
          }
          case "host.shell.open":
          // Thread metadata and composition results are host-owned, with no external write.
          case "pointers.point":
          case "pointers.dismiss":
          case "pod.member.compose":
          case "aps.auth.login":
          case "aps.auth.logout":
            break;
          default: {
            // A product's mutating local operation declares the files it writes.
            const declared = Object.hasOwn(productLocal, key)
              ? productLocal[key]?.effects
              : undefined;
            if (!declared) throw refused(`'${key}' has no declared external effect adapter`);
            // `validateInput` decoded `authored` by the request schema the declaration types this by.
            effects.push(
              ...declared(authored).map((path) => ({
                kind: "file" as const,
                path: resolve(path),
              })),
            );
          }
        }
      }
      return {
        consumes,
        effects,
        prepare: async () => {
          if (!process) return payload;
          if (script)
            validateInput({ ...admission.input, sourceBundle: script.sourceBundle }, metadata);
          return {
            kind: "native-leaf",
            process,
            sdkSession: session?.sdkSessionId,
            ...(projectFolder ? { projectFolder } : {}),
            ...(script ? { script } : {}),
          };
        },
      };
    },
    run: (ctx: CommandContext, execution: ActionExecution) =>
      Effect.suspend(() => {
        const { admission, caller } = ctx;
        const prepared = execution.prepared as z.infer<typeof preparedGatewaySchema>;
        const capturedScript = prepared.kind === "native-leaf" ? prepared.script : undefined;
        if (
          key === "scripting.execute" &&
          admission.input.sourcePath != null &&
          !capturedScript?.sourceBundle
        )
          throw refused("Original script has no sealed source bundle");
        const capturedInput = capturedScript
          ? { ...admission.input, sourceBundle: capturedScript.sourceBundle }
          : admission.input;
        const projectFolder = prepared.kind === "native-leaf" ? prepared.projectFolder : undefined;
        const input: Record<string, unknown> = projectFolder
          ? { path: projectFolder.pointer }
          : key === "scripting.execute"
            ? { ...capturedInput, ...scriptCallerEvidence(caller) }
            : capturedInput;
        const step = execution
          .step(
            prepared.kind === "native-leaf" ? "native" : "file",
            key,
            input,
            (requestId): Effect.Effect<unknown, unknown, AttemptHost> => {
              if (prepared.kind === "host-leaf") {
                const { archive, export: exported, promote } = prepared;
                if (promote)
                  return io(() =>
                    executePromote(
                      promote,
                      caller,
                      pictures,
                      options?.config,
                      options?.homesServices,
                    ),
                  );
                if (archive)
                  return io(async () => {
                    const bytes = Buffer.from(archive.bytesBase64, "base64");
                    return installArchive(bytes, archive.locator, archive.folder, {
                      captures: pictures,
                    });
                  });
                if (exported)
                  return io(() => {
                    const captured = exported as Awaited<ReturnType<typeof preparePodExport>>;
                    const tree = options?.config
                      ? options.config.stateTree()
                      : stateTree(dirname(captured.result.archivePath));
                    return writePodExport(
                      captured,
                      archiveExportKind.in(
                        tree.home({
                          root: dirname(captured.result.archivePath),
                          tier: "user",
                        }),
                        basename(captured.result.archivePath),
                      ),
                    );
                  });
                return local(
                  key,
                  input,
                  admission.target.kind === "document"
                    ? {
                        documentKey: admission.target.key,
                        bridgeSessionId: admission.target.session,
                        ...(key === "settings.tiers.write" && input.tier === "project"
                          ? { documentFence: ctx.act().fence }
                          : {}),
                      }
                    : undefined,
                  { receiptId: admission.id, settingPath: prepared.settingPath, caller },
                );
              }
              const target = admission.target;
              const step: Effect.Effect<unknown, unknown, AttemptHost> =
                target.kind === "document"
                  ? key === "scripting.execute"
                    ? runPodScript(
                        bridge as RevitFleet["Service"],
                        { act: ctx.act(), session: target.session },
                        input,
                        requestId,
                      )
                    : nativeStep(
                        bridge,
                        { key: target.key, act: actFor(ctx, key), session: target.session },
                        key,
                        input,
                        requestId,
                      )
                  : target.kind !== "session"
                    ? Effect.fail(refused("Native target required"))
                    : key === "scripting.execute"
                      ? Effect.fail(refused(scriptNeedsDocument))
                      : nativeStep(
                          bridge,
                          { session: target.session, act: null },
                          key,
                          input,
                          requestId,
                        );
              // A capture command (the focused view image) keeps its picture as the read door does, so
              // its result names the capture and never a path on the host's disk.
              return isViewImage(key)
                ? step.pipe(
                    Effect.flatMap((value) =>
                      projectNativeOutput(
                        pictures,
                        key,
                        value,
                        input,
                        { documentKey: target.kind === "document" ? target.key : null },
                        caller,
                      ),
                    ),
                    Effect.mapError((error) => {
                      if (error instanceof StepFailure) return error;
                      const message = error instanceof Error ? error.message : String(error);
                      const status =
                        typeof error === "object" &&
                        error !== null &&
                        "status" in error &&
                        typeof error.status === "number"
                          ? error.status
                          : 500;
                      return new StepFailure(message, status, "failed");
                    }),
                  )
                : step;
            },
            {
              process: prepared.kind === "native-leaf" ? prepared.process : undefined,
              check: stepCheck(key, input),
            },
          )
          .pipe(
            Effect.mapError((error) => {
              if (
                key !== "settings.tiers.write" ||
                !(error instanceof StepFailure) ||
                (error.status !== 409 && error.status !== 422)
              )
                return error;
              // Classify after the step records its undispatched refusal, keeping its status and words.
              const refusal = new CommandRejected(
                error.status === 409 ? { kind: "stale", consumed: [] } : { kind: "invalid" },
                error.status,
              );
              refusal.message = error.message;
              return refusal;
            }),
          );
        if (!projectFolder) return step;
        return Effect.gen(function* () {
          const result = yield* step;
          yield* io(() => refreshProjectContent(projectFolder.pointer));
          return result;
        });
      }),
    recover: async (step: import("@pe/host-contracts/agent").ActionStep, raw: unknown) => {
      const prepared = raw as z.infer<typeof preparedGatewaySchema>;
      if (prepared.kind !== "native-leaf")
        throw Error("This command has no native receipt recovery");
      // effect-edge: island, phase 5
      const dispatched: Dispatched = await Effect.runPromise(
        readNativeReceipt(step.id, prepared.process).pipe(
          Effect.provideService(RevitFleet, bridge as RevitFleet["Service"]),
        ),
      );
      const recoveredStep = projectRecoveredStep(step, dispatched);
      if (recoveredStep.state !== "succeeded") {
        return {
          step: recoveredStep,
          evidence: dispatched.evidence ? { sha256: dispatched.evidence.sha256 } : undefined,
        };
      }
      // The live step's own check decides whether the saved response confirms the requested step.
      try {
        stepCheck(step.key, step.input)(recoveredStep.result);
        return {
          step: recoveredStep,
          evidence: dispatched.evidence ? { sha256: dispatched.evidence.sha256 } : undefined,
        };
      } catch (error) {
        const { result, state: _state, ...intent } = recoveredStep;
        return {
          step: { ...intent, ...checkFailure(error, result) },
          evidence: dispatched.evidence ? { sha256: dispatched.evidence.sha256 } : undefined,
        };
      }
    },
  };
}

async function executePromote(
  promote: NonNullable<
    Extract<z.infer<typeof preparedGatewaySchema>, { kind: "host-leaf" }>["promote"]
  >,
  caller: import("@pe/host-contracts/agent").Caller,
  pictures: import("./captures-route.ts").PictureCaptures,
  config: DesktopHostConfigValue | undefined,
  homesServices: Context.Context<HomesServices> | undefined,
) {
  const podsRoot = productPodsRootPath();
  const everyRoot = productPodsRoots();
  const existing = (await listPackages({ podsRoots: everyRoot })).packages.find(
    (p) => p.id === promote.id,
  );
  if (existing)
    throw new StepFailure(
      `Pod id '${promote.id}' is already installed at '${existing.directory}'.`,
      409,
      "failed",
    );
  const conflict = await podFolderConflict(promote.id, everyRoot);
  if (conflict) throw new StepFailure(`${conflict}.`, 409, "failed");
  const directory = join(podsRoot, promote.id);
  const homeRoot = dirname(podsRoot);
  const sourceHome = contentHomes().find((h) => {
    const away = relative(resolve(h.root), resolve(promote.source));
    return away !== "" && !away.startsWith("..") && !isAbsolute(away);
  }) ?? { tier: "user" as const, root: homeRoot };
  const targetFiles = [...promote.files]
    .sort((a, b) => Number(a.path === "pod.json") - Number(b.path === "pod.json"))
    .map((f) => ({
      path: join(directory, f.path),
      rel: f.path,
      bytes: Buffer.from(f.bytesBase64, "base64"),
    }));
  const scratchFiles = promote.scratch.map((s) => ({
    path: join(promote.source, s.path),
    sha256: s.sha256,
  }));
  const edits = [
    ...targetFiles.map(({ path, bytes }) => ({
      file: { tier: "user" as const, root: homeRoot, path },
      bytes,
      expectedSha256: null,
    })),
    ...scratchFiles.map(({ path, sha256 }) => ({
      file: { tier: sourceHome.tier, root: sourceHome.root, path },
      bytes: null,
      expectedSha256: sha256,
    })),
  ];
  const machine = (config ?? resolveDesktopHostConfig()).stateTree();
  const identity = { requestId: randomUUID(), caller, readOnly: false };
  return withHomesServices(homesServices, machine, homeRoot, async (services) => {
    const applied = await applyHomeEdits(services, edits, identity);
    if (!applied.ok) {
      await pruneEmptyDirs(
        podsRoot,
        targetFiles.map((f) => f.path),
      );
      throw new StepFailure(applied.refused.message, applied.refused.status, "failed");
    }
    await pruneEmptyDirs(
      dirname(promote.source),
      scratchFiles.map((f) => f.path),
    );
    for (const f of targetFiles)
      if (/^captures\/[0-9a-f]{64}\.png$/.test(f.rel)) await pictures.adopt(f.bytes);
    await activateImportedPackage(promote.id, podsRoot);
    await reconcilePackageChanges();
    return {
      id: promote.id,
      folder: promote.id,
      directory,
      key: `page:@${promote.id}/pages/${promote.page}`,
    };
  });
}
