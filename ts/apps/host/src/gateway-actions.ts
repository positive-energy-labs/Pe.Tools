import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import {
  packageIdSchema,
  SETTING_TIERS,
  type Consumed,
  type DocumentActTarget,
  type ExecutionTarget,
  type Footprint,
  type NativeProcess,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { isViewImage } from "@pe/host-contracts/agent/native-output-read";
import { type HostSessionScope } from "@pe/host-contracts/operation-types";
import {
  defineCommand,
  Refused,
  RequestIdentity,
  type Command as CoreCommand,
  type RevitFleet,
  type RevitRead,
  type Writer,
} from "@pe/host-core";
import { LocalOpError } from "@pe/host-internal/local-error";
import {
  productDecode,
  productIO,
  productRefusal,
  productTry,
  stepResult,
} from "@pe/host-internal/product-command";
import { projectSettingsHomeId, readTier } from "@pe/host-internal/settings-files";
import { commands } from "@pe/product-catalog/actions";
import { isTsOnlyOperationKey, tsOnlyOperationSchemas } from "@pe/product-catalog/operations";
import { type Context, Effect, type FileSystem, Layer, type Path, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { contentHomes, refreshProjectContent } from "./content-roots.ts";
import { copyCanStart, seedCopiedSet } from "./decisions-verbs.ts";
import { openProjectFolder } from "./file-homes.ts";
import { lastPersonState } from "./last-person.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { fleetResolveSession, fleetRosterRow } from "./fleet-helpers.ts";
import { stepCheck } from "./gateway-action-contract.ts";
import { admitScript, checkDocumentKind, operationDefinition } from "./gateway-catalog.ts";
import { applyHomeEdits, withHomesServices, type HomesServices } from "./home-apply.ts";
import { podFolderConflict, pruneEmptyDirs } from "./installed-pods.ts";
import { validateNativeInput } from "./native-input.ts";
import { projectNativeOutput } from "./native-output.ts";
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
import { productPodsRootPath } from "./product-paths.ts";
import {
  bindProjectFolder,
  type projectFolderSchema,
  projectHomeOperation,
} from "./project-home-action.ts";

type AttemptHost = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient;
const attemptHostLayer = Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici);

type GatewayLocalContext = {
  receiptId: string;
  settingPath?: string;
};
export type GatewayLocal = (
  key: string,
  input: unknown,
  scope?: HostSessionScope,
  context?: GatewayLocalContext,
) => Effect.Effect<unknown, unknown, AttemptHost | RequestIdentity>;

type PromotedPage = {
  readonly id: string;
  readonly page: string;
  readonly source: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly bytesBase64: string }>;
  readonly scratch: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
};

type PreparedGateway =
  | {
      readonly kind: "host-leaf";
      readonly input: Record<string, unknown>;
      readonly target: ExecutionTarget;
      readonly by: Writer;
      readonly admissionId: string;
      readonly promote?: PromotedPage;
      readonly settingPath?: string;
      readonly projectFolder?: z.infer<typeof projectFolderSchema>;
    }
  | {
      readonly kind: "native-leaf";
      readonly input: Record<string, unknown>;
      readonly target: ExecutionTarget;
      readonly by: Writer;
      readonly admissionId: string;
      readonly sessionId: string;
      readonly act: DocumentActTarget | null;
      readonly stepId: string;
      readonly probeStepId?: string;
      readonly process: NativeProcess;
      readonly projectFolder?: z.infer<typeof projectFolderSchema>;
      readonly script?: {
        readonly sourceBundle: {
          readonly files: ReadonlyArray<{ readonly path: string; readonly bytesBase64: string }>;
        };
        readonly podDirectory?: string;
      };
    };

const mapGatewayError = (key: string, error: unknown): Refused => {
  if (error instanceof Refused) return error;
  if (error instanceof LocalOpError)
    return productRefusal(error.message, "operation.local", error.statusCode ?? 500);
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    const message =
      "message" in error && typeof error.message === "string" ? error.message : String(error);
    const problem =
      key === "settings.tiers.write" && (error.status === 409 || error.status === 422)
        ? error.status === 409
          ? "action.stale"
          : "action.invalid"
        : "problem" in error && typeof error.problem === "string"
          ? error.problem
          : "gateway.failed";
    return new Refused({ problem, status: error.status, message });
  }
  return productRefusal(
    error instanceof Error ? error.message : String(error),
    "gateway.failed",
    500,
  );
};

const fenceOf = (target: Extract<ExecutionTarget, { kind: "document" }>): OpenFence | undefined =>
  "fence" in target ? target.fence : undefined;

const exactAct = (target: ExecutionTarget): Effect.Effect<DocumentActTarget, Refused> =>
  target.kind === "document" && "fence" in target
    ? Effect.succeed({ key: target.key, fence: target.fence })
    : Effect.fail(productRefusal("Select an exact document lifetime", "missing"));

export function gatewayExecutor(
  key: string,
  fleet: RevitFleet["Service"],
  local: GatewayLocal,
  pictures: import("./captures-route.ts").PictureCaptures,
  options?: {
    readonly config?: DesktopHostConfigValue;
    readonly revitRead?: RevitRead["Service"];
    readonly homesServices?: Context.Context<HomesServices>;
  },
): CoreCommand<Record<string, unknown>, PreparedGateway> {
  const seedCopy = (value: unknown) =>
    key === "project.home.answer" && options?.homesServices
      ? seedCopiedSet(value).pipe(
          Effect.provide(options.homesServices),
          Effect.mapError((error) => mapGatewayError(key, error)),
        )
      : Effect.succeed(null);
  const validateInput = (
    input: unknown,
    metadata: Awaited<ReturnType<typeof operationDefinition>>,
  ) => {
    if (isTsOnlyOperationKey(key)) {
      const contract = tsOnlyOperationSchemas[key];
      if (!("request" in contract)) throw productRefusal("Operation has no request contract");
      Schema.decodeUnknownSync(contract.request, { onExcessProperty: "error" })(input);
    } else {
      if (!("requestSchemaJson" in metadata) || !metadata.requestSchemaJson)
        throw productRefusal("Native request schema unavailable");
      validateNativeInput(key, input, metadata.requestSchemaJson);
    }
  };

  return defineCommand<Record<string, unknown>, PreparedGateway>(
    { key },
    {
      bind: (rawInput, ctx) =>
        Effect.gen(function* () {
          if (
            Object.values(commands).some(
              (cmd) =>
                "native" in cmd && (cmd.native as readonly string[] | undefined)?.includes(key),
            )
          )
            return yield* productRefusal(
              "This native implementation is owned by its public command",
            );

          const input = yield* productDecode(z.record(z.string(), z.unknown()), rawInput);
          const actual = ctx.target ?? ({ kind: "host" } as const);
          if (actual.kind === "sdk-session")
            return yield* productRefusal("Native operations require an exact attachment");

          const target = actual.kind === "document" ? actual : undefined;
          const session =
            actual.kind === "host" || isTsOnlyOperationKey(key)
              ? undefined
              : yield* fleetResolveSession(
                  fleet,
                  actual.kind === "document"
                    ? {
                        documentKey: actual.key,
                        bridgeSessionId: actual.session,
                        documentFence: fenceOf(actual),
                      }
                    : { bridgeSessionId: actual.kind === "session" ? actual.session : undefined },
                );
          if (key === projectHomeOperation && actual.kind === "host")
            return {
              prepared: {
                kind: "host-leaf",
                input,
                target: actual,
                by: ctx.by,
                admissionId: ctx.admissionId,
                projectFolder: yield* productIO("project-home.bind", () =>
                  bindProjectFolder(z.string().parse(input.path)),
                ),
              } satisfies PreparedGateway,
              target: actual,
              claims: [],
              consumes: [],
              footprint: [],
            };
          const roster = yield* fleet.roster;
          const metadata = yield* productIO("gateway.catalog", () =>
            operationDefinition(key, ctx.by, options?.revitRead, session?.sessionId),
          );
          if (
            (metadata.effect === "Read" || metadata.effect === "TransactRead") &&
            key !== "scripting.execute"
          )
            return yield* productRefusal("Only catalogued commands enter action admission");

          const documentScoped = metadata.needs !== "nothing";
          const expected = isTsOnlyOperationKey(key)
            ? "host"
            : documentScoped
              ? "document"
              : "session";
          if (
            actual.kind !== expected &&
            !(
              target &&
              (key === "settings.tiers.write" ||
                (key !== projectHomeOperation && "fence" in target && documentScoped))
            )
          )
            return yield* productRefusal("Target does not match operation needs");
          const document = session?.fleetDocument;
          if (document)
            yield* productTry("target.mismatch", () => checkDocumentKind(metadata.needs, document));
          yield* productTry("input.invalid", () => validateInput(input, metadata));
          if (key === "project.home.answer" && input.answer === "copy" && options?.homesServices)
            yield* copyCanStart(document?.projectBinding).pipe(
              Effect.provide(options.homesServices),
              Effect.mapError((error) => mapGatewayError(key, error)),
            );

          const consumes: Consumed[] = [];
          const footprint: Footprint = [];

          if (session) {
            if (target && !session.document)
              return yield* productRefusal("The document has no exact opening fence");
            if (!Number.isFinite(session.processStartUtcUnixMs))
              return yield* productRefusal("Cannot prove the original Revit process incarnation.");
            const process: NativeProcess = {
              pid: session.processId,
              processStartUtc: new Date(session.processStartUtcUnixMs).toISOString(),
              executable: "Revit.exe",
            };
            consumes.push({
              kind: "incarnation",
              probe: {
                target: session.document
                  ? { kind: "document", ...session.document, session: session.sessionId }
                  : actual,
                process,
              },
              expected: true,
            });
            let projectFolder: z.infer<typeof projectFolderSchema> | undefined;
            if (key === projectHomeOperation) {
              yield* exactAct(actual);
              projectFolder = yield* productIO("project-home.bind", () =>
                bindProjectFolder(z.string().parse(input.path)),
              );
            }
            let script: Awaited<ReturnType<typeof freezeScript>>;
            if (key === "scripting.execute") {
              script = yield* productIO("script.freeze", () => freezeScript(input));
              if (script && input.sourceBundle == null) {
                const manifest = script.sourceBundle.files.find((f) => f.path === "pod.json");
                const pod = manifest
                  ? yield* productTry(
                      "script.manifest",
                      () =>
                        JSON.parse(
                          Buffer.from(manifest.bytesBase64, "base64")
                            .toString("utf8")
                            .replace(/^\uFEFF/, ""),
                        ) as { id?: string },
                    )
                  : null;
                if (!pod?.id)
                  return yield* productRefusal("The captured script has no exact Pod identity");
                consumes.push(
                  ...scriptMemberFacts(pod.id, script.sourceBundle.files, input.sourcePath),
                );
              }
              if (!target) return yield* productRefusal("Scripts require an exact document target");
              footprint.push(
                ...(yield* productTry("script.admit", () =>
                  admitScript(ctx.by.caller, target, "/actions"),
                )),
              );
              if (script) {
                yield* productTry("input.invalid", () =>
                  validateInput(
                    {
                      ...input,
                      sourceBundle: script!.sourceBundle,
                      ...(script!.podDirectory ? { podDirectory: script!.podDirectory } : {}),
                    },
                    metadata,
                  ),
                );
              }
            } else {
              footprint.push(
                target
                  ? { kind: "document", key: target.key }
                  : { kind: "session", session: session.sessionId },
              );
            }
            return {
              prepared: {
                kind: "native-leaf",
                input,
                target: actual,
                by: ctx.by,
                admissionId: ctx.admissionId,
                sessionId: session.sessionId,
                act: session.document ?? null,
                stepId: randomUUID(),
                ...(key === "scripting.execute" ? { probeStepId: randomUUID() } : {}),
                process,
                ...(projectFolder ? { projectFolder } : {}),
                ...(script ? { script } : {}),
              } satisfies PreparedGateway,
              target: actual,
              claims: [],
              consumes,
              footprint,
            };
          }

          let settingPath: string | undefined;
          let promote: PromotedPage | undefined;
          switch (key) {
            case "settings.tiers.write": {
              let pointer: string | null | undefined;
              if (input.tier === "project") {
                const act = yield* exactAct(actual);
                const doc = fleetRosterRow(roster, act.key, act.fence, target?.session);
                if (!doc)
                  return yield* productRefusal("The project opening is missing or ambiguous.");
                pointer = doc.projectHome;
              }
              const selected = SETTING_TIERS.find((name) => name === input.tier);
              if (!selected) return yield* productRefusal("Unknown settings tier.");
              const tier = readTier(selected, String(input.owner), pointer);
              if (input.owner === "toolbar" && input.tier === "project") {
                const homeId = projectSettingsHomeId(pointer);
                if (!homeId || homeId !== input.expectedHomeId)
                  return yield* productRefusal(
                    "Project toolbar settings home changed. Reopen the toolbar menu.",
                  );
              }
              if (!tier.path)
                return yield* productRefusal(tier.notFound ?? "The setting home was not found");
              settingPath = tier.path;
              footprint.push({ kind: "file", path: tier.path });
              break;
            }
            case "pod.member.write":
            case "pod.member.save":
              footprint.push({ kind: "member", pod: String(input.pod), path: String(input.path) });
              if (key === "pod.member.save")
                consumes.push({
                  kind: "member",
                  probe: { pod: String(input.pod), path: String(input.path) },
                  expected: String(input.expectedSha256),
                });
              break;
            case "pod.promote": {
              const parsedId = packageIdSchema.safeParse(input.id);
              if (!parsedId.success)
                return yield* productRefusal(`Invalid Pod id '${String(input.id)}'`);
              const id = parsedId.data;
              const page = String(input.page);
              const source = (yield* productIO("pod.promote", () => scratchPageDirectory(page)))
                ?.dir;
              if (!source) return yield* productRefusal("Not a scratch Page slug");
              const captured = yield* productIO("pod.promote", () => captureDirectory(source));
              if (
                captured.diagnostics.some((issue) => issue.severity === "error") ||
                !captured.members.some((m) => m.path === "index.html")
              )
                return yield* productRefusal("Page source cannot be captured safely");
              yield* productTry("pod.promote", () => {
                for (const member of captured.members) {
                  if (member.path === "index.html")
                    validatePageHtml(Buffer.from(member.bytes).toString("utf8"), true);
                  const cap = /^captures\/([0-9a-f]{64})\.png$/.exec(member.path);
                  if (cap && sha256Hex(member.bytes) !== cap[1])
                    throw productRefusal(`Capture '${member.path}' does not hash to its name.`);
                }
              });
              consumes.push({
                kind: "directory",
                probe: { path: source },
                expected: {
                  members: captured.members.map(({ path, sha256 }) => ({ path, sha256 })),
                  diagnostics: captured.diagnostics,
                },
              });
              const manifest = Buffer.from(
                `${JSON.stringify({ schemaVersion: 2, id, name: input.name === undefined ? page : String(input.name), version: "0.1.0", entrypoints: [] }, null, 2)}\n`,
              );
              const files = [
                ...captured.members.map((member) => ({
                  path: `pages/${page}/${member.path}`,
                  bytesBase64: Buffer.from(member.bytes).toString("base64"),
                })),
                { path: "pod.json", bytesBase64: manifest.toString("base64") },
              ];
              footprint.push(
                ...captured.members.map((m) => ({
                  kind: "file" as const,
                  path: join(source, m.path),
                })),
                ...files.map(({ path }) => ({ kind: "member" as const, pod: id, path })),
              );
              promote = {
                id,
                page,
                source,
                files,
                scratch: captured.members.map(({ path, sha256 }) => ({ path, sha256 })),
              };
              break;
            }
            case "host.shell.open":
            case "pointers.point":
            case "pointers.dismiss":
              break;
            default:
              return yield* productRefusal(`'${key}' has no declared external effect adapter`);
          }
          return {
            prepared: {
              kind: "host-leaf",
              input,
              target: actual,
              by: ctx.by,
              admissionId: ctx.admissionId,
              ...(settingPath ? { settingPath } : {}),
              ...(promote ? { promote } : {}),
            } satisfies PreparedGateway,
            target: actual,
            claims: [],
            consumes,
            footprint,
          };
        }),

      run: (prepared, step) =>
        Effect.gen(function* () {
          if (prepared.kind === "host-leaf") {
            if (prepared.promote) {
              const result = yield* productIO("pod.promote", () =>
                executePromote(
                  prepared.promote!,
                  prepared.by.caller,
                  pictures,
                  options?.config,
                  options?.homesServices,
                ),
              );
              return { result };
            }
            if (prepared.projectFolder) {
              const { pointer } = prepared.projectFolder;
              const config = options?.config;
              if (!config)
                return yield* productRefusal("This host keeps no opened project folders");
              return {
                result: yield* productTry("project-home.open", () =>
                  openProjectFolder(lastPersonState(config), pointer),
                ),
              };
            }
            const scope: HostSessionScope | undefined =
              prepared.target.kind === "document"
                ? {
                    documentKey: prepared.target.key,
                    bridgeSessionId: prepared.target.session,
                    ...(key === "settings.tiers.write" &&
                    prepared.input.tier === "project" &&
                    fenceOf(prepared.target)
                      ? { documentFence: fenceOf(prepared.target) }
                      : {}),
                  }
                : undefined;
            const result = yield* local(key, prepared.input, scope, {
              receiptId: prepared.admissionId,
              settingPath: prepared.settingPath,
            }).pipe(
              Effect.provide(attemptHostLayer),
              Effect.provideService(RequestIdentity, prepared.by),
              Effect.mapError((error) => mapGatewayError(key, error)),
            );
            return { result };
          }

          if (
            key === "scripting.execute" &&
            prepared.input.sourcePath != null &&
            !prepared.script?.sourceBundle
          )
            return yield* productRefusal("Original script has no sealed source bundle");
          const capturedInput = prepared.script
            ? {
                ...prepared.input,
                sourceBundle: prepared.script.sourceBundle,
                ...(prepared.script.podDirectory
                  ? { podDirectory: prepared.script.podDirectory }
                  : {}),
              }
            : prepared.input;
          const body: Record<string, unknown> = prepared.projectFolder
            ? { path: prepared.projectFolder.pointer }
            : key === "scripting.execute"
              ? { ...capturedInput, suppressDialogs: prepared.by.caller.kind !== "human" }
              : capturedInput;

          let value: unknown;
          if (prepared.target.kind === "document") {
            if (key === "scripting.execute") {
              const act = yield* exactAct(prepared.target);
              value = yield* runPodScript(
                step,
                { act, sessionId: prepared.sessionId },
                body,
                prepared.stepId,
                prepared.probeStepId,
              );
            } else {
              value = yield* step
                .native({
                  key,
                  sessionId: prepared.sessionId,
                  target: prepared.act,
                  body,
                  requestId: prepared.stepId,
                })
                .pipe(Effect.flatMap(stepResult));
            }
          } else if (prepared.target.kind === "session") {
            if (key === "scripting.execute") return yield* productRefusal(scriptNeedsDocument);
            value = yield* step
              .native({
                key,
                sessionId: prepared.sessionId,
                target: null,
                body,
                requestId: prepared.stepId,
              })
              .pipe(Effect.flatMap(stepResult));
          } else {
            return yield* productRefusal("Native target required");
          }

          yield* productTry("step.check", () => stepCheck(key, body)(value));
          const seeded = yield* seedCopy(value);

          let result = seeded ? { ...(value as object), seeded } : value;
          if (isViewImage(key)) {
            result = yield* projectNativeOutput(
              pictures,
              key,
              value,
              body,
              { documentKey: prepared.target.kind === "document" ? prepared.target.key : null },
              prepared.by.caller,
            ).pipe(
              Effect.provide(attemptHostLayer),
              Effect.mapError((error) => mapGatewayError(key, error)),
            );
          }
          if (prepared.projectFolder)
            yield* productIO("project-home.refresh", () =>
              refreshProjectContent(prepared.projectFolder!.pointer),
            );
          return { result };
        }),

      recover: (prepared, recovery) =>
        Effect.gen(function* () {
          if (prepared.kind !== "native-leaf")
            return yield* productRefusal("This command has no native receipt recovery");
          const finalStep = yield* recovery.opState(prepared.sessionId, prepared.stepId).pipe(
            Effect.catchIf(
              (err) => err.problem === "step.not-found" && prepared.probeStepId !== undefined,
              () => Effect.succeed(null),
            ),
          );
          if (finalStep === null) {
            const probe = yield* recovery.opState(prepared.sessionId, prepared.probeStepId!);
            yield* stepResult({ ...probe, stepId: prepared.probeStepId! });
            return yield* productRefusal(
              "The model-probe step settled, but scripting.execute was not dispatched; retry the action.",
              "step.incomplete",
              409,
            );
          }
          const value = yield* stepResult({ ...finalStep, stepId: prepared.stepId });
          yield* productTry("step.check", () => stepCheck(key, prepared.input)(value));
          const seeded = yield* seedCopy(value);
          return { result: seeded ? { ...(value as object), seeded } : value };
        }),
    },
  );
}

async function executePromote(
  promote: PromotedPage,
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
    throw productRefusal(
      `Pod id '${promote.id}' is already installed at '${existing.directory}'.`,
      "pod.promote.exists",
      409,
    );
  const conflict = await podFolderConflict(promote.id, everyRoot);
  if (conflict) throw productRefusal(`${conflict}.`, "pod.promote.conflict", 409);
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
      throw applied.refused;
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
