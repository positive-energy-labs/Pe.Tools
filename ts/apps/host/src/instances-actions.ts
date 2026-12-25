import {
  cloudVersionSchema,
  nativeProcessSchema,
  sameOpenFence,
  instancesLaunchSchema,
  instancesStartSchema,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type NativeProcess,
  type OpenPlan,
  type SdkSessionSelection,
} from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { HostOps } from "@pe/host-contracts/generated";
import {
  docCloseArgv,
  docDownloadArgv,
  docListArgv,
  docOpenArgv,
  docSaveArgv,
  seatAcquireArgv,
  seatReleaseArgv,
  sessionDialogsArgv,
  sessionHrArgv,
  sessionListArgv,
  sessionResetArgv,
  sessionStartArgv,
  sessionStopArgv,
  type ControlledObservation,
  type DocDownloadResult,
  type DocListResult,
  type DocumentInfo,
  type Envelope,
  type Resolved,
  type SeatAcquireResult,
  type SeatReleaseResult,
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
import { Effect, Option } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, constants, copyFile, lstat, mkdir, realpath } from "node:fs/promises";
import { unescape } from "node:querystring";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import {
  SDK_REQUEST_ID as REQUEST_ID,
  runPeRevitCliWithConfig,
  sdkEnvelope as sdkEnvelopeEffect,
  type SdkCliLaunchConfig,
} from "./local/index.ts";
import {
  MachineOwner,
  receiptProcessOf,
  sessionMayBeLive,
  type AttachmentRead,
} from "./machine.ts";
import { resolveRecent } from "./revit-home.ts";
import { documentCensus, sdkDocumentActSchema } from "./sdk-document-identity.ts";
import { resolveStartProject } from "./session-route.ts";

const isCloudSource = (source: string) => /^(cld:\/\/|cloud:)/i.test(source);

export type InstancesActionDependencies = {
  config?: DesktopHostConfigValue;
  peaWork?: string;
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
    readonly openDocuments?: string;
    readonly says?: string;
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

const lifecycleRoster = Effect.fnUntraced(function* (problem: string) {
  const machine = yield* Effect.serviceOption(MachineOwner);
  if (Option.isNone(machine))
    return yield* productRefusal("Machine census is unavailable.", problem);
  return yield* machine.value
    .roster()
    .pipe(
      Effect.mapError((error) =>
        productRefusal(error instanceof Error ? error.message : String(error), problem),
      ),
    );
});

export const verifyDesktopDocumentFence = (
  proc: { readonly pid: number; readonly processStartUtc: string },
  document: DocumentActTarget,
): Effect.Effect<void, { readonly message: string }> =>
  lifecycleRoster("lifecycle.fence").pipe(
    Effect.flatMap((roster) =>
      productTry("lifecycle.fence", () => assertLifecycleAct(roster, proc, document)),
    ),
  );

type BindScope = DocumentActTarget | "process-only" | "process-if-silent";

const observeLifecycle = Effect.fn("Instances.observeLifecycle")(
  function* (
    config: SdkCliLaunchConfig,
    ctx: BindContext,
    selection?: SdkSessionSelection,
    expected?: NativeProcess,
    scope?: BindScope,
    implicitOriginal = false,
  ) {
    const document = typeof scope === "string" ? undefined : scope;
    const footprint: Footprint = [];
    const consumes: Consumed[] = [];
    if (!selection) return { target: null, row: null, documents: null, footprint, consumes };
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
    const silent = controlled ? !bridge : row.bridge.bridge !== "answering";
    const processOnly = scope === "process-only" || (scope === "process-if-silent" && silent);
    if (silent && !processOnly)
      return yield* productRefusal("The selected Revit is not answering with a complete census");
    const target: Target = {
      process,
      selection,
      expectSession: controlled
        ? yield* productTry("sdk.receipt", () => sessionReceiptPath(row))
        : null,
    };
    const documents = processOnly
      ? null
      : document || !bridge
        ? yield* listDocuments(config, selection, process)
        : bridge;
    const roster = yield* lifecycleRoster("lifecycle.ungranted-documents");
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
    const alias = `${process.pid}:${process.processStartUtc}`;
    const session = attached?.session ?? alias;
    for (const name of new Set([session, alias]))
      footprint.push({ kind: "session", session: name });
    consumes.push({
      kind: "incarnation",
      probe: { target: ctx.target ?? { kind: "host" }, process },
      expected: true,
    });
    if (!documents) return { target, row, documents, footprint, consumes };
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
    for (const { key } of document ? [document] : census) footprint.push({ kind: "document", key });
    if (!document) consumes.push({ kind: "census", probe: { session, process }, expected: census });
    return { target, row, documents, footprint, consumes };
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
  readonly openDocuments?: string;
};

const bindControl = <I>(
  config: SdkCliLaunchConfig,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  scope?: BindScope,
): Effect.Effect<Bound<ControlPrepared<I>>, Refused> =>
  Effect.gen(function* () {
    const { target, footprint, consumes } = yield* observeLifecycle(
      config,
      ctx,
      session.selection,
      session.process,
      scope,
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

const lastOpenDocuments = Effect.fnUntraced(function* ({ pid, processStartUtc }: NativeProcess) {
  const machine = yield* Effect.serviceOption(MachineOwner);
  const read = Option.getOrUndefined(machine)
    ?.current()
    .revit.sessions?.find(({ row }) => {
      const process = receiptProcessOf(row);
      return process?.pid === pid && process.processStartUtc === processStartUtc;
    });
  if (!read?.documents || !read.documentsLeg.observedAtUtc)
    return "The open documents could not be confirmed, and Pe.Tools has no earlier reading of them.";
  const names = read.documents.map((doc) => doc.title ?? doc.path ?? "Untitled document");
  return `The open documents could not be confirmed. Last read at ${read.documentsLeg.observedAtUtc}: ${names.join(", ") || "none open"}.`;
});

const bindDiscard = Effect.fnUntraced(function* <I>(
  config: SdkCliLaunchConfig,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  discards: boolean,
) {
  const bound = yield* bindControl(
    config,
    ctx,
    input,
    session,
    discards ? "process-if-silent" : undefined,
  );
  if (bound.consumes.some((item) => item.kind === "census")) return bound;
  const openDocuments = yield* lastOpenDocuments(bound.prepared.target.process);
  return { ...bound, prepared: { ...bound.prepared, openDocuments } };
});

const didNotClose = Effect.fnUntraced(function* (ctx: BindContext, process: NativeProcess) {
  const receipts = yield* ctx.readReceipts({}).pipe(
    Effect.tapCause((cause) => Effect.logWarning("Stop receipts are unreadable", cause)),
    Effect.catchCause(() => Effect.succeed([])),
  );
  const last = receipts.find(({ key, input }) => {
    if (key !== "instances.stop") return false;
    const { force, session } = commands[key].input.safeParse(input).data ?? {};
    return (
      force === false &&
      session?.process.pid === process.pid &&
      session.process.processStartUtc === process.processStartUtc
    );
  });
  if (!last || last.state === "unknown" || !("error" in last)) return false;
  return last.error.includes("session.stop-blocked");
});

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
  openDocuments?: string,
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
        ...(openDocuments ? { openDocuments } : {}),
      },
      stepId,
    );
  });

const discardReceipt = (result: unknown, openDocuments?: string) => ({
  result: openDocuments ? { ...(result as object), openDocuments } : result,
});

const acquireDialogSeat = Effect.fn("Instances.acquireDialogSeat")(function* (
  config: SdkCliLaunchConfig,
  pid: number,
  hwnd: string,
) {
  const { result } = yield* sdkRead<SeatAcquireResult>(
    config,
    seatAcquireArgv({
      actor: "Pe.Tools",
      hwnd,
      pid: String(pid),
      holderPid: String(process.pid),
      deadline: "15s",
    }),
    "2 minutes",
  );
  if (result.status === "acquired" && result.leaseId) return result.leaseId;
  const { lease } = result;
  const why = lease
    ? `the seat is leased to '${lease.actor}' until ${lease.expiresUtc}`
    : (result.detail ?? result.code ?? "the SDK granted no seat lease");
  return yield* productRefusal(
    `Nothing was dismissed: ${why}. Answer the dialog in Revit, or try again once the seat is free.`,
    result.code ?? "seat.lease-refused",
  );
});

const releaseDialogSeat = (config: SdkCliLaunchConfig, lease: string) =>
  sdkRead<SeatReleaseResult>(config, seatReleaseArgv({ lease, deadline: "15s" }), "2 minutes").pipe(
    Effect.flatMap(({ result }) =>
      result.status === "released"
        ? Effect.void
        : Effect.logWarning(`Seat lease was not released: ${result.detail ?? result.code}`),
    ),
    Effect.catch((error) => Effect.logWarning(`Seat lease was not released: ${error.message}`)),
  );

type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;
type InstancesStart = z.infer<typeof instancesStartSchema>;
type CloudVersion = z.infer<typeof cloudVersionSchema>;
type CopyEvidence = { path: string; sha256: string; bytes: number; storageId?: string };
type LaunchPrepared = {
  target: Target | null;
  start: InstancesStart | null;
  launch: InstancesLaunch | null;
  plan: PlannedOpen | null;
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

type PlannedOpen = OpenPlan & {
  args: Pick<
    NonNullable<Parameters<typeof docOpenArgv>[0]>,
    "source" | "template" | "detach" | "upgrade" | "unsynced" | "links" | "reload" | "expectDoc"
  >;
};
type SessionRow = Effect.Success<ReturnType<typeof observeLifecycle>>["row"];

const revitWords = (row: SessionRow, start: InstancesStart | null) => {
  if (!row)
    return start?.owner === "pea"
      ? `a new background Revit ${start.year}`
      : `a new Revit ${start?.year}`;
  const name = row.case === "controlled-active" ? row.id : `process ${row.process.pid}`;
  return `${row.shape.posture === "background" ? "the background " : ""}Revit ${row.year} (${name})`;
};

const cloudTitle = (source: string) =>
  unescape(source.replace(/^cloud:/i, "").replace(/^.*\//, "")).replace(/^\{[^}]*\}/, "");

function openWords(
  launch: InstancesLaunch,
  where: string,
): { says: string; args: PlannedOpen["args"] } {
  const { source, upgrade, links } = launch;
  const cloud = isCloudSource(source);
  if (launch.copy)
    return {
      says: `${launch.cloudVersion ? `Downloads the chosen saved version of the cloud model ${cloudTitle(source)}` : `Copies ${source}`} and opens that copy in ${where}, detached if Revit then finds it is workshared, so nothing can be synchronized back and the original is not changed.`,
      args: { upgrade, links: launch.cloudVersion ? "refuse" : links },
    };
  const { reload, template, detach, unsynced } = launch;
  if (reload)
    return {
      says: `Brings the latest changes from central into the model already open in ${where}.`,
      args: {
        source: reload.fence.openId,
        reload: true,
        detach,
        upgrade,
        links,
        expectDoc: reload,
      },
    };
  if (template)
    return {
      says: `Creates a new unsaved document from the template ${source} in ${where}.`,
      args: { template: source, detach, upgrade, links, expectDoc: "new" },
    };
  if (cloud) {
    const title = cloudTitle(source);
    if (detach || upgrade)
      throw productRefusal(
        `Nothing was opened. ${title} is a cloud model, and Revit cannot open one ${detach ? "detached" : "with an upgrade"}.`,
        "open.cloud",
      );
    if (!unsynced)
      throw productRefusal(
        `Nothing was opened. Choose what happens to work on this computer that was never synchronized to ${title}: unsynced "keep" opens this computer's copy with that work in it, and unsynced "discard" drops that work and opens the latest from the cloud.`,
        "open.unsynced",
      );
    return {
      says:
        unsynced === "keep"
          ? `Opens this computer's copy of the cloud model ${title} in ${where}, and keeps any work in it that was never synchronized.`
          : `Drops any work on this computer that was never synchronized to the cloud model ${title} and opens the latest from the cloud in ${where}; the dropped work cannot be recovered.`,
      args: { source, unsynced, links, expectDoc: "absent" },
    };
  }
  const family = /\.r(fa|ft)$/i.test(source);
  if (unsynced || (family && detach))
    throw productRefusal(
      `Nothing was opened. ${unsynced ? `Unsynced belongs to a cloud model, and ${source} is not one` : `${source} is a family, so it has no central to detach from`}.`,
      "open.local",
    );
  return {
    says: family
      ? `Opens ${source} in ${where}.`
      : detach
        ? `Opens a detached copy of ${source} in ${where}, so nothing done there can be synchronized back and the file keeps any work in it that was never synchronized; if the file is not workshared there is nothing to detach, and Revit may open the original and report a failure.`
        : `Opens ${source} in ${where}; if it is workshared it stays attached to its central and keeps any work in it that was never synchronized, and if it is the central itself, Revit opens the central directly and makes no local copy.`,
    args: { source, detach, upgrade, links, expectDoc: "absent" },
  };
}

function planOpen(
  launch: InstancesLaunch,
  row: SessionRow,
  documents: readonly DocumentInfo[] | null,
): PlannedOpen {
  const start = "start" in launch.into ? launch.into.start : null;
  const where = revitWords(row, start);
  const { says, args } = openWords(launch, where);
  const source = args.source?.toLowerCase();
  const held =
    source &&
    !args.reload &&
    documents?.find((doc) =>
      doc.isCloud
        ? [doc.projectGuid, doc.modelGuid].every((id) => id && source.includes(id.toLowerCase()))
        : !doc.isDetached && doc.path?.toLowerCase() === source,
    );
  if (held)
    throw productRefusal(
      `Nothing was opened. ${held.title ?? launch.source} is already open in ${where}.`,
      "open.already-open",
    );
  const whole = [
    says,
    args.upgrade && "It is upgraded to that Revit's year, and saving makes that permanent.",
    args.links === "refuse" && "It is refused if a linked file is missing.",
    row?.case === "observed-active" && "Pe.Tools takes control of that Revit window first.",
  ]
    .filter(Boolean)
    .join(" ");
  const id = createHash("sha256")
    .update(JSON.stringify([whole, args]))
    .digest("hex");
  return { id, says: whole, args };
}

const planLaunch = Effect.fn("Instances.planLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  input: InstancesLaunch,
) {
  const original = input.copy ? null : input;
  const start = "start" in input.into ? input.into.start : null;
  const selection = "session" in input.into ? input.into.session : undefined;
  if (original?.reload && !selection)
    return yield* productRefusal("Reload requires an existing Revit session", "stale-fence");
  const observed = yield* observeLifecycle(
    config,
    ctx,
    selection,
    undefined,
    original?.reload,
    original?.copy === undefined && !original?.template && !original?.reload,
  );
  let { source } = input;
  if (/^recent:/i.test(source)) {
    const year = start?.year ?? String(observed.row?.year);
    source = yield* runPeRevitCliWithConfig(config, docListArgv({ recent: true, year })).pipe(
      Effect.map((text) => JSON.parse(text).result?.recents ?? []),
      Effect.flatMap((recents) =>
        productTry("open.recent", () => resolveRecent(recents, input.source)),
      ),
      Effect.mapError((error) =>
        error instanceof Refused ? error : productRefusal(error.message, "open.recent"),
      ),
    );
  }
  if (isAbsolute(source))
    yield* productIO("open.missing", () => access(source, constants.R_OK)).pipe(
      Effect.mapError(() =>
        productRefusal(
          `Nothing was opened. ${source} is not there, or this computer cannot read it.`,
          "open.missing",
        ),
      ),
    );
  const launch = { ...input, source };
  const plan = yield* productTry("open.plan", () =>
    planOpen(launch, observed.row, observed.documents),
  );
  if (input.plan !== undefined && input.plan !== plan.id)
    return yield* productRefusal(
      `Nothing was opened, because what opening would do has changed. Now: ${plan.says}`,
      "open.plan-changed",
    );
  return { ...observed, start, launch, plan };
});

const bindLaunch = Effect.fn("Instances.bindLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  start: InstancesStart | null,
  planned: Effect.Success<ReturnType<typeof planLaunch>> | null,
): Effect.fn.Return<Bound<LaunchPrepared>, Refused> {
  const { target, footprint, consumes, launch, plan } = planned ?? {
    target: null,
    footprint: [] as Footprint,
    consumes: [] as Consumed[],
    launch: null,
    plan: null,
  };
  const id = start && (launch?.copy || start.owner === "pea") ? `pea-${randomUUID()}` : undefined;
  if (start) footprint.push({ kind: "session", session: id ?? `new:${ctx.admissionId}` });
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
      plan,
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

async function prepareCopyRoot(path: string) {
  const root = dirname(path);
  await ensureCopyHome(dirname(root));
  await mkdir(root);
  await plainPath(root, true);
}

async function copyDocument(p: LaunchPrepared): Promise<CopyEvidence> {
  const path = p.destination!;
  const { source } = p.launch!;
  await prepareCopyRoot(path);
  await plainPath(source);
  await copyFile(source, path, constants.COPYFILE_EXCL);
  return verifyCopy(path, p.sha256);
}

const downloadCopy = Effect.fn("Instances.downloadCopy")(function* (
  step: StepRunner,
  target: Target,
  path: string,
  source: string,
  version: CloudVersion,
) {
  yield* productIO("file.copy", () => prepareCopyRoot(path));
  const { result: downloaded, resolved } = yield* runSdkStep<Envelope<DocDownloadResult>>(
    step,
    "instances.open.download",
    {
      keepEnvelope: true,
      argv: docDownloadArgv({ ...target.selection, ...version, source, out: path }),
    },
  );
  if (
    resolved?.pid !== target.process.pid ||
    resolved.processStartUtc !== target.process.processStartUtc ||
    downloaded.projectId !== version.projectId ||
    downloaded.itemId !== version.itemId ||
    downloaded.version.id !== version.versionId ||
    relative(path, downloaded.hostPath)
  )
    return yield* productRefusal(
      `The SDK download did not attest the requested version at ${path}. Inspect it before retrying.`,
    );
  const copy = yield* productIO("file.verify", () =>
    verifyCopy(downloaded.hostPath, downloaded.sha256),
  );
  return { ...copy, storageId: downloaded.storageId };
});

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

const inspectCopy = Effect.fn("Instances.inspectCopy")(function* (
  step: StepRunner,
  target: Target,
  copy: CopyEvidence,
) {
  const { process, selection } = target;
  const key = "instances.inspect-copy";
  for (let attempt = 0; attempt < 40; attempt++) {
    const roster = yield* lifecycleRoster("copy.roster");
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
  p: LaunchPrepared,
  step: StepRunner,
) {
  const spec = p.launch!;
  const { id, says, args } = p.plan!;
  const cloudVersion = spec.copy ? spec.cloudVersion : undefined;
  const local =
    spec.copy && !cloudVersion ? yield* productIO("file.copy", () => copyDocument(p)) : undefined;
  const started = p.start ? yield* startSession(step, p, local) : undefined;
  const target = started?.target ?? p.target!;
  const copy = cloudVersion
    ? yield* downloadCopy(step, target, p.destination!, spec.source, cloudVersion)
    : local;
  const selected = yield* controlledRequest(step, "instances.open", target);
  const opened = copy?.path ?? spec.source;
  const reload = spec.copy ? undefined : spec.reload;
  const detach = copy ? yield* inspectCopy(step, target, copy) : args.detach;
  const answer = yield* runSdkStep<Envelope<DocOpResult>>(step, "instances.open", {
    expectSession: selected.expectSession,
    keepEnvelope: true,
    ...(reload ? { document: reload, process: target.process } : {}),
    says,
    argv: docOpenArgv({
      ...selected,
      ...args,
      ...(copy && {
        source: opened,
        detach,
        window: detach ? "headless" : undefined,
        expectDoc: detach ? "new" : "absent",
      }),
    }),
  });
  const { result: document, resolved } = answer;
  const result = {
    plan: { id, says },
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
    native.centralPath !== document.document.centralPath ||
    (native.centralPath !== null &&
      !(
        detach === true &&
        document.document.central === "detached" &&
        native.centralPath === ""
      )) ||
    native.source !== act.key ||
    document.document.source !== act.key ||
    [document.document.path, native.path].some((path) =>
      path === null ? !native.isDetached : relative(opened, path) !== "",
    )
  )
    return yield* productRefusal(
      `Revit did not confirm an independent opening of ${opened}. Inspect the session and copy before continuing.`,
    );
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
            (s) =>
              getConfig().lane === "installed"
                ? sessionResetArgv({ ...s, unsaved: p.input.unsaved, restart: true })
                : sessionHrArgv({ ...s, restart: true, unsaved: p.input.unsaved }),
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
        bind: (input, ctx) =>
          bindDiscard(getConfig(), ctx, input, input.session, input.unsaved === "discard"),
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
            p.openDocuments,
          ).pipe(Effect.map((result) => discardReceipt(result, p.openDocuments))),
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
            const discards = input.force && input.unsaved === "discard";
            const bound = yield* bindDiscard(config, ctx, input, input.session, discards);
            const answers = bound.consumes.some((item) => item.kind === "census");
            if (!input.force || !answers || (yield* didNotClose(ctx, input.session.process)))
              return bound;
            Option.getOrUndefined(yield* Effect.serviceOption(MachineOwner))?.notify();
            return yield* productRefusal(
              "Revit answers again, so nothing was stopped. Stop it normally: save first, or discard edits.",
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
            p.adoptStepId,
            p.openDocuments,
          ).pipe(Effect.map((result) => discardReceipt(result, p.openDocuments)));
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
        bind: (input, ctx) => bindControl(getConfig(), ctx, input, input.session, "process-only"),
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
            const { pid } = p.target.process;
            const { hwnd } = p.input;
            const expectDialog = dlg.windows.find((w) => w.handle === hwnd)?.identity
              ?.observationId;
            if (!expectDialog)
              return yield* productRefusal(
                "Nothing was dismissed: this dialog is no longer open. Read the dialogs again.",
                "session.dialog-identity-stale",
              );
            const result = yield* Effect.acquireUseRelease(
              acquireDialogSeat(config, pid, hwnd),
              (lease) =>
                runSdkStep(step, "instances.dialogs", {
                  argv: sessionDialogsArgv({
                    pid,
                    hwnd,
                    dismiss: true,
                    lease,
                    expectDialog,
                    expectSession: dlg.expectSession ?? undefined,
                    requestId: REQUEST_ID,
                  }),
                }),
              (lease) => releaseDialogSeat(config, lease),
            );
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
    "instances.plan-open": defineCommand(
      { key: "instances.plan-open", input: commands["instances.plan-open"].input },
      {
        bind: (input, ctx) =>
          planLaunch(getConfig(), ctx, input).pipe(
            Effect.map(({ plan: { id, says } }) => ({
              prepared: { id, says },
              target: ctx.target,
              claims: [],
              consumes: [],
              footprint: [],
            })),
          ),
        run: (plan) => Effect.succeed({ result: plan }),
      },
    ),
    "instances.open": defineCommand(
      { key: "instances.open", input: commands["instances.open"].input },
      {
        bind: (input, ctx) =>
          planLaunch(getConfig(), ctx, input).pipe(
            Effect.flatMap((planned) => bindLaunch(getConfig(), ctx, deps, planned.start, planned)),
          ),
        run: (p, step) => openDocument(getConfig(), p, step),
      },
    ),
  };
}
