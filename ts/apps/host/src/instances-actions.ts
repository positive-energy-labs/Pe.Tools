import {
  nativeProcessSchema,
  sameOpenFence,
  instancesLaunchSchema,
  instancesStartSchema,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type NativeProcess,
  type SdkSessionSelection,
} from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { HostOps } from "@pe/host-contracts/generated";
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
  type SessionListResult,
  type DocOpResult,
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
import { createReadStream } from "node:fs";
import { constants, copyFile, lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { CloudVersionDownloader } from "./cloud-version.ts";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import {
  SDK_REQUEST_ID as REQUEST_ID,
  sdkEnvelope as sdkEnvelopeEffect,
  type SdkCliLaunchConfig,
} from "./local/index.ts";
import { cliStamp, hostMachineFace, receiptProcessOf, type AttachmentRead } from "./machine.ts";
import { resolveHomeRecent } from "./revit-home.ts";
import { documentCensus, sdkDocumentActSchema } from "./sdk-document-identity.ts";
import { resolveStartProject } from "./session-route.ts";

const isCloudSource = (source: string) => /^(cld:\/\/|cloud:)/i.test(source);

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
    readonly copy?: CopyEvidence;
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

type Incarnation = { selection: SdkSessionSelection; process: NativeProcess };
type Target = Incarnation & { expectSession: string | null };

async function hashFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

function sessionReceiptPath(session: ControlledObservation) {
  const receipt = "receipt" in session ? session.receipt : undefined;
  if (
    !receipt ||
    !receipt.payload ||
    receipt.payload === "unrecognised" ||
    !receipt.receiptPath ||
    receipt.receiptPath === "absent"
  )
    throw productRefusal("The SDK did not attest a recognized session receipt.");
  return receipt.receiptPath;
}

/** The SDK documents of exactly one process incarnation; any other answer refuses. */
const listDocuments = Effect.fn("Instances.listDocuments")(function* (
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection,
  process: { pid: number; processStartUtc: string },
) {
  const envelope = yield* sdkRead<DocListResult, Resolved | null>(config, docListArgv(selection));
  if (
    envelope.exitCode !== 0 ||
    envelope.diagnostics.length ||
    envelope.result.state !== "ok" ||
    envelope.result.unknown ||
    !Array.isArray(envelope.result.documents) ||
    envelope.resolved?.pid !== process.pid ||
    envelope.resolved.processStartUtc !== process.processStartUtc ||
    ("id" in selection && envelope.resolved.id !== selection.id)
  )
    return yield* productRefusal("The SDK cannot list the documents of the original process");
  return envelope.result.documents;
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

const matchesAct = (
  act: DocumentActTarget,
  row: { key?: string | null; fence?: DocumentActTarget["fence"] | null },
) => act.key === row.key && !!row.fence && sameOpenFence(act.fence, row.fence);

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
    match.socket.documentIdentity !== DOCUMENT_IDENTITY_AUTHORITY ||
    !matchesAct(act, match.row)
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

/** One fresh SDK selection per bind. A displayed Machine row cannot certify a mutation. */
const observeLifecycle = Effect.fn("Instances.observeLifecycle")(
  function* (
    config: SdkCliLaunchConfig,
    ctx: BindContext,
    selection?: SdkSessionSelection,
    expected?: NativeProcess,
    document?: DocumentActTarget,
    implicitOriginal = false,
  ) {
    const footprint: Footprint = [];
    const consumes: Consumed[] = [];
    if (!selection) return { target: null, footprint, consumes };
    const { result, diagnostics, exitCode } = yield* sdkRead<SessionListResult>(
      config,
      sessionListArgv(selection),
    );
    const [row] = result.sessions ?? [];
    if (
      exitCode !== 0 ||
      diagnostics.length ||
      result.processReadErrors?.length !== 0 ||
      result.unreadableReceipts?.length !== 0 ||
      result.sessions?.length !== 1 ||
      !row ||
      (row.case !== "controlled-active" && row.case !== "observed-active") ||
      row.execution?.allowed !== true ||
      row.custody !== (row.case === "controlled-active" ? "controlled" : "observed") ||
      ("id" in selection
        ? row.case !== "controlled-active" || row.id !== selection.id
        : row.process.pid !== selection.pid) ||
      (expected &&
        (row.process.pid !== expected.pid ||
          row.process.processStartUtc !== expected.processStartUtc))
    )
      return yield* productRefusal(
        "The SDK cannot verify one eligible session matching this selection and process",
      );
    if (implicitOriginal && row.shape?.posture !== "foreground")
      return yield* productRefusal(
        "Choose copy:false to open the original here, or copy:true with into.start.",
      );
    const process = yield* productTry("sdk.process", () => nativeProcessSchema.parse(row.process));
    const controlled = row.case === "controlled-active";
    const bridge =
      controlled && row.bridge.bridge === "ready" && !row.bridge.unresponsive
        ? row.bridge.documents
        : null;
    if (controlled ? !bridge : row.bridge.bridge !== "answering")
      return yield* productRefusal("The selected Revit is not answering with a complete census");
    const target: Target = {
      process,
      selection,
      expectSession: controlled
        ? yield* productTry("sdk.receipt", () => sessionReceiptPath(row))
        : null,
    };
    const documents =
      document || !bridge ? yield* listDocuments(config, selection, process) : bridge;
    const roster = yield* productIO("lifecycle.ungranted-documents", () =>
      hostMachineFace.roster(),
    );
    const sockets = roster.filter(
      (s) =>
        s.pid === process.pid && s.processStartUtcUnixMs === Date.parse(process.processStartUtc),
    );
    const [attached] = sockets;
    if (
      sockets.length > 1 ||
      (attached &&
        (attached.documentIdentity !== DOCUMENT_IDENTITY_AUTHORITY || !attached.documents))
    )
      return yield* productRefusal("The session attachment is ambiguous or incomplete");
    if (document && !documents.some((doc) => doc.openId === document.fence.openId))
      return yield* productRefusal("The SDK document lifetime is not open in the original process");
    const census = yield* productTry("lifecycle.ungranted-documents", () => {
      const acts = documents.map((doc) => {
        const act = sdkDocumentActSchema.parse(doc);
        if (doc.openId !== act.fence.openId)
          throw Error("The SDK opening disagrees with its fence");
        return act;
      });
      const byId = new Map(acts.map((act) => [act.fence.openId, act]));
      if (
        byId.size !== acts.length ||
        [attached?.documents, bridge].some(
          (rows) =>
            rows &&
            (rows.length !== acts.length ||
              new Set(rows.map((d) => d.openId)).size !== acts.length ||
              rows.some((d) => {
                const act = d.openId && byId.get(d.openId);
                return !act || !matchesAct(act, sdkDocumentActSchema.parse(d));
              })),
        )
      )
        throw Error("The SDK and attachment disagree about open documents");
      if (document) assertLifecycleAct(roster, process, document);
      return documentCensus(acts);
    });
    const alias = `${process.pid}:${process.processStartUtc}`;
    const session = attached?.session ?? alias;
    for (const name of new Set([session, alias]))
      footprint.push({ kind: "session", session: name });
    for (const { key } of document ? [document] : census) footprint.push({ kind: "document", key });
    consumes.push({
      kind: "incarnation",
      probe: { target: ctx.target ?? { kind: "host" }, process },
      expected: true,
    });
    if (!document) consumes.push({ kind: "census", probe: { session, process }, expected: census });
    return { target, footprint, consumes };
  },
  Effect.timeoutOrElse({
    duration: "8 seconds",
    orElse: () => Effect.fail(productRefusal("Lifecycle census timed out", "sdk.census", 504)),
  }),
);

type ControlPrepared<I = unknown> = {
  readonly target: Target;
  readonly input: I;
  readonly stepId: string;
  readonly adoptStepId?: string;
};

const bindControl = <I>(
  config: SdkCliLaunchConfig,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  document?: DocumentActTarget,
): Effect.Effect<Bound<ControlPrepared<I>>, Refused> =>
  Effect.gen(function* () {
    const { target, footprint, consumes } = yield* observeLifecycle(
      config,
      ctx,
      session.selection,
      session.process,
      document,
    );
    if (!target) return yield* productRefusal("The original SDK process is unavailable");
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
  adoptStepId?: string,
) =>
  Effect.gen(function* () {
    const session = yield* controlledRequest(step, key, target, adoptStepId);
    return yield* runSdkStep(
      step,
      key,
      {
        expectSession: session.expectSession,
        argv: argv(session),
        ...(document ? { document, process: target.process } : {}),
      },
      stepId,
    );
  });

type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;
type InstancesStart = z.infer<typeof instancesStartSchema>;
type CopyEvidence = { path: string; sha256: string; bytes: number; storageId?: string };
type LaunchPrepared = {
  target: Target | null;
  start: InstancesStart | null;
  launch: InstancesLaunch | null;
  project?: string;
  id?: string;
  destination?: string;
  sha256?: string;
};

async function plainPath(path: string, directory = false) {
  const stat = await lstat(path);
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    relative(path, await realpath(path))
  )
    throw Error(`Expected a plain, unaliased ${directory ? "directory" : "file"} at ${path}`);
}

const bindLaunch = Effect.fn("Instances.bindLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  start: InstancesStart | null,
  launch: InstancesLaunch | null,
): Effect.fn.Return<Bound<LaunchPrepared>, Refused> {
  const original = launch && !launch.copy ? launch : null;
  const selection = launch && "session" in launch.into ? launch.into.session : undefined;
  if (original?.reload && !selection)
    return yield* productRefusal("Reload requires an existing Revit session", "stale-fence");
  const { target, footprint, consumes } = yield* observeLifecycle(
    config,
    ctx,
    selection,
    undefined,
    original?.reload,
    original?.copy === undefined && !original?.template && !original?.reload,
  );
  const id = start && (launch?.copy || start.owner === "pea") ? `pea-${randomUUID()}` : undefined;
  if (start) footprint.push({ kind: "session", session: id ?? `new:${ctx.admissionId}` });
  if (launch && !original?.template && !original?.reload) {
    const source = yield* productIO("revit-home.recent", () =>
      resolveHomeRecent(
        config.revitState.kind === "isolated" ? config.revitState.recentsFile : undefined,
        launch!.source,
        start?.year,
      ),
    );
    launch = { ...launch, source };
  }
  let destination: string | undefined;
  let sha256: string | undefined;
  if (launch?.copy) {
    const { source, cloudVersion, links } = launch;
    if (
      cloudVersion
        ? !/^cld:\/\//i.test(source) || links === "allow"
        : !isAbsolute(source) || !/\.(rvt|rfa)$/i.test(source)
    )
      return yield* productRefusal(
        "Copy requires an absolute RVT or RFA, or an immutable cld:// cloudVersion with missing links refused.",
      );
    const root = join(deps.peaWork ?? config.stateTree().peaWork, id!);
    destination = join(root, cloudVersion ? "model.rvt" : `model${extname(source).toLowerCase()}`);
    // Prepared state is volatile. These exact paths, slot and source digest survive even a crash before start.
    footprint.push({ kind: "directory", path: root }, { kind: "file", path: destination });
    if (!cloudVersion) yield* productIO("file.source", () => plainPath(source));
  }
  if (launch && isAbsolute(launch.source)) {
    const { source } = launch;
    sha256 = (yield* productIO("file.hash", () => hashFile(source))).sha256;
    consumes.push({ kind: "file", probe: { path: source }, expected: sha256 });
  }
  return {
    prepared: {
      target,
      launch,
      start,
      id,
      destination,
      sha256,
      project: start ? resolveStartProject(config.lane, config.sourceRoot) : undefined,
    },
    target: ctx.target,
    claims: start
      ? [{ kind: "session-slot", selector: { year: start.year, selection: id ? { id } : {} } }]
      : [],
    consumes,
    footprint,
  };
});

// Validate the existing ancestor before creating anything below it.
async function ensureCopyHome(path: string): Promise<void> {
  try {
    await plainPath(path, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    await ensureCopyHome(dirname(path));
    await mkdir(path, { recursive: true });
    await plainPath(path, true);
  }
}

async function verifyCopy(path: string, expected?: string) {
  await plainPath(path);
  const bytes = await hashFile(path);
  if (!bytes.bytes || bytes.sha256 !== expected)
    throw Error(`Copy does not match the admitted bytes. Inspect ${path} before retrying.`);
  return { path, ...bytes };
}

// Never rename over a collision or sweep the folder. Even failed opens can leave edited work.
async function copyDocument(
  deps: InstancesActionDependencies,
  p: LaunchPrepared,
): Promise<CopyEvidence> {
  const path = p.destination!;
  const root = dirname(path);
  const home = dirname(root);
  await ensureCopyHome(home);
  await mkdir(root);
  await plainPath(root, true);
  const spec = p.launch!;
  if (spec.copy && spec.cloudVersion) {
    if (!deps.downloadVersion) throw Error("Immutable cloud download is unavailable.");
    const { storageId, sha256 } = await deps.downloadVersion(spec.source, spec.cloudVersion, path);
    return { ...(await verifyCopy(path, sha256)), storageId };
  }
  await plainPath(spec.source);
  await copyFile(spec.source, path, constants.COPYFILE_EXCL);
  return verifyCopy(path, p.sha256);
}

const startSession = Effect.fn("Instances.startSession")(function* (
  step: StepRunner,
  p: LaunchPrepared,
  copy?: CopyEvidence,
) {
  const { id, project, start } = p;
  const expectSession = "absent";
  const result = yield* runSdkStep<SessionStartResult>(
    step,
    p.launch ? "instances.open.start" : "instances.start",
    {
      expectSession,
      copy,
      argv: sessionStartArgv({
        id,
        project,
        year: Number(start!.year),
        snapshot: !!id && !!project,
        allAddins: start!.addins === "on",
        background: start!.owner === "pea",
        requestId: REQUEST_ID,
        expectSession,
      }),
    },
  );
  const active = result.session;
  if (
    active.case !== "controlled-active" ||
    active.custody !== "controlled" ||
    !result.id ||
    active.id !== result.id ||
    (id && result.id !== id) ||
    active.year !== Number(start!.year) ||
    active.execution?.allowed !== true
  )
    return yield* productRefusal("SDK start did not prove the requested controlled process");
  return {
    result,
    target: {
      selection: { id: result.id },
      process: yield* productTry("sdk.process", () => nativeProcessSchema.parse(active.process)),
      expectSession: yield* productTry("sdk.receipt", () => sessionReceiptPath(active)),
    },
  };
});

// The SDK may return before the new process appears in the host's fleet. Wait only for
// that incarnation, never for a display refresh or for any session of the same year.
const inspectCopy = Effect.fn("Instances.inspectCopy")(function* (
  step: StepRunner,
  target: Target,
  copy: CopyEvidence,
) {
  const { process, selection } = target;
  const key = "instances.inspect-copy";
  for (let attempt = 0; attempt < 40; attempt++) {
    const roster = yield* productIO("copy.roster", () => hostMachineFace.roster());
    const matches = roster.filter(
      (s) =>
        s.pid === process.pid && s.processStartUtcUnixMs === Date.parse(process.processStartUtc),
    );
    const [socket] = matches;
    if (!socket) {
      yield* Effect.sleep("500 millis");
      continue;
    }
    if (
      matches.length !== 1 ||
      socket.documents?.length !== 0 ||
      socket.documentIdentity !== DOCUMENT_IDENTITY_AUTHORITY ||
      !("id" in selection)
    )
      return yield* productRefusal("Copy inspection requires one empty, identified session.");
    const body: HostOps[typeof key]["request"] = {
      session: socket.session,
      family: extname(copy.path) === ".rfa",
      sha256: copy.sha256,
    };
    const response = yield* step
      // The inspection's journaled UUID selects the one directory on both sides.
      .native({
        key,
        sessionId: socket.session,
        requestId: selection.id.slice("pea-".length),
        body,
        target: null,
      })
      .pipe(Effect.flatMap(stepResult));
    const facts = yield* productTry("copy.inspect", () =>
      nativeResponseSchema(key).parse(response),
    );
    if (
      facts.sha256 !== copy.sha256 ||
      relative(copy.path, facts.path) ||
      (body.family && facts.workshared)
    )
      return yield* productRefusal(
        "Native copy inspection disagrees with the verified destination.",
      );
    yield* productIO("file.verify", () => verifyCopy(copy.path, copy.sha256));
    return facts.workshared;
  }
  return yield* productRefusal("The new Revit process did not attach for copy inspection.");
});

const openDocument = Effect.fn("Instances.open")(function* (
  config: DesktopHostConfigValue,
  deps: InstancesActionDependencies,
  p: LaunchPrepared,
  step: StepRunner,
) {
  const spec = p.launch!;
  const copy = spec.copy ? yield* productIO("file.copy", () => copyDocument(deps, p)) : undefined;
  const started = p.start ? yield* startSession(step, p, copy) : undefined;
  const target = started?.target ?? p.target!;
  const selected = yield* controlledRequest(step, "instances.open", target);
  const opened = copy?.path ?? spec.source;
  const reload = !spec.copy ? spec.reload : undefined;
  const template = !spec.copy && spec.template;
  const detach = copy ? yield* inspectCopy(step, target, copy) : spec.detach;
  if (copy && spec.detach && !detach)
    return yield* productRefusal("The copy is standalone and cannot be detached.");
  const answer = yield* runSdkStep<Envelope<DocOpResult>>(step, "instances.open", {
    expectSession: selected.expectSession,
    keepEnvelope: true,
    ...(reload ? { document: reload, process: target.process } : {}),
    argv: docOpenArgv({
      ...selected,
      ...(template ? { template: opened } : { source: reload?.fence.openId ?? opened }),
      detach,
      upgrade: spec.upgrade,
      links: spec.copy && spec.cloudVersion ? "refuse" : spec.links,
      reload: !!reload,
      unsynced: !template && !reload && isCloudSource(opened) ? "keep" : undefined,
      // An SDK source expects "new" only for detached creation. Detached windowed
      // opens cannot check missing links until after activation.
      window: copy && detach ? "headless" : undefined,
      expectDoc: reload ?? (template || (copy && detach) ? "new" : "absent"),
    }),
  }).pipe(
    Effect.mapError((e) =>
      copy
        ? productRefusal(
            `${e.message} Open unresolved. Inspect ${p.id} and ${opened} before another attempt.`,
            e.problem,
            e.status,
          )
        : e,
    ),
  );
  const { result: document, resolved } = answer;
  const result = {
    opened,
    document,
    detached: detach,
    ...(started ? { session: started.result } : {}),
  };
  if (!copy) return { result };
  const { process, selection } = target;
  if (
    resolved?.pid !== process.pid ||
    resolved.processStartUtc !== process.processStartUtc ||
    !("id" in selection) ||
    resolved.id !== selection.id ||
    answer.exitCode !== 0 ||
    document.state !== "ok"
  )
    return yield* productRefusal("The copy open did not attest the started session and process.");
  const act = yield* productTry("sdk.open", () => sdkDocumentActSchema.parse(document.document));
  const listed = yield* listDocuments(config, selection, process);
  const matches = listed.filter((d) => d.openId === act.fence.openId);
  const [native] = matches;
  if (
    document.document?.openId !== act.fence.openId ||
    matches.length !== 1 ||
    !native ||
    !matchesAct(act, sdkDocumentActSchema.safeParse(native).data ?? {}) ||
    native.isCloud !== false ||
    native.isDetached !== detach ||
    native.isWorkshared !== detach ||
    native.isFamily !== (extname(opened) === ".rfa") ||
    native.centralPath !== null ||
    document.document.centralPath !== null ||
    native.source !== act.key ||
    document.document.source !== act.key ||
    [document.document.path, native.path].some((path) =>
      path === null ? !native.isDetached : relative(opened, path) !== "",
    )
  )
    return yield* productRefusal(
      `Revit did not confirm an independent opening of ${opened}. Inspect the session and copy before continuing.`,
    );
  // The admitted source must still be the same after handoff. Only a positively
  // identified untouched standalone opening can be closed on a failed post-check.
  if (p.sha256) {
    const source = yield* productIO("file.source", () => verifyCopy(spec.source, p.sha256)).pipe(
      Effect.result,
    );
    if (source._tag === "Failure") {
      const before = cliStamp.parse(document.document.stamp);
      const after = cliStamp.parse(native.stamp);
      if (
        !detach &&
        before?.isModified === false &&
        after?.isModified === false &&
        before.saves === after.saves &&
        native.changeRevision !== null &&
        document.document.changeRevision === native.changeRevision
      ) {
        yield* productIO("file.verify", () => verifyCopy(copy.path, copy.sha256));
        yield* runSdkStep(step, "instances.open.close", {
          expectSession: selected.expectSession,
          document: act,
          process,
          argv: docCloseArgv({
            ...selected,
            doc: act.fence.openId,
            expectDoc: act,
            unsaved: "keep",
          }),
        });
        const remaining = yield* listDocuments(config, selection, process);
        if (remaining.length === 0)
          return yield* productRefusal(
            `Source verification failed. Closed the unchanged copy and retained ${opened}. ${source.failure.message}`,
          );
      }
      return yield* productRefusal(
        `Source verification failed. Inspect ${p.id} opening ${act.fence.openId} and ${opened}. ${source.failure.message}`,
      );
    }
  }
  return {
    result: { ...result, copiedFrom: spec.source, copy, native, detached: native.isDetached },
  };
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
        bind: (input, ctx) => bindControl(getConfig(), ctx, input, input.session),
        run: (p, step) =>
          controlRun(
            "instances.restart",
            step,
            p.target,
            (s) => sessionHrArgv({ ...s, restart: true, unsaved: p.input.unsaved }),
            p.stepId,
            undefined,
            p.adoptStepId,
          ).pipe(Effect.map((result) => ({ result }))),
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.reset": defineCommand(
      { key: "instances.reset", input: commands["instances.reset"].input },
      {
        bind: (input, ctx) => bindControl(getConfig(), ctx, input, input.session),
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
            p.adoptStepId,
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
            return yield* bindControl(config, ctx, input, input.session);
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
            p.adoptStepId,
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
        bind: (input, ctx) => bindControl(getConfig(), ctx, input, input.session, input.document),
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
            p.adoptStepId,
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
            );
            if (input.to.kind !== "save-as") return binding;
            return {
              ...binding,
              footprint: [...binding.footprint, { kind: "file" as const, path: input.to.out }],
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
              p.adoptStepId,
            );
            return { result };
          }),
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.dialogs": defineCommand(
      { key: "instances.dialogs", input: commands["instances.dialogs"].input },
      {
        bind: (input, ctx) => bindControl(getConfig(), ctx, input, input.session),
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
        run: (p, step) => startSession(step, p),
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
        run: (p, step) => openDocument(getConfig(), deps, p, step),
      },
    ),
  };
}
