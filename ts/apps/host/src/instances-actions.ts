import {
  instancesLaunchSchema,
  instancesStartSchema,
  nativeProcessSchema,
  sdkSessionSelectionSchema,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type NativeProcess,
  type SdkSessionSelection,
} from "@pe/host-contracts/agent";
import { isCloudSource, type InstancesLaunch } from "./acquisition.ts";

import { sessionMayBeLive } from "@pe/host-contracts/pe-api";
import {
  docCloseArgv,
  docListArgv,
  docOpenArgv,
  docSaveArgv,
  sessionDialogsArgv,
  sessionHrArgv,
  sessionListArgv,
  sessionResetArgv,
  sessionStartArgv,
  sessionStopArgv,
  type ControlledObservation,
  type DocListResult,
  type Envelope,
  type Resolved,
  type SessionDialogsResult,
  type SessionDocument,
  type SessionListResult,
  type SessionObservation,
  type SessionStartResult,
} from "@pe/host-contracts/pe-revit-contract";
import {
  defineCommand,
  Refused,
  type BindContext,
  type Bound,
  type Command as CoreCommand,
  type StepRecovery,
  type StepRunner,
} from "@pe/host-core";
import {
  productIO,
  productRefusal,
  productTry,
  stepResult,
} from "@pe/host-internal/product-command";
import { commands } from "@pe/product-catalog/actions";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  acquisitionRoot,
  acquisitionSessionId,
  foldAcquisitions,
  heldProcess,
  planAcquisition,
  sameDocumentAct,
  unindependent,
  type Acquisition,
  type AcquisitionIntent,
} from "./acquisition.ts";
import type { CloudVersionDownloader } from "./cloud-version.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import {
  guardDiscard,
  guards,
  guardSave,
  HeldActionError,
  type GuardedDocument,
} from "./guards.ts";
import {
  SDK_REQUEST_ID as REQUEST_ID,
  sdkEnvelope as sdkEnvelopeEffect,
  type SdkCliLaunchConfig,
} from "./local/index.ts";
import {
  cliStamp,
  hostMachineFace,
  readMachineSession,
  receiptProcessOf,
  type AttachmentRead,
} from "./machine.ts";
import { worksharingHint } from "./pea-source.ts";
import { resolveHomeRecent } from "./revit-home.ts";
import { documentCensus } from "./sdk-document-identity.ts";
import { resolveStartProject } from "./session-route.ts";

/**
 * The SDK's `--unsynced` answer for one open: a cloud source open has no default and must say,
 * and the launch keeps this machine's unsynced work; the SDK refuses the flag on any other open
 * ("unsynced belongs to a cloud open"). A `recent:` title the SDK resolves to a cloud model
 * refuses `doc.unsynced-required`; name its `cld://` identity instead.
 */
const launchUnsynced = (
  launch: Pick<InstancesLaunch, "source" | "template" | "reload">,
): "keep" | undefined =>
  !launch.template && !launch.reload && isCloudSource(launch.source) ? "keep" : undefined;

export type InstancesActionDependencies = {
  /** Immutable desktop host configuration (replaces deleted `host-ownership.ts` globals). */
  config?: DesktopHostConfigValue;
  /** Where Pea's copies go; the product's pea-work folder by default. */
  peaWork?: string;
  downloadVersion?: CloudVersionDownloader;
};

const sdkRead = <T, R = unknown>(
  config: SdkCliLaunchConfig,
  args: readonly string[],
  limit: "2 minutes" | "15 minutes" = "15 minutes",
) =>
  sdkEnvelopeEffect<T, R>(config, args, limit).pipe(
    Effect.mapError((error) => productRefusal(error.message, "sdk.read", 503)),
  );

const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string() });
const namedSession = z.object({
  id: z.string(),
  receipt: z.object({ payload: z.string(), receiptPath: z.string() }),
});
const sdkAdoption = z.object({
  resolved: processIdentity.extend({ id: z.string().nullish() }),
  result: z.object({
    id: z.string(),
    session: namedSession.extend({
      case: z.literal("controlled-active"),
      process: processIdentity,
    }),
  }),
});

function checkSdkAdoption(
  expected: z.infer<typeof processIdentity> | undefined,
  response: unknown,
) {
  const answer = sdkAdoption.safeParse(response).data;
  if (!expected || !answer)
    throw productRefusal("SDK adoption did not attest the original process");
  const { resolved, result } = answer;
  const { id, process, receipt } = result.session;
  if (
    [resolved, process].some(
      (row) => row.pid !== expected.pid || row.processStartUtc !== expected.processStartUtc,
    ) ||
    resolved.id !== id ||
    result.id !== id ||
    receipt.payload === "unrecognised" ||
    receipt.receiptPath === "absent"
  )
    throw productRefusal(
      "SDK adoption did not return the original process and a controlled receipt",
    );
}

type AllocatedDocument = {
  readonly files: readonly string[];
  readonly baseline: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  } | null;
};

/** Dispatch one `pe-revit-cli` step through `ActionJournal` (persisted request-ID recovery & cancel). */
const runSdkStep = <T = unknown>(
  step: StepRunner,
  key: string,
  input: {
    readonly argv: readonly string[];
    readonly limit?: "2 minutes" | "15 minutes";
    readonly expectSession?: string;
    readonly keepEnvelope?: boolean;
    readonly document?: DocumentActTarget;
    readonly process?: { readonly pid: number; readonly processStartUtc: string };
    readonly acquisition?: AcquisitionIntent;
    readonly acquisitionFiles?: readonly string[];
    readonly acquisitionBaseline?: AllocatedDocument["baseline"];
    readonly artifactOf?: string;
  },
  requestId?: string,
): Effect.Effect<T, Refused> =>
  step.contributed({ kind: "pe-revit-cli", key, input, requestId }).pipe(
    Effect.flatMap(stepResult),
    Effect.map((v) => v as T),
  );

const recoverControlStep = (
  p: { readonly stepId: string; readonly adoptStepId?: string },
  recovery: StepRecovery,
) =>
  Effect.gen(function* () {
    const finalStep = yield* recovery.contributedOpState("pe-revit-cli", p.stepId).pipe(
      Effect.catchIf(
        (err) => err.problem === "step.not-found" && p.adoptStepId !== undefined,
        () => Effect.succeed(null),
      ),
    );
    if (finalStep === null) {
      // Main control step was never dispatched because `${key}.adopt` went unknown;
      // settle the persisted adopt step so the action never stays parked forever.
      const adopt = yield* recovery.contributedOpState("pe-revit-cli", p.adoptStepId!);
      yield* stepResult({ ...adopt, stepId: p.adoptStepId! });
      return yield* productRefusal(
        "The adoption step settled, but the control step was not dispatched; retry the action.",
        "step.incomplete",
        409,
      );
    }
    const result = yield* stepResult({ ...finalStep, stepId: p.stepId });
    return { result };
  });

const attachSaveProvenance = (
  result: unknown,
  artifactOf: string,
  artifact: { readonly path: string; readonly sha256: string; readonly bytes: number },
) => ({
  ...(result !== null && typeof result === "object" && !Array.isArray(result)
    ? result
    : { value: result }),
  acquisitionProvenance: { artifactOf, artifact },
});

type Incarnation = {
  selection: SdkSessionSelection;
  process: { pid: number; processStartUtc: string; executable: string };
};
const lifecycleTargetSchema = z.strictObject({
  selection: sdkSessionSelectionSchema,
  expectSession: z.string().nullable(),
  process: nativeProcessSchema,
});
type Target = z.infer<typeof lifecycleTargetSchema>;

async function hashFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

/** One recorded file step: saved bytes to a reserved path, never over a file, then its hash. */
async function copyReserved({
  from,
  to,
  expectedSha256,
}: {
  from: string;
  to: string;
  expectedSha256?: string;
}) {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, `${to}.part`, constants.COPYFILE_EXCL);
  await rename(`${to}.part`, to);
  const copied = await hashFile(to);
  if (expectedSha256 && copied.sha256 !== expectedSha256)
    throw Error("The copied source differs from its admitted bytes");
  return copied;
}

/** Remove one recorded temporary file of an acquisition inside its exclusive root. */
async function removeReserved(root: string, path: string) {
  const inside = relative(resolve(root), resolve(path));
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    throw productRefusal(`${path} is outside its acquisition root`);
  for (let at = resolve(path); ; at = dirname(at)) {
    const stat = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (stat && (stat.isSymbolicLink() || (at === resolve(path) && !stat.isFile())))
      throw productRefusal(`${at} is not the plain file or folder the acquisition recorded`);
    if (!stat && at === resolve(path)) return { removed: false };
    if (at === resolve(root)) break;
  }
  await rm(path);
  return { removed: true };
}

/** Only empty directories may go: unrecorded files and links stay visible in the receipt. */
async function removeEmptyAcquisitionRoot(peaWork: string, root: string): Promise<string[]> {
  const inside = relative(resolve(peaWork), resolve(root));
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) return [root];
  for (let at = resolve(root); ; at = dirname(at)) {
    const stat = await lstat(at).catch(() => null);
    if (stat?.isSymbolicLink()) return [root];
    if (at === resolve(peaWork)) break;
  }
  const kept: string[] = [];
  async function prune(path: string): Promise<void> {
    const before = kept.length;
    try {
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!stat) return;
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        kept.push(path);
        return;
      }
      for (const name of await readdir(path)) await prune(join(path, name));
      await rmdir(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (kept.length === before) kept.push(path);
    }
  }
  await prune(root);
  return kept;
}

/** Create the one folder a handover saves into, inside its exclusive acquisition root. */
async function reserveFolder(root: string, folder: string) {
  const inside = relative(resolve(root), resolve(folder));
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    throw productRefusal(`${folder} is outside its acquisition root`);
  for (let at = resolve(folder); ; at = dirname(at)) {
    const stat = await lstat(at).catch(() => null);
    if (stat?.isSymbolicLink())
      throw productRefusal(`${at} is a link, not the folder the acquisition planned`);
    if (at === resolve(root)) break;
  }
  return { created: (await mkdir(folder, { recursive: true })) ?? null };
}

type RunningRow = Extract<SessionObservation, { case: "controlled-active" | "observed-active" }>;

function sessionReceiptPath(session: ControlledObservation) {
  const receipt = "receipt" in session ? session.receipt : undefined;
  if (
    !receipt ||
    receipt.payload === "unrecognised" ||
    !receipt.receiptPath ||
    receipt.receiptPath === "absent"
  )
    throw productRefusal("The SDK did not attest a recognized session receipt.");
  return receipt.receiptPath;
}

const readTarget = Effect.fn("Instances.readTarget")(function* (
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection | null,
  expected: Pick<Target["process"], "pid" | "processStartUtc"> | undefined,
): Effect.fn.Return<Target | null, Refused> {
  const envelope = yield* sdkRead<SessionListResult>(config, sessionListArgv(selection ?? {}));
  const observed = envelope.diagnostics.length ? [] : envelope.result.sessions;
  if (observed.some((row) => row.case === "unrecognised"))
    return yield* productRefusal("The SDK session census contains an unrecognized row.");
  const rows = observed.filter(
    (row): row is RunningRow =>
      (row.case === "controlled-active" || row.case === "observed-active") &&
      (!expected ||
        (row.process.pid === expected.pid &&
          row.process.processStartUtc === expected.processStartUtc)),
  );
  if (selection === null && rows.length === 0 && !envelope.diagnostics.length) return null;
  if (rows.length !== 1 || envelope.diagnostics.length)
    return yield* productRefusal(
      expected
        ? "The supplied session incarnation is not the one the SDK records"
        : "The selection does not name exactly one running session",
    );
  const row = rows[0]!;
  const process = yield* productTry("sdk.process", () => nativeProcessSchema.parse(row.process));
  if (row.case === "observed-active")
    return { process, selection: { pid: row.process.pid }, expectSession: null };
  if (selection && "id" in selection && row.id !== selection.id)
    return yield* productRefusal(
      "The supplied session name does not match the SDK process receipt",
    );
  return {
    process,
    selection: selection ?? { id: row.id },
    expectSession: yield* productTry("sdk.receipt", () => sessionReceiptPath(row)),
  };
});

/** The SDK documents of exactly one process incarnation; any other answer refuses. */
const listDocuments = Effect.fn("Instances.listDocuments")(function* (
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection,
  process: { pid: number; processStartUtc: string },
) {
  const envelope = yield* sdkRead<
    DocListResult & {
      documents: readonly (DocListResult["documents"][number] & Pick<GuardedDocument, "key">)[];
    },
    Resolved | null
  >(config, docListArgv(selection));
  if (
    envelope.exitCode !== 0 ||
    envelope.result.state !== "ok" ||
    envelope.resolved?.pid !== process.pid ||
    envelope.resolved.processStartUtc !== process.processStartUtc
  )
    return yield* productRefusal("The SDK cannot list the documents of the original process");
  return envelope.result.documents.map((doc) => ({ ...doc, stamp: cliStamp.parse(doc.stamp) }));
});

const stopCensus = sessionListArgv({ all: true });

function processGone(
  envelope: Pick<Envelope<SessionListResult>, "exitCode" | "diagnostics" | "result">,
  expected: Incarnation["process"],
) {
  const { result } = envelope;
  return (
    envelope.exitCode === 0 &&
    envelope.diagnostics.length === 0 &&
    result?.processReadErrors?.length === 0 &&
    result.unreadableReceipts?.length === 0 &&
    Array.isArray(result.sessions) &&
    result.sessions.every((row) => {
      if (
        !sessionMayBeLive(row) ||
        (row.case === "controlled-pending" && row.attempt.attempt === "awaiting-launch")
      )
        return true;
      const process = receiptProcessOf(row);
      return (
        process !== null &&
        (process.pid !== expected.pid || process.processStartUtc !== expected.processStartUtc)
      );
    })
  );
}

const actsOn = (act: DocumentActTarget) => (doc: Parameters<typeof sameDocumentAct>[1]) =>
  sameDocumentAct(act, doc);

/** Resolve an act fleet-wide, then assert the selected process and the admitted fence. */
function assertLifecycleAct(
  roster: readonly AttachmentRead[],
  process: Pick<Target["process"], "pid" | "processStartUtc">,
  act: DocumentActTarget,
) {
  const matches = roster.flatMap((socket) =>
    (socket.documents ?? []).filter((row) => row.key === act.key).map((row) => ({ socket, row })),
  );
  if (matches.length > 1) throw productRefusal("Several open documents hold this key", "ambiguous");
  const match = matches[0];
  if (
    !match ||
    match.socket.pid !== process.pid ||
    match.socket.processStartUtcUnixMs !== Date.parse(process.processStartUtc) ||
    match.row.openId !== act.fence.openId ||
    !actsOn(act)(match.row)
  )
    throw productRefusal(
      "The document key or open fence changed since this act was admitted",
      "stale-fence",
    );
}

/** Desktop `verifyDocumentFence` wired into `makeRevitLaunchStep` adjacent to `pe-revit` spawn. */
export const verifyDesktopDocumentFence = (
  proc: { readonly pid: number; readonly processStartUtc: string },
  document: DocumentActTarget,
): Effect.Effect<void, { readonly message: string }> =>
  Effect.tryPromise({
    try: async () => assertLifecycleAct(await hostMachineFace.roster(), proc, document),
    catch: (error) => ({ message: error instanceof Error ? error.message : String(error) }),
  });

/** One complete census provides both resource aliases. */
const observeLifecycle = Effect.fn("Instances.observeLifecycle")(function* (
  config: SdkCliLaunchConfig,
  ctx: BindContext,
  selection?: SdkSessionSelection,
  expected?: Incarnation["process"],
  document?: DocumentActTarget,
) {
  const target = selection ? yield* readTarget(config, selection, expected) : null;
  const footprint: Footprint = [];
  const consumes: Consumed[] = [];
  let listed: readonly SessionDocument[] | undefined;
  if (target) {
    const census = yield* productIO("lifecycle.ungranted-documents", () =>
      readMachineSession(target.process),
    );
    if (
      !census.documents ||
      census.documents.some((doc) => !doc.openId) ||
      new Set(census.documents.map((doc) => doc.openId)).size !== census.documents.length
    )
      return yield* productRefusal(
        "The SDK has an incomplete document identity census",
        "lifecycle.ungranted-documents",
      );
    const attached = census.attachment;
    const affected = census.documents.filter(
      (doc) => !document || doc.openId === document.fence.openId,
    );
    if (document) {
      yield* productTry("stale-fence", () =>
        assertLifecycleAct(census.roster, target.process, document),
      );
      if (!affected.length)
        return yield* productRefusal("The document is absent from the SDK's census", "stale-fence");
    }
    if (
      attached &&
      (census.documents.length !== attached.documents?.length ||
        census.documents.some(
          (doc) =>
            attached.documents?.filter((candidate) => candidate.openId === doc.openId).length !== 1,
        ))
    )
      return yield* productRefusal(
        "The SDK has no complete lifecycle footprint census",
        "lifecycle.ungranted-documents",
      );
    const session = attached?.session ?? `${target.process.pid}:${target.process.processStartUtc}`;
    for (const alias of new Set([
      session,
      `${target.process.pid}:${target.process.processStartUtc}`,
    ]))
      footprint.push({ kind: "session", session: alias });
    footprint.push(
      ...(attached?.documents ?? [])
        .filter((doc) => !document || actsOn(document)(doc))
        .flatMap((doc) => (doc.key ? [{ kind: "document" as const, key: doc.key }] : [])),
    );
    consumes.push({
      kind: "incarnation",
      probe: { target: ctx.target ?? { kind: "host" }, process: target.process },
      expected: true,
    });
    if (!document) {
      const expectedCensus = yield* productTry("lifecycle.ungranted-documents", () =>
        documentCensus(attached?.documents ?? census.documents),
      );
      consumes.push({
        kind: "census",
        probe: { session, process: target.process },
        expected: expectedCensus,
      });
    }
    if (document && selection) {
      listed = yield* listDocuments(config, selection, target.process);
      if (!listed.some((doc) => doc.openId === document.fence.openId))
        return yield* productRefusal(
          "The SDK document lifetime is not open in the original process",
        );
    }
  }
  return { target, footprint, consumes, listed };
});

type ControlPrepared<I = unknown> = {
  readonly target: Target;
  readonly input: I;
  readonly stepId: string;
  readonly adoptStepId?: string;
  readonly artifactOf?: string;
};

const heldBound = <P>(target: BindContext["target"], err: HeldActionError): Bound<P> => ({
  prepared: undefined as P,
  claims: [],
  consumes: [],
  footprint: [],
  target,
  held: { kind: err.heldKind, message: err.message },
});

/**
 * `guard` sees the documents the verb closes or saves, before anything is admitted or dispatched:
 * a held act returns `Bound.held` at once (ADR 0038 / ADR 0052).
 */
const bindControl = <I>(
  config: SdkCliLaunchConfig,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  document: DocumentActTarget | undefined,
  guard: (documents: readonly GuardedDocument[]) => void,
): Effect.Effect<Bound<ControlPrepared<I>>, Refused> =>
  Effect.gen(function* () {
    const { target, footprint, consumes, listed } = yield* observeLifecycle(
      config,
      ctx,
      session.selection,
      session.process,
      document,
    );
    if (!target) return yield* productRefusal("The original SDK process is unavailable");
    if (guards(ctx.by.caller)) {
      const rawDocs: readonly (GuardedDocument & { readonly openId?: string | null })[] =
        listed ??
        (yield* listDocuments(config, session.selection, target.process).pipe(
          Effect.orElseSucceed((): GuardedDocument[] => [{}]),
        ));
      const matched = rawDocs.filter((doc) => !document || doc.openId === document.fence.openId);
      // Fail closed: if a named document is absent from the census, treat its state as unknown.
      const docs: GuardedDocument[] = document && matched.length === 0 ? [{}] : matched;
      try {
        guard(docs);
      } catch (error) {
        if (error instanceof HeldActionError)
          return heldBound<ControlPrepared<I>>(ctx.target, error);
        return yield* error instanceof Refused
          ? error
          : productRefusal(error instanceof Error ? error.message : String(error));
      }
    }
    return {
      prepared: {
        target,
        input,
        stepId: randomUUID(),
        ...(target.expectSession === null ? { adoptStepId: randomUUID() } : {}),
      },
      target: ctx.target,
      claims: [],
      consumes,
      footprint,
    };
  });

/** Adoption is the SDK's operation. Its exact response must keep the originally observed process. */
const controlledRequest = Effect.fn("Instances.controlledRequest")(function* (
  step: StepRunner,
  key: string,
  target: Target,
  adoptStepId?: string,
) {
  let expectSession = target.expectSession;
  if (expectSession === null) {
    const answer = yield* runSdkStep<{ result: SessionStartResult; resolved: Resolved | null }>(
      step,
      `${key}.adopt`,
      {
        argv: sessionStartArgv({ ...target.selection, requestId: REQUEST_ID }),
        keepEnvelope: true,
      },
      adoptStepId,
    );
    yield* productTry("sdk.adoption", () => checkSdkAdoption(target.process, answer));
    expectSession = yield* productTry("sdk.receipt", () =>
      sessionReceiptPath(answer.result.session),
    );
  }
  return { ...target.selection, requestId: REQUEST_ID, expectSession };
});

const controlRun = (
  key: string,
  step: StepRunner,
  target: Target,
  argv: (session: Effect.Success<ReturnType<typeof controlledRequest>>) => readonly string[],
  stepId: string,
  document?: DocumentActTarget,
  options?: { readonly adoptStepId?: string; readonly artifactOf?: string },
) =>
  Effect.gen(function* () {
    const session = yield* controlledRequest(step, key, target, options?.adoptStepId);
    return yield* runSdkStep(
      step,
      key,
      {
        expectSession: session.expectSession,
        argv: argv(session),
        ...(document ? { document, process: target.process } : {}),
        ...(options?.artifactOf ? { artifactOf: options.artifactOf } : {}),
      },
      stepId,
    );
  });

const prepareAcquisition = Effect.fn("Instances.prepareAcquisition")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  target: Target | null,
  start: z.infer<typeof instancesStartSchema> | null,
  launch: z.infer<typeof instancesLaunchSchema> | null,
) {
  const project = start ? (resolveStartProject(config.lane, config.sourceRoot) ?? null) : null;
  const receipts = (yield* ctx.readReceipts({})).toReversed();
  const held = target ? heldProcess(foldAcquisitions(receipts), target.process) : null;
  const process: AcquisitionIntent["process"] | null = start
    ? start.owner === "pea"
      ? { kind: "create", year: start.year }
      : null
    : held && !launch?.reload
      ? { kind: "existing", process: target!.process, acquisition: held.id }
      : null;
  if (!process) {
    if (launch?.cloudVersion)
      return yield* productRefusal(
        "An immutable APS version opens only through a Pea acquisition; it cannot open a connected user model.",
      );
    return { target, project, acquisition: null as AcquisitionIntent | null };
  }
  const hint =
    launch &&
    !launch.template &&
    isAbsolute(launch.source) &&
    extname(launch.source).toLowerCase() === ".rvt"
      ? yield* productIO("pea-source.hint", () => worksharingHint(launch.source))
      : false;
  if (hint === null)
    return yield* productRefusal(
      `Could not read the worksharing state of ${launch!.source}; open it with the person's own session instead.`,
    );
  const acquisition = yield* productTry("acquisition.plan", () =>
    planAcquisition(
      ctx.admissionId,
      deps.peaWork ?? config.stateTree().peaWork,
      process,
      launch,
      hint,
    ),
  );
  return { target, project, acquisition };
});

type LaunchPrepared = {
  readonly target: Target | null;
  readonly project: string | null;
  readonly acquisition: AcquisitionIntent | null;
  readonly source?: string;
  readonly sourceSha256?: string;
  readonly start: z.infer<typeof instancesStartSchema> | null;
  readonly launch: z.infer<typeof instancesLaunchSchema> | null;
};

const bindLaunch = Effect.fn("Instances.bindLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  start: z.infer<typeof instancesStartSchema> | null,
  launch: z.infer<typeof instancesLaunchSchema> | null,
): Effect.fn.Return<Bound<LaunchPrepared>, Refused> {
  const source =
    launch && !launch.template && !launch.reload
      ? yield* productIO("revit-home.recent", () =>
          resolveHomeRecent(
            config.revitState.kind === "isolated" ? config.revitState.recentsFile : undefined,
            launch.source,
            start?.year,
          ),
        )
      : launch?.source;
  const resolvedSource = source !== launch?.source ? source : undefined;
  const effectiveLaunch = launch && resolvedSource ? { ...launch, source: resolvedSource } : launch;
  const selection =
    effectiveLaunch && "session" in effectiveLaunch.into ? effectiveLaunch.into.session : undefined;
  if (effectiveLaunch?.reload && !selection)
    return yield* productRefusal("Reload requires an existing Revit session", "stale-fence");
  const { target, footprint, consumes } = yield* observeLifecycle(
    config,
    ctx,
    selection,
    undefined,
    effectiveLaunch?.reload,
  );
  if (!target && start) footprint.push({ kind: "session", session: `new:${ctx.admissionId}` });
  let sourceSha256: string | undefined;
  if (effectiveLaunch && isAbsolute(effectiveLaunch.source)) {
    sourceSha256 = (yield* productIO("file.hash", () => hashFile(effectiveLaunch.source))).sha256;
    consumes.push({
      kind: "file",
      probe: { path: effectiveLaunch.source },
      expected: sourceSha256,
    });
  }
  if (start?.owner === "pea" || effectiveLaunch)
    footprint.push({
      kind: "directory",
      path: acquisitionRoot(deps.peaWork ?? config.stateTree().peaWork, ctx.admissionId),
    });
  const prep = yield* prepareAcquisition(config, ctx, deps, target, start, effectiveLaunch);
  return {
    prepared: {
      ...prep,
      ...(resolvedSource ? { source: resolvedSource } : {}),
      ...(sourceSha256 ? { sourceSha256 } : {}),
      start,
      launch: effectiveLaunch,
    },
    target: ctx.target,
    claims: start
      ? [
          {
            kind: "session-slot" as const,
            selector: {
              year: start.year,
              selection: start.owner === "pea" ? { id: acquisitionSessionId(ctx.admissionId) } : {},
            },
          },
        ]
      : [],
    consumes,
    footprint,
  };
});

const allocateDocument = Effect.fn("Instances.allocateDocument")(function* (
  deps: InstancesActionDependencies,
  acquisition: AcquisitionIntent | null,
  sourceSha256: string | undefined,
): Effect.fn.Return<AllocatedDocument, Refused> {
  const origin = acquisition?.document?.origin;
  if (!origin || !("work" in origin)) return { files: [], baseline: null };
  const files: string[] = [];
  let baseline: AllocatedDocument["baseline"] = null;
  let baselineSha256: string | undefined;
  if (origin.kind === "version-copy") {
    const dl = yield* productIO("acquisition.baseline", () => {
      if (!deps.downloadVersion) throw Error("Cloud version acquisition is unavailable.");
      return deps.downloadVersion(origin.source, origin.version, origin.baseline);
    });
    baselineSha256 = dl.sha256;
    files.push(origin.baseline);
    baseline = { path: origin.baseline, sha256: dl.sha256, bytes: dl.bytes };
  }
  const copies = [
    ...(origin.kind === "file-copy"
      ? [{ from: origin.source, to: origin.baseline, expectedSha256: sourceSha256 }]
      : []),
    { from: origin.baseline, to: origin.work, expectedSha256: baselineSha256 ?? sourceSha256 },
  ];
  for (const input of copies) {
    const copied = yield* productIO("acquisition.copy", () => copyReserved(input));
    files.push(input.to);
    if (input.to === origin.baseline) {
      baselineSha256 = copied.sha256;
      baseline = { path: origin.baseline, sha256: copied.sha256, bytes: copied.bytes };
    }
  }
  return { files, baseline };
});

const startSession = Effect.fn("Instances.startSession")(function* (
  step: StepRunner,
  prepared: LaunchPrepared,
  start: z.infer<typeof instancesStartSchema>,
  key: string,
  check?: (result: SessionStartResult) => void,
  allocated?: AllocatedDocument,
) {
  const { target, acquisition, project } = prepared;
  const created = acquisition?.process.kind === "create";
  const expectSession = target?.expectSession ?? "absent";
  const result = yield* runSdkStep<SessionStartResult>(step, key, {
    expectSession,
    ...(acquisition ? { acquisition } : {}),
    ...(allocated?.files.length ? { acquisitionFiles: allocated.files } : {}),
    ...(allocated?.baseline ? { acquisitionBaseline: allocated.baseline } : {}),
    argv: sessionStartArgv({
      project: project ?? undefined,
      year: Number(start.year),
      ...target?.selection,
      ...(created ? { id: acquisitionSessionId(acquisition!.id), snapshot: project !== null } : {}),
      allAddins: start.addins === "on",
      background: start.owner === "pea",
      requestId: REQUEST_ID,
      expectSession,
    }),
  });
  if (check) yield* productTry("sdk.start", () => check(result));
  return result;
});

const temporaryFiles = (acquired: Acquisition) => {
  const origin = acquired.intent.document?.origin;
  if (origin?.kind !== "file-copy" && origin?.kind !== "version-copy") return [];
  return (acquired.handover ? [origin.work] : [origin.work, origin.baseline])
    .filter((path) => acquired.files.includes(path))
    .flatMap((path) => [`${path}.part`, path]);
};

const heldAcquisition = Effect.fn("Instances.heldAcquisition")(function* (
  ctx: BindContext,
  id: string,
) {
  const receipts = (yield* ctx.readReceipts({})).toReversed();
  const acquired = foldAcquisitions(receipts).find((each) => each.id === id);
  if (!acquired)
    return yield* productRefusal(
      `No acquisition '${id}' is in the journal.`,
      "acquisition.unproven",
    );
  if (acquired.state === "reconciling")
    return yield* productRefusal(
      `Acquisition '${id}' has a step with no proven outcome, so no handover or cleanup can act on it. Read action '${id}' for what is known, and start a new acquisition if you still need one.`,
      "acquisition.unproven",
    );
  if (acquired.state !== "held")
    return yield* productRefusal(
      `Acquisition '${id}' is ${acquired.state}.`,
      "acquisition.unproven",
    );
  return acquired;
});

const releaseTarget = Effect.fn("Instances.releaseTarget")(function* (
  config: SdkCliLaunchConfig,
  acquired: Acquisition,
) {
  const process = acquired.document?.process ?? acquired.process;
  const target = process ? yield* readTarget(config, null, process) : null;
  if (target && !target.expectSession)
    return yield* productRefusal("The acquired Revit is not a controlled SDK session");
  return target;
});

export function instancesExecutors(
  deps: InstancesActionDependencies = {},
): Record<string, CoreCommand<any, any>> {
  let cachedConfig: DesktopHostConfigValue | undefined = deps.config;
  const getConfig = (): DesktopHostConfigValue => (cachedConfig ??= resolveDesktopHostConfig());

  return {
    "instances.restart": defineCommand(
      { key: "instances.restart", input: commands["instances.restart"].input },
      {
        bind: (input, ctx) =>
          bindControl(getConfig(), ctx, input, input.session, undefined, (docs) =>
            guardDiscard(ctx.by.caller, docs, "restart"),
          ),
        run: (p, step) =>
          controlRun(
            "instances.restart",
            step,
            p.target,
            (s) =>
              getConfig().lane === "installed"
                ? sessionResetArgv({ ...s, unsaved: "discard", restart: true })
                : sessionHrArgv({ ...s, restart: true }),
            p.stepId,
            undefined,
            { adoptStepId: p.adoptStepId },
          ).pipe(Effect.map((result) => ({ result }))),
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.reset": defineCommand(
      { key: "instances.reset", input: commands["instances.reset"].input },
      {
        bind: (input, ctx) =>
          bindControl(getConfig(), ctx, input, input.session, undefined, (docs) =>
            guardDiscard(ctx.by.caller, docs, "reset"),
          ),
        run: (p, step) =>
          controlRun(
            "instances.reset",
            step,
            p.target,
            (s) =>
              sessionResetArgv({
                ...s,
                unsaved: p.input.unsaved,
                release: p.input.release,
                restart: p.input.restart,
              }),
            p.stepId,
            undefined,
            { adoptStepId: p.adoptStepId },
          ).pipe(Effect.map((result) => ({ result }))),
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.stop": defineCommand<
      z.output<(typeof commands)["instances.stop"]["input"]>,
      | ControlPrepared<z.output<(typeof commands)["instances.stop"]["input"]>>
      | { readonly gone: NativeProcess; readonly stepId: string }
    >(
      { key: "instances.stop", input: commands["instances.stop"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const config = getConfig();
            const census = yield* sdkRead<SessionListResult>(config, stopCensus).pipe(
              Effect.timeout("15 seconds"),
              Effect.mapError((error) =>
                error instanceof Refused
                  ? error
                  : productRefusal("Lifecycle census timed out", "sdk.census", 504),
              ),
            );
            if (processGone(census, input.session.process)) {
              return {
                prepared: {
                  gone: input.session.process as NativeProcess,
                  stepId: randomUUID(),
                },
                target: ctx.target,
                claims: [],
                consumes: [],
                footprint: [],
              };
            }
            return yield* bindControl(config, ctx, input, input.session, undefined, (docs) =>
              guardDiscard(ctx.by.caller, docs, "stop"),
            );
          }),
        run: (p, step) => {
          if ("gone" in p) {
            return runSdkStep<Envelope<SessionListResult>>(
              step,
              "instances.stop.gone",
              {
                argv: stopCensus,
                keepEnvelope: true,
              },
              p.stepId,
            ).pipe(
              Effect.tap((census) =>
                productTry("sdk.stop", () => {
                  if (!processGone(census, p.gone))
                    throw productRefusal("The SDK cannot confirm the session is gone");
                }),
              ),
              Effect.as({ result: { state: "ok", phase: "already-gone" } }),
            );
          }
          return controlRun(
            "instances.stop",
            step,
            p.target,
            (s) => sessionStopArgv({ ...s, unsaved: p.input.unsaved, force: p.input.force }),
            p.stepId,
            undefined,
            { adoptStepId: p.adoptStepId },
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: (p, recovery) =>
          "gone" in p
            ? recoverControlStep(p, recovery).pipe(
                Effect.tap(({ result }) =>
                  productTry("sdk.stop", () => {
                    if (!processGone(result as Envelope<SessionListResult>, p.gone))
                      throw productRefusal("The SDK cannot confirm the session is gone");
                  }),
                ),
                Effect.as({ result: { state: "ok", phase: "already-gone" } }),
              )
            : recoverControlStep(p, recovery),
      },
    ),

    "instances.close": defineCommand(
      { key: "instances.close", input: commands["instances.close"].input },
      {
        bind: (input, ctx) =>
          bindControl(getConfig(), ctx, input, input.session, input.document, (docs) =>
            guardDiscard(ctx.by.caller, docs, "close"),
          ),
        run: (p, step) =>
          controlRun(
            "instances.close",
            step,
            p.target,
            (s) =>
              docCloseArgv({
                ...s,
                doc: p.input.document.fence.openId,
                unsaved: p.input.unsaved,
                expectDoc: p.input.document,
              }),
            p.stepId,
            p.input.document,
            { adoptStepId: p.adoptStepId },
          ).pipe(Effect.map((result) => ({ result }))),
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.save": defineCommand(
      { key: "instances.save", input: commands["instances.save"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const binding = yield* bindControl(
              getConfig(),
              ctx,
              input,
              input.session,
              input.document,
              (docs) => guardSave(ctx.by.caller, input.to.kind, docs[0]),
            );
            if (binding.held || input.to.kind !== "save-as") return binding;
            const receipts = (yield* ctx.readReceipts({})).toReversed();
            const artifactOf = foldAcquisitions(receipts).find(
              (each) =>
                each.state === "held" &&
                each.document &&
                sameDocumentAct(each.document.act, input.document) &&
                each.document.process.pid === input.session.process.pid &&
                each.document.process.processStartUtc === input.session.process.processStartUtc,
            )?.id;
            return {
              ...binding,
              footprint: [...binding.footprint, { kind: "file" as const, path: input.to.out }],
              prepared: { ...binding.prepared, ...(artifactOf ? { artifactOf } : {}) },
            };
          }),
        run: (p, step) =>
          Effect.gen(function* () {
            const { document, to, release } = p.input;
            const result = yield* controlRun(
              "instances.save",
              step,
              p.target,
              (s) =>
                docSaveArgv({
                  ...s,
                  doc: document.fence.openId,
                  expectDoc: document,
                  release,
                  ...(to.kind === "save-as" ? { out: to.out, worksets: to.worksets } : {}),
                  ...(to.kind === "central" ? { central: true, comment: to.comment } : {}),
                }),
              p.stepId,
              document,
              { adoptStepId: p.adoptStepId, artifactOf: p.artifactOf },
            );
            if (p.artifactOf && to.kind === "save-as") {
              const hashed = yield* productIO("acquisition.artifact", () => hashFile(to.out));
              return {
                result: attachSaveProvenance(result, p.artifactOf, { path: to.out, ...hashed }),
              };
            }
            return { result };
          }),
        recover: (p, recovery) =>
          Effect.gen(function* () {
            const recovered = yield* recoverControlStep(p, recovery);
            if (p.artifactOf && p.input.to.kind === "save-as") {
              const hashed = yield* productIO("acquisition.artifact", () =>
                hashFile(p.input.to.kind === "save-as" ? p.input.to.out : ""),
              );
              return {
                result: attachSaveProvenance(recovered.result, p.artifactOf, {
                  path: p.input.to.out,
                  ...hashed,
                }),
              };
            }
            return recovered;
          }),
      },
    ),

    "instances.dialogs": defineCommand(
      { key: "instances.dialogs", input: commands["instances.dialogs"].input },
      {
        bind: (input, ctx) =>
          bindControl(getConfig(), ctx, input, input.session, undefined, () => {}),
        run: (p, step) =>
          Effect.gen(function* () {
            const config = getConfig();
            const { result: dlg } = yield* sdkRead<SessionDialogsResult>(
              config,
              sessionDialogsArgv({ pid: p.target.process.pid }),
            );
            if (
              dlg.state !== "ok" ||
              dlg.pid !== p.target.process.pid ||
              dlg.processStartUtc !== p.target.process.processStartUtc ||
              !dlg.windows
            )
              return yield* productRefusal(
                "Dialog read did not return the exact process incarnation",
              );
            const result = yield* runSdkStep(step, "instances.dialogs", {
              argv: sessionDialogsArgv({
                pid: p.target.process.pid,
                hwnd: p.input.hwnd,
                dismiss: true,
                expectDialog: dlg.windows.find((w) => w.handle === p.input.hwnd)?.identity
                  ?.observationId,
                expectSession: dlg.expectSession ?? undefined,
                requestId: REQUEST_ID,
              }),
            });
            return { result };
          }),
      },
    ),

    "instances.start": defineCommand(
      { key: "instances.start", input: commands["instances.start"].input },
      {
        bind: (input, ctx) => bindLaunch(getConfig(), ctx, deps, input, null),
        run: (p, step) =>
          startSession(step, p, p.start!, "instances.start").pipe(
            Effect.map((result) => ({
              result: p.acquisition
                ? {
                    ...result,
                    acquisitionProvenance: { intent: p.acquisition, files: [], baseline: null },
                  }
                : result,
            })),
          ),
      },
    ),

    "instances.open": defineCommand(
      { key: "instances.open", input: commands["instances.open"].input },
      {
        bind: (input, ctx) =>
          bindLaunch(
            getConfig(),
            ctx,
            deps,
            "start" in input.into ? input.into.start : null,
            input,
          ),
        run: (p, step) =>
          Effect.gen(function* () {
            const spec = p.launch!;
            const { target, acquisition } = p;
            const allocated = yield* allocateDocument(deps, acquisition, p.sourceSha256);
            const origin = acquisition?.document?.origin;
            const opened = origin && "work" in origin ? origin.work : spec.source;
            const detached = origin && "detach" in origin ? origin.detach : spec.detach;
            let started: SessionStartResult | undefined;
            let selected: Effect.Success<ReturnType<typeof controlledRequest>>;
            let process: NativeProcess;
            if ("start" in spec.into) {
              started = yield* startSession(
                step,
                p,
                spec.into.start,
                "instances.open.start",
                (result) => {
                  if (result.session.case !== "controlled-active")
                    throw productRefusal("SDK start did not prove an active controlled process");
                },
                allocated,
              );
              const active = started.session as Extract<
                SessionStartResult["session"],
                { case: "controlled-active" }
              >;
              selected = {
                id: started.id,
                requestId: REQUEST_ID,
                expectSession: yield* productTry("sdk.receipt", () => sessionReceiptPath(active)),
              };
              process = yield* productTry("sdk.process", () =>
                nativeProcessSchema.parse(active.process),
              );
            } else {
              if (!target)
                return yield* productRefusal("Exact open destination process is unavailable");
              selected = yield* controlledRequest(step, "instances.open", target);
              process = target.process;
            }
            const document = yield* runSdkStep(step, "instances.open", {
              expectSession: selected.expectSession,
              ...(spec.reload ? { document: spec.reload, process } : {}),
              ...(acquisition ? { acquisition } : {}),
              ...(allocated.files.length ? { acquisitionFiles: allocated.files } : {}),
              ...(allocated.baseline ? { acquisitionBaseline: allocated.baseline } : {}),
              argv: docOpenArgv({
                ...selected,
                ...(spec.reload
                  ? { source: spec.reload.fence.openId }
                  : spec.template
                    ? { template: spec.source }
                    : { source: opened }),
                detach: detached,
                upgrade: spec.upgrade,
                links: origin?.kind === "version-copy" ? "refuse" : spec.links,
                reload: !!spec.reload,
                unsynced: origin?.kind === "version-copy" ? undefined : launchUnsynced(spec),
                expectDoc: spec.reload ?? (spec.template ? "new" : "absent"),
              }),
            });
            return {
              result: {
                acquisition: acquisition?.id ?? null,
                opened,
                copiedFrom: origin && "work" in origin ? origin.source : null,
                detached: detached ?? false,
                ...(started ? { session: started } : {}),
                document,
                ...(acquisition
                  ? {
                      acquisitionProvenance: {
                        intent: acquisition,
                        files: allocated.files,
                        baseline: allocated.baseline,
                      },
                    }
                  : {}),
              },
            };
          }),
      },
    ),

    "instances.handover": defineCommand(
      { key: "instances.handover", input: commands["instances.handover"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const id = input.acquisition;
            const acquired = yield* heldAcquisition(ctx, id);
            const document = acquired.document;
            if (!document)
              return yield* productRefusal(
                `Acquisition '${id}' holds no document to hand over.`,
                "acquisition.unproven",
              );
            if (acquired.handover)
              return yield* productRefusal(
                `Acquisition '${id}' was handed over to ${acquired.handover.result.path}; a result is create-only.`,
                "acquisition.unproven",
              );
            const row = yield* productIO("acquisition.unproven", () =>
              readMachineSession(document.process),
            );
            const lifetime = document.act;
            yield* productTry("stale-fence", () =>
              assertLifecycleAct(row.roster, document.process, lifetime),
            );
            const product = row.attachment?.documents?.find(
              (doc) =>
                sameDocumentAct(lifetime, doc) &&
                doc.access.kind === "pea" &&
                doc.access.acquisition === id,
            );
            if (!product) {
              const sdk =
                row.documents?.filter((doc) => doc.openId === lifetime.fence.openId) ?? [];
              return yield* productRefusal(
                `Acquisition '${id}' ${sdk.length !== 1 ? `has ${sdk.length} SDK documents with its openId in its process now.` : `joins no single independent product document: ${unindependent(sdk[0]!) ?? "no product join"}.`}`,
                "acquisition.unproven",
              );
            }
            const target = yield* releaseTarget(getConfig(), acquired);
            if (!target) return yield* productRefusal("The acquired Revit is no longer running");
            if (existsSync(acquired.intent.document!.result))
              return yield* productRefusal(
                `${acquired.intent.document!.result} exists; a handover result is create-only`,
              );
            return {
              prepared: { id, target, acquired },
              target: ctx.target,
              claims: [],
              consumes: [],
              footprint: [
                {
                  kind: "session" as const,
                  session: `${document.process.pid}:${document.process.processStartUtc}`,
                },
                { kind: "file" as const, path: acquired.intent.document!.result },
                { kind: "file" as const, path: acquired.intent.document!.diffPlan },
              ],
            };
          }),
        run: ({ id, target, acquired }, step) =>
          Effect.gen(function* () {
            const document = acquired.document!.act;
            const expectSession = target.expectSession!;
            const intent = acquired.intent.document!;
            const detached = "detach" in intent.origin && intent.origin.detach;
            yield* productIO("acquisition.result-folder", () =>
              reserveFolder(acquired.intent.root, dirname(intent.result)),
            );
            yield* runSdkStep(step, "instances.handover.save", {
              document,
              process: target.process,
              expectSession,
              argv: docSaveArgv({
                doc: document.fence.openId,
                ...target.selection,
                out: intent.result,
                worksets: detached ? "preserve" : undefined,
                release: "none",
                requestId: REQUEST_ID,
                expectSession,
                expectDoc: document,
              }),
            });
            const handover = yield* productIO("acquisition.handover", async () => {
              const result = { path: intent.result, ...(await hashFile(intent.result)) };
              const baseline =
                "baseline" in intent.origin
                  ? acquired.baseline
                  : { kind: "new", template: intent.origin.template };
              const plan = {
                acquisition: id,
                origin: intent.origin,
                baseline,
                result,
                domain: {
                  state: "unknown",
                  reason:
                    "No domain snapshot was compared; the hashes prove which bytes, not what changed.",
                },
                review: "Review only: nothing merges, loads back, overwrites or syncs.",
              };
              await writeFile(intent.diffPlan, JSON.stringify(plan, null, 2), { flag: "wx" });
              const work =
                "work" in intent.origin
                  ? { path: intent.origin.work, ...(await hashFile(intent.origin.work)) }
                  : null;
              return { result, diffPlan: intent.diffPlan, work };
            });
            return { result: handover };
          }),
      },
    ),

    "instances.cleanup": defineCommand(
      { key: "instances.cleanup", input: commands["instances.cleanup"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const config = getConfig();
            const { acquisition: id, unsaved } = input;
            const acquired = yield* heldAcquisition(ctx, id);
            const removals = temporaryFiles(acquired).filter((path) => existsSync(path));
            const target = yield* releaseTarget(config, acquired);
            const listed =
              target && acquired.document
                ? yield* listDocuments(config, target.selection, target.process)
                : [];
            const act = acquired.document?.act;
            const held = listed.find((doc) => doc.openId === act?.fence.openId);
            if (unsaved === "discard" && act && held && target && guards(ctx.by.caller)) {
              yield* productIO("stale-fence", async () =>
                assertLifecycleAct(await hostMachineFace.roster(), target.process, act),
              );
              try {
                guardDiscard(ctx.by.caller, [held], "cleanup");
              } catch (error) {
                if (error instanceof HeldActionError) return heldBound<any>(ctx.target, error);
                return yield* error instanceof Refused
                  ? error
                  : productRefusal(error instanceof Error ? error.message : String(error));
              }
            }
            if (act && target) {
              const roster = yield* productIO("lifecycle.roster", () => hostMachineFace.roster());
              if (
                held ||
                roster.some((socket) => socket.documents?.some((doc) => doc.key === act.key))
              )
                yield* productTry("stale-fence", () =>
                  assertLifecycleAct(roster, target.process, act),
                );
            }
            const origin = acquired.intent.document?.origin;
            const saved = acquired.handover ? acquired.handover.work : acquired.baseline;
            const workChanged =
              origin && "work" in origin && saved && existsSync(origin.work)
                ? (yield* productIO("file.hash", () => hashFile(origin.work))).sha256 !==
                  saved.sha256
                : false;
            const changed = (held && held.stamp?.isModified !== false) || workChanged;
            if (changed && unsaved === "keep")
              return yield* productRefusal(
                `Acquisition '${id}' holds changes no handover saved; retain the work copy for recovery, or clean up with unsaved discard.`,
                acquired.handover ? "acquisition.changed-after-handover" : "domain.refused",
              );
            return {
              prepared: {
                id,
                unsaved,
                target,
                open: held !== undefined,
                acquired,
                removals: removals.filter((path) => existsSync(path)),
              },
              target: ctx.target,
              claims: [{ kind: "reconciliation" as const, id }],
              consumes: [],
              footprint: [
                ...(acquired.document
                  ? [
                      {
                        kind: "session" as const,
                        session: `${acquired.document.process.pid}:${acquired.document.process.processStartUtc}`,
                      },
                    ]
                  : []),
                ...removals.map((path) => ({ kind: "file" as const, path })),
              ],
            };
          }),
        run: ({ id, unsaved, target, open, acquired, removals }, step) =>
          Effect.gen(function* () {
            const config = getConfig();
            const peaWork = deps.peaWork ?? config.stateTree().peaWork;
            const document = acquired.document?.act;
            const expectSession = target?.expectSession ?? undefined;
            const outcome = {
              acquisition: id,
              closed: null as DocumentActTarget["key"] | null,
              removed: [] as string[],
              kept: [] as string[],
              stopped: null as { pid: number; processStartUtc: string } | null,
            };
            if (open && target && document) {
              yield* runSdkStep(step, "instances.cleanup.close", {
                document,
                process: target.process,
                expectSession,
                argv: docCloseArgv({
                  doc: document.fence.openId,
                  ...target.selection,
                  unsaved: unsaved!,
                  requestId: REQUEST_ID,
                  expectSession,
                  expectDoc: document,
                }),
              });
              outcome.closed = document.key;
            }
            for (const path of removals) {
              const removed = yield* productIO("acquisition.remove", () =>
                removeReserved(acquired.intent.root, path),
              );
              if (removed.removed) outcome.removed.push(path);
            }
            outcome.kept = yield* productIO("acquisition.prune", () =>
              removeEmptyAcquisitionRoot(peaWork, acquired.intent.root),
            );
            if (acquired.process && target) {
              const left = yield* listDocuments(config, target.selection, target.process);
              if (left.length)
                return yield* productRefusal(
                  `Kept the Revit acquisition '${id}' started: ${left.length} other document(s) are open there`,
                  "acquisition.incomplete",
                );
              yield* runSdkStep(step, "instances.cleanup.stop", {
                expectSession,
                argv: sessionStopArgv({
                  ...target.selection,
                  unsaved: "discard",
                  requestId: REQUEST_ID,
                  expectSession,
                }),
              });
              outcome.stopped = acquired.process;
            }
            return { result: outcome };
          }),
      },
    ),
  };
}
