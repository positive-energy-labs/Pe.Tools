import {
  capabilityRecentSchema,
  cloudVersionSchema,
  dialogWords,
  instancesLaunchSchema,
  instancesStartSchema,
  mapSdkCustody,
  isCloudSource,
  parseCloudSource,
  nativeProcessSchema,
  sameOpenFence,
  type CapabilityRecent,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type NativeProcess,
  type OpenPlan,
  type SdkSessionSelection,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import type { HostOps } from "@pe/host-contracts/generated";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  formatProcessStartUtc,
  parseProcessStartUtcToTicks,
} from "@pe/host-contracts/node/service-identity";
import type {
  CloudDownloadResult,
  OpenFence as SdkOpenFence,
  PublicSessionObservation,
  SeatActionResult,
  SessionStartResult,
  TrackedDocumentSummary,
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
import { access, constants, copyFile, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { unescape } from "node:querystring";
import { z } from "zod";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { resolveSessionLaunchSpec } from "./local/installed-app.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  RevitOperatorClient,
  sessionOwnedByConfig,
  type RevitOperatorService,
} from "./local/revit-transport.ts";
import { MachineOwner, processOf, sessionMayBeLive, type AttachmentRead } from "./machine.ts";
import { findRevit, readDialogs } from "./revit-dialogs.ts";
import { resolveRecent } from "./revit-home.ts";
import { documentCensus } from "./sdk-document-identity.ts";
import { resolveStartProject } from "./session-route.ts";

export type InstancesActionDependencies = {
  config?: DesktopHostConfigValue;
  operator?: RevitOperatorService;
  peaWork?: string;
};

const requireOperator = (deps: InstancesActionDependencies) =>
  Effect.gen(function* () {
    if (deps.operator) return deps.operator;
    const fromCtx = yield* Effect.serviceOption(RevitOperatorClient);
    if (Option.isSome(fromCtx)) return fromCtx.value;
    return yield* productRefusal(
      "Revit operator stdio client is unavailable.",
      "sdk.unavailable",
      503,
    );
  });

const operatorCall = <T>(
  run: (signal: AbortSignal) => Promise<T>,
  problem: RefusalCode = "sdk.read",
): Effect.Effect<T, Refused> =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      productRefusal(error instanceof Error ? error.message : String(error), problem, 503),
  });

const runOperatorStep = <T = unknown>(
  step: StepRunner,
  key: string,
  input: {
    readonly rpc:
      | "session.start"
      | "session.stop"
      | "session.reset"
      | "session.hr"
      | "docs.open"
      | "docs.close"
      | "docs.save"
      | "docs.reload"
      | "cloud.download"
      | "seat.dismiss"
      | "seat.press"
      | "sessions.list";
    readonly pipeName?: string;
    readonly params: unknown;
    readonly document?: DocumentActTarget;
    readonly process?: { readonly pid: number; readonly processStartUtc: string };
    readonly expectedProcess?: {
      readonly pid: number;
      readonly startTimeUtcTicks?: string;
      readonly executablePath?: string;
    };
    readonly copy?: CopyEvidence;
    readonly openDocuments?: string;
    readonly says?: string;
  },
  requestId?: string,
): Effect.Effect<T, Refused> =>
  step.contributed({ kind: "pe-revit-operator", key, input, requestId }).pipe(
    Effect.flatMap(stepResult),
    Effect.map((v) => v as T),
  );

const recoverControlStep = (p: { readonly stepId: string }, recovery: StepRecovery) =>
  Effect.gen(function* () {
    const finalStep = yield* recovery.contributedOpState("pe-revit-operator", p.stepId);
    const result = yield* stepResult({ ...finalStep, stepId: p.stepId });
    return { result };
  });

type Incarnation = { selection: SdkSessionSelection; process: NativeProcess };
type Target = Incarnation & {
  readonly launchId: string;
  readonly custody: "controlled" | "observed";
  readonly pipeName: string | null;
};

async function hashFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

export function docSummaryToAct(doc: TrackedDocumentSummary): DocumentActTarget {
  return {
    key: doc.key.id as DocumentActTarget["key"],
    fence: {
      incarnationId: doc.fence.openIncarnationId,
      openId: String(doc.fence.openSequence),
      keyEpoch: doc.fence.keyEpoch ?? 0,
    },
  };
}

function sameProcessStartUtc(a: string, b: string): boolean {
  if (a === b) return true;
  const ticksA = parseProcessStartUtcToTicks(a);
  const ticksB = parseProcessStartUtcToTicks(b);
  if (ticksA && ticksB) return ticksA === ticksB;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  return Number.isFinite(msA) && msA === msB;
}

function processGone(
  sessions: readonly PublicSessionObservation[],
  expected: Incarnation["process"],
): boolean {
  return sessions.every((row) => {
    if (!sessionMayBeLive(row)) return true;
    const proc = processOf(row);
    return (
      proc !== null &&
      (proc.pid !== expected.pid ||
        !sameProcessStartUtc(proc.processStartUtc, expected.processStartUtc))
    );
  });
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

const lifecycleRoster = Effect.fnUntraced(function* (problem: RefusalCode) {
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
    config: DesktopHostConfigValue,
    operator: RevitOperatorService,
    ctx: BindContext,
    selection?: SdkSessionSelection,
    expected?: NativeProcess,
    scope?: BindScope,
    options: { readonly requireControlled?: boolean; readonly implicitOriginal?: boolean } = {},
  ) {
    const document = typeof scope === "string" ? undefined : scope;
    const footprint: Footprint = [];
    const consumes: Consumed[] = [];
    if (!selection) return { target: null, row: null, documents: null, footprint, consumes };
    const all = yield* operatorCall((signal) => operator.listSessions(undefined, signal));
    const matched = all.filter((obs) => {
      if (!sessionMayBeLive(obs)) return false;
      if ("id" in selection) return obs.launchId === selection.id;
      return obs.process?.pid === selection.pid;
    });
    const [row] = matched;
    if (matched.length !== 1 || !row || !row.process)
      return yield* productRefusal(
        "The SDK cannot verify one eligible session matching this selection and process",
      );
    const custody = mapSdkCustody(row.custody);
    if (options.requireControlled && custody !== "controlled")
      return yield* productRefusal(
        "This Revit session is user-owned (observed only); Pe.Tools cannot stop, reset, or control it.",
        "custody.refused",
        403,
      );
    if (!sessionOwnedByConfig(row, config))
      return yield* productRefusal(
        "This Revit session belongs to a different Pe.Tools runtime.",
        "runtime.owner-mismatch",
        409,
      );
    const procRef = processOf(row)!;
    if (
      expected &&
      (procRef.pid !== expected.pid ||
        !sameProcessStartUtc(procRef.processStartUtc, expected.processStartUtc))
    )
      return yield* productRefusal(
        "The SDK cannot verify the original process incarnation for this session.",
      );
    if (options.implicitOriginal && row.shape === "isolated" && custody === "controlled")
      return yield* productRefusal(
        "Choose copy:false to open the original here, or copy:true with into.start.",
      );
    const process = yield* productTry("sdk.process", () =>
      nativeProcessSchema.parse({
        ...procRef,
        executable: row.process?.executablePath ?? "Revit.exe",
      }),
    );
    const pipeName = findPeProduct(row)?.pipeName ?? null;
    const processOnly = scope === "process-only" || (scope === "process-if-silent" && !pipeName);
    if (!pipeName && !processOnly)
      return yield* productRefusal("The selected Revit is not answering with a ready pipe.");
    const target: Target = {
      process,
      selection,
      launchId: row.launchId,
      custody,
      pipeName,
    };
    const documents =
      processOnly || !pipeName
        ? null
        : yield* operatorCall(
            async (signal) =>
              (await operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID).listDocs(signal)).documents,
          );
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
    if (
      document &&
      !documents.some((doc) => String(doc.fence.openSequence) === document.fence.openId)
    )
      return yield* productRefusal("The SDK document lifetime is not open in the original process");
    const census = yield* productTry("lifecycle.ungranted-documents", () => {
      const acts = documents.map(docSummaryToAct);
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
  readonly documents?: readonly TrackedDocumentSummary[] | null;
  readonly openDocuments?: string;
};

const bindControl = <I>(
  config: DesktopHostConfigValue,
  operator: RevitOperatorService,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  scope?: BindScope,
  requireControlled = true,
): Effect.Effect<Bound<ControlPrepared<I>>, Refused> =>
  Effect.gen(function* () {
    const { target, documents, footprint, consumes } = yield* observeLifecycle(
      config,
      operator,
      ctx,
      session.selection,
      session.process,
      scope,
      { requireControlled },
    );
    if (!target) return yield* productRefusal("The original SDK process is unavailable");
    return {
      prepared: {
        target,
        input,
        stepId: randomUUID(),
        documents,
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
      const proc = processOf(row);
      return proc?.pid === pid && sameProcessStartUtc(proc.processStartUtc, processStartUtc);
    });
  if (!read?.documents || !read.documentsLeg.observedAtUtc)
    return "The open documents could not be confirmed, and Pe.Tools has no earlier reading of them.";
  const names = read.documents.map(
    (doc) => doc.key.title ?? doc.key.modelPath ?? "Untitled document",
  );
  return `The open documents could not be confirmed. Last read at ${read.documentsLeg.observedAtUtc}: ${names.join(", ") || "none open"}.`;
});

const bindDiscard = Effect.fnUntraced(function* <I>(
  config: DesktopHostConfigValue,
  operator: RevitOperatorService,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  discards: boolean,
) {
  const bound = yield* bindControl(
    config,
    operator,
    ctx,
    input,
    session,
    discards ? "process-if-silent" : undefined,
    true,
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
      sameProcessStartUtc(session.process.processStartUtc, process.processStartUtc)
    );
  });
  if (!last || last.state === "unknown" || !("error" in last)) return false;
  return last.error.includes("session.stop-blocked") || last.error.includes("unsaved");
});

const discardReceipt = (result: unknown, openDocuments?: string) => ({
  result: openDocuments ? { ...(result as object), openDocuments } : result,
});

const acquireDialogSeat = Effect.fn("Instances.acquireDialogSeat")(function* (
  operator: RevitOperatorService,
  pid: number,
  hwndHex: string,
) {
  const lease = yield* operatorCall(
    (signal) =>
      operator.seatAcquire(
        {
          holder: "Pe.Tools",
          ttlSeconds: 30,
          targetPid: pid,
          targetHwndHex: hwndHex,
          indicatorLabel: "Pe.Tools",
        },
        signal,
      ),
    "seat.lease-refused",
  );
  if (!lease.leaseId || lease.revoked) {
    return yield* productRefusal(
      `Nothing was answered: ${lease.revokeReason ?? "the SDK granted no seat lease"}.`,
      "seat.lease-refused",
    );
  }
  return lease.leaseId;
});

const releaseDialogSeat = (operator: RevitOperatorService, leaseId: string) =>
  Effect.tryPromise({
    try: (signal) => operator.seatRelease(leaseId, signal),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  }).pipe(
    Effect.catch((msg) => Effect.logWarning(`Seat lease was not released: ${msg}`)),
    Effect.asVoid,
  );

type InstancesAnswer = z.output<(typeof commands)["instances.answer"]["input"]>;

const bindAnswer = Effect.fn("Instances.bindAnswer")(function* (
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  ctx: BindContext,
  input: InstancesAnswer,
) {
  const { selection, process: expected } = input.session;
  const { process, launchId } = yield* productIO("session.gone", () =>
    findRevit(operator, config, selection, AbortSignal.timeout(15_000)),
  );
  if (
    process.pid !== expected.pid ||
    !sameProcessStartUtc(process.processStartUtc, expected.processStartUtc)
  )
    return yield* productRefusal(
      `Nothing was answered: that Revit has ended and another took its place. Read op:instances.read ${JSON.stringify({ read: "dialogs", session: selection })} and send its process.`,
      "session.replaced",
    );
  const names = [`${process.pid}:${process.processStartUtc}`, ...(launchId ? [launchId] : [])];
  return {
    prepared: input,
    target: ctx.target,
    claims: [],
    consumes: [
      {
        kind: "incarnation" as const,
        probe: { target: ctx.target ?? { kind: "host" }, process },
        expected: true as const,
      },
    ],
    footprint: names.map((session) => ({ kind: "session" as const, session })),
  };
});

const answerDialog = Effect.fn("Instances.answerDialog")(function* (
  operator: RevitOperatorService,
  config: DesktopHostConfigValue,
  input: InstancesAnswer,
  step: StepRunner,
) {
  const { pid } = input.session.process;
  const reading = `op:instances.read ${JSON.stringify({ read: "dialogs", session: { pid } })}`;
  const read = Effect.promise((signal) => readDialogs(operator, config, pid, signal));
  const before = yield* read;
  if (!before.dialogs)
    return yield* productRefusal(
      `Nothing was answered: ${before.dialogsUnread} Try ${reading} again.`,
      "session.dialogs-unread",
    );
  const window = before.dialogs.find((row) => Number(row.hwndHex) === Number(input.hwnd));
  if (!window)
    return yield* productRefusal(
      `Nothing was answered: window ${input.hwnd} is no longer open. ${
        before.dialogs.length
          ? `Open now: ${before.dialogs.map((row) => dialogWords([row])).join("; ")}.`
          : `This Revit has no dialog open. Read it again with ${reading}.`
      }`,
      "session.dialog-identity-stale",
    );
  const { hwndHex, title, bodyText, addin } = window;
  const params = { pid, hwndHex, expectedObservationDigest: window.observationDigest };
  const sent = yield* Effect.acquireUseRelease(
    acquireDialogSeat(operator, pid, hwndHex),
    (leaseId) =>
      runOperatorStep<SeatActionResult>(
        step,
        "instances.answer",
        "press" in input
          ? { rpc: "seat.press", params: { ...params, leaseId, buttonText: input.press } }
          : { rpc: "seat.dismiss", params: { ...params, leaseId, action: "close" } },
      ),
    (leaseId) => releaseDialogSeat(operator, leaseId),
  );
  const after = yield* read;
  return {
    result: {
      window: { hwndHex, title, bodyText, ...(addin && { addin }) },
      answer: "press" in input ? { pressed: input.press } : { closed: true },
      disappeared: sent.verifiedDisappeared === true,
      remaining: after.dialogs,
      remainingUnread: after.dialogsUnread,
    },
  };
});

type InstancesLaunch = z.infer<typeof instancesLaunchSchema>;
type InstancesStart = z.infer<typeof instancesStartSchema>;
type CloudVersion = z.infer<typeof cloudVersionSchema>;
type CopyEvidence = { path: string; sha256: string; bytes: number; storageId?: string };
type LaunchPrepared = {
  target: Target | null;
  start: InstancesStart | null;
  launch: InstancesLaunch | null;
  plan: PlannedOpen | null;
  reloadFence?: SdkOpenFence;
  launchSpec?: ReturnType<typeof resolveSessionLaunchSpec>;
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
  args: {
    readonly source?: string;
    readonly template?: string;
    readonly detach?: boolean;
    readonly upgrade?: boolean;
    readonly unsynced?: string;
    readonly links?: string;
    readonly reload?: DocumentActTarget;
  };
};
type SessionRow = Effect.Success<ReturnType<typeof observeLifecycle>>["row"];

const revitWords = (row: SessionRow, start: InstancesStart | null) => {
  if (!row)
    return start?.owner === "pea"
      ? `a new background Revit ${start.year}`
      : `a new Revit ${start?.year}`;
  const name = row.launchId || `process ${row.process?.pid ?? ""}`;
  return row.shape === "isolated"
    ? `the background Revit ${row.revitMajorYear} (${name})`
    : `Revit ${row.revitMajorYear} (${name})`;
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
      args: { source: reload.fence.openId, reload, detach, upgrade, links },
    };
  if (template)
    return {
      says: `Creates a new unsaved document from the template ${source} in ${where}.`,
      args: { template: source, detach, upgrade, links },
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
      args: { source, unsynced, links },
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
    args: { source, detach, upgrade, links },
  };
}

function planOpen(
  launch: InstancesLaunch,
  row: SessionRow,
  documents: readonly TrackedDocumentSummary[] | null,
): PlannedOpen {
  const start = "start" in launch.into ? launch.into.start : null;
  const where = revitWords(row, start);
  const { says, args } = openWords(launch, where);
  const source = args.source?.toLowerCase();
  const held =
    source &&
    !args.reload &&
    documents?.find((doc) =>
      doc.key.cloudModelGuid
        ? [doc.key.cloudProjectGuid, doc.key.cloudModelGuid].every(
            (id) => id && source.includes(id.toLowerCase()),
          )
        : !doc.key.isDetached && doc.key.modelPath?.toLowerCase() === source,
    );
  if (held)
    throw productRefusal(
      `Nothing was opened. ${held.key.title ?? launch.source} is already open in ${where}.`,
      "open.already-open",
    );
  const whole = [
    says,
    args.upgrade && "It is upgraded to that Revit's year, and saving makes that permanent.",
    args.links === "refuse" && "It is refused if a linked file is missing.",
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
  operator: RevitOperatorService,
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
    operator,
    ctx,
    selection,
    undefined,
    original?.reload,
    {
      requireControlled: false,
      implicitOriginal: original?.copy === undefined && !original?.template && !original?.reload,
    },
  );
  const reloadFence = original?.reload
    ? observed.documents?.find(
        (doc) =>
          doc.key.id === original.reload!.key &&
          doc.fence.openIncarnationId === original.reload!.fence.incarnationId &&
          String(doc.fence.openSequence) === original.reload!.fence.openId,
      )?.fence
    : undefined;
  if (original?.reload && !reloadFence)
    return yield* productRefusal(
      "The observed SDK open fence for reload is unavailable.",
      "stale-fence",
    );
  let { source } = input;
  if (/^recent:/i.test(source)) {
    const revitState = config.revitState;
    const recents: readonly Pick<CapabilityRecent, "title" | "isCloud" | "path">[] =
      revitState.kind === "isolated"
        ? yield* productIO("open.recent", async () => {
            const raw = await readFile(revitState.recentsFile, "utf8").catch(() => "[]");
            return capabilityRecentSchema.array().parse(JSON.parse(raw));
          })
        : observed.target?.pipeName
          ? (yield* operatorCall(
              (signal) =>
                operator
                  .forPipe(observed.target!.pipeName!, PE_TOOLS_PRODUCT_ID)
                  .listCloudRecent({ signal }),
              "open.recent",
            )).entries.map((entry) => {
              const explicitTitle = entry.title?.trim();
              const normalizedLocal = entry.localPath ? entry.localPath.replace(/\\/g, "/") : "";
              const title =
                explicitTitle ||
                (normalizedLocal
                  ? basename(normalizedLocal, extname(normalizedLocal))
                  : entry.modelGuid);
              const region = entry.region ?? "US";
              return {
                title,
                isCloud: true,
                path: `cld://${region}/{${entry.projectGuid}}p/{${entry.modelGuid}}${encodeURIComponent(title)}.rvt`,
              };
            })
          : [];
    source = yield* productTry("open.recent", () => resolveRecent(recents, input.source));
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
  return { ...observed, start, launch, plan, reloadFence };
});

const bindLaunch = Effect.fn("Instances.bindLaunch")(function* (
  config: DesktopHostConfigValue,
  ctx: BindContext,
  deps: InstancesActionDependencies,
  start: InstancesStart | null,
  planned: Effect.Success<ReturnType<typeof planLaunch>> | null,
): Effect.fn.Return<Bound<LaunchPrepared>, Refused> {
  const { target, footprint, consumes, launch, plan, reloadFence } = planned ?? {
    target: null,
    footprint: [] as Footprint,
    consumes: [] as Consumed[],
    launch: null,
    plan: null,
    reloadFence: undefined,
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
      reloadFence,
      start,
      id,
      destination,
      sha256,
      launchSpec: start ? resolveSessionLaunchSpec(config, Number(start.year)) : undefined,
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
  version: CloudVersion,
) {
  if (!target.pipeName)
    return yield* productRefusal("Session has no ready pipe for cloud download.");
  yield* productIO("file.copy", () => prepareCopyRoot(path));
  const downloaded = yield* runOperatorStep<CloudDownloadResult>(step, "instances.open.download", {
    rpc: "cloud.download",
    pipeName: target.pipeName,
    params: {
      projectId: version.projectId,
      versionId: version.versionId,
      targetPath: path,
      overwrite: false,
    },
  });
  if (
    downloaded.versionId !== version.versionId ||
    (version.itemId && downloaded.itemId !== version.itemId) ||
    relative(path, downloaded.targetPath)
  )
    return yield* productRefusal(
      `The SDK download did not attest the requested version at ${path}. Inspect it before retrying.`,
    );
  return yield* productIO("file.verify", () =>
    verifyCopy(downloaded.targetPath, downloaded.sha256Hex),
  );
});

const startSession = Effect.fn("Instances.startSession")(function* (
  step: StepRunner,
  p: LaunchPrepared,
  copy?: CopyEvidence,
) {
  const { id, launchSpec, start } = p;
  const hasProject = Boolean(launchSpec?.projectPaths?.length);
  const result = yield* runOperatorStep<SessionStartResult>(
    step,
    p.launch ? "instances.open.start" : "instances.start",
    {
      rpc: "session.start",
      copy,
      params: {
        revitMajorYear: Number(start!.year),
        ...(id ? { launchId: id } : {}),
        ...(launchSpec?.projectPaths?.length ? { projectPaths: [...launchSpec.projectPaths] } : {}),
        ...(launchSpec?.products?.length ? { products: [...launchSpec.products] } : {}),
        snapshot: !!id && hasProject,
        allAddins: start!.addins === "on",
        background: start!.owner === "pea",
      },
    },
  );
  const { session } = result;
  if (
    !session.launchId ||
    (id && session.launchId !== id) ||
    session.revitMajorYear !== Number(start!.year) ||
    mapSdkCustody(session.custody) !== "controlled" ||
    !session.process
  )
    return yield* productRefusal("SDK start did not prove the requested controlled process");
  const processStartUtc = formatProcessStartUtc(session.process.startTimeUtcTicks);
  const pipeName =
    findPeProduct(session)?.pipeName ??
    result.readyReceipts[0]?.pipeName ??
    session.products[0]?.pipeName ??
    null;
  return {
    result,
    target: {
      selection: { id: session.launchId },
      launchId: session.launchId,
      custody: "controlled" as const,
      pipeName,
      process: yield* productTry("sdk.process", () =>
        nativeProcessSchema.parse({
          pid: session.process!.pid,
          processStartUtc,
          executable: session.process!.executablePath ?? "Revit.exe",
        }),
      ),
    },
  };
});

const inspectCopy = Effect.fn("Instances.inspectCopy")(function* (
  step: StepRunner,
  target: Target,
  copy: CopyEvidence,
) {
  const { process, selection, launchId } = target;
  const key = "instances.inspect-copy";
  for (let attempt = 0; attempt < 40; attempt++) {
    const roster = yield* lifecycleRoster("copy.roster");
    const matches = roster.filter(
      (s) =>
        s.session === launchId &&
        s.pid === process.pid &&
        s.processStartUtcUnixMs === Date.parse(process.processStartUtc),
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
      session: launchId,
      family: extname(copy.path) === ".rfa",
      sha256: copy.sha256,
    };
    const response = yield* step
      .native({
        key,
        sessionId: launchId,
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
  operator: RevitOperatorService,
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
  if (!target.pipeName) return yield* productRefusal("Target Revit session has no ready pipe.");
  const copy = cloudVersion
    ? yield* downloadCopy(step, target, p.destination!, cloudVersion)
    : local;
  const opened = copy?.path ?? spec.source;
  const reload = spec.copy ? undefined : spec.reload;
  const detach = copy ? yield* inspectCopy(step, target, copy) : args.detach;
  const cloudTarget =
    !reload && !args.template && !copy && isCloudSource(opened) ? parseCloudSource(opened) : null;
  if (!reload && !args.template && !copy && isCloudSource(opened) && !cloudTarget) {
    return yield* productRefusal(
      "Cloud model source must carry valid region, project GUID, and model GUID.",
      "open.cloud",
    );
  }
  if (reload && !p.reloadFence) {
    return yield* productRefusal(
      "The observed SDK open fence for reload is unavailable.",
      "stale-fence",
    );
  }
  const document = reload
    ? yield* runOperatorStep<unknown>(step, "instances.open", {
        rpc: "docs.reload",
        pipeName: target.pipeName,
        document: reload,
        process: target.process,
        says,
        params: {
          documentKeyId: reload.key,
          reloadLatest: true,
          expectedFence: p.reloadFence,
        },
      })
    : yield* runOperatorStep<TrackedDocumentSummary>(step, "instances.open", {
        rpc: "docs.open",
        pipeName: target.pipeName,
        says,
        params: {
          ...(args.template
            ? { createNew: true, templatePath: args.template }
            : cloudTarget
              ? {
                  cloudProjectGuid: cloudTarget.cloudProjectGuid,
                  cloudModelGuid: cloudTarget.cloudModelGuid,
                  ...(cloudTarget.cloudRegion ? { cloudRegion: cloudTarget.cloudRegion } : {}),
                }
              : { path: opened }),
          ...(detach !== undefined ? { detachFromCentral: detach } : {}),
          ...(args.upgrade !== undefined ? { upgrade: args.upgrade } : {}),
          ...(args.unsynced ? { unsyncedPolicy: args.unsynced } : {}),
          ...(args.links ? { linksPolicy: args.links } : {}),
          ...(copy && detach ? { windowMode: "headless" } : {}),
        },
      });
  const result = {
    plan: { id, says },
    opened,
    document,
    detached: detach,
    ...(started ? { session: started.result } : {}),
  };
  if (!copy) return { result };
  const listed = yield* operatorCall(
    async (signal) =>
      (await operator.forPipe(target.pipeName!, PE_TOOLS_PRODUCT_ID).listDocs(signal)).documents,
  );
  const summary = document as TrackedDocumentSummary;
  const native = listed.find((d) => d.fence.openSequence === summary.fence.openSequence);
  if (!native || native.key.isDetached !== Boolean(detach))
    return yield* productRefusal(
      `Revit did not confirm an independent opening of ${opened}. Inspect the session and copy before continuing.`,
    );
  return {
    result: { ...result, copiedFrom: spec.source, copy, native, detached: native.key.isDetached },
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
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindControl(getConfig(), operator, ctx, input, input.session, undefined, true),
          ),
        run: (p, step) => {
          const config = getConfig();
          const projectPath = resolveStartProject(config.lane, config.sourceRoot);
          const useHr = config.lane === "dev" && Boolean(projectPath);
          return runOperatorStep(
            step,
            "instances.restart",
            useHr
              ? {
                  rpc: "session.hr",
                  params: {
                    launchId: p.target.launchId,
                    projectPath: projectPath!,
                    restart: true,
                    unsavedPolicy: p.input.unsaved,
                  },
                }
              : {
                  rpc: "session.reset",
                  params: {
                    launchId: p.target.launchId,
                    unsavedPolicy: p.input.unsaved,
                  },
                },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.reset": defineCommand(
      { key: "instances.reset", input: commands["instances.reset"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindDiscard(
              getConfig(),
              operator,
              ctx,
              input,
              input.session,
              input.unsaved === "discard",
            ),
          ),
        run: (p, step) =>
          runOperatorStep(
            step,
            "instances.reset",
            {
              rpc: "session.reset",
              params: {
                launchId: p.target.launchId,
                unsavedPolicy: p.input.unsaved,
                ...(p.input.release ? { releaseSeat: p.input.release === "all" } : {}),
              },
              ...(p.openDocuments ? { openDocuments: p.openDocuments } : {}),
            },
            p.stepId,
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
            const operator = yield* requireOperator(deps);
            const sessions = yield* operatorCall((signal) =>
              operator.listSessions(undefined, signal),
            ).pipe(
              Effect.timeout("15 seconds"),
              Effect.mapError((error) =>
                error instanceof Refused
                  ? error
                  : productRefusal("Lifecycle census timed out", "sdk.census", 504),
              ),
            );
            const selectionHeld = sessions.some((obs) => {
              if (!sessionMayBeLive(obs)) return false;
              const sel = input.session.selection;
              return "id" in sel ? obs.launchId === sel.id : obs.process?.pid === sel.pid;
            });
            if (!selectionHeld && processGone(sessions, input.session.process)) {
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
            const bound = yield* bindDiscard(config, operator, ctx, input, input.session, discards);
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
            return runOperatorStep<readonly PublicSessionObservation[]>(
              step,
              "instances.stop.gone",
              { rpc: "sessions.list", params: {} },
              p.stepId,
            ).pipe(
              Effect.tap((sessions) =>
                productTry("sdk.stop", () => {
                  if (!processGone(sessions, p.gone))
                    throw productRefusal("The SDK cannot confirm the session is gone");
                }),
              ),
              Effect.as({ result: { state: "ok", phase: "already-gone" } }),
            );
          }
          const startTimeUtcTicks = parseProcessStartUtcToTicks(p.target.process.processStartUtc);
          return runOperatorStep(
            step,
            "instances.stop",
            {
              rpc: "session.stop",
              params: {
                launchId: p.target.launchId,
                unsavedPolicy: p.input.unsaved,
                force: p.input.force,
              },
              expectedProcess: {
                pid: p.target.process.pid,
                ...(startTimeUtcTicks ? { startTimeUtcTicks } : {}),
                ...(p.target.process.executable
                  ? { executablePath: p.target.process.executable }
                  : {}),
              },
              ...(p.openDocuments ? { openDocuments: p.openDocuments } : {}),
            },
            p.stepId,
          ).pipe(Effect.map((result) => discardReceipt(result, p.openDocuments)));
        },
        recover: (p, recovery) =>
          "gone" in p
            ? recoverControlStep(p, recovery).pipe(
                Effect.tap(({ result }) =>
                  productTry("sdk.stop", () => {
                    if (!processGone(result as readonly PublicSessionObservation[], p.gone))
                      throw productRefusal("The SDK cannot confirm the session is gone");
                  }),
                ),
                Effect.as({ result: { state: "ok", phase: "already-gone" } }),
              )
            : Effect.gen(function* () {
                const finalStep = yield* recovery.contributedOpState("pe-revit-operator", p.stepId);
                if (finalStep.outcome.kind !== "unknown") {
                  return { result: yield* stepResult({ ...finalStep, stepId: p.stepId }) };
                }
                const operator = yield* requireOperator(deps);
                const startTimeUtcTicks = parseProcessStartUtcToTicks(
                  p.target.process.processStartUtc,
                );
                const verified = yield* operatorCall((signal) =>
                  operator.verifyProcess(
                    {
                      pid: p.target.process.pid,
                      expectedStartTimeUtcTicks: startTimeUtcTicks ?? null,
                      expectedExecutablePath: p.target.process.executable ?? null,
                    },
                    signal,
                  ),
                );
                if (!verified.alive || !verified.matched) {
                  return {
                    result: {
                      launchId: p.target.launchId,
                      processStop: {
                        wasAlive: true,
                        exitedCleanly: false,
                        killed: true,
                        confirmedDead: true,
                      },
                      verified,
                    },
                  };
                }
                return yield* productRefusal(
                  "Revit process is still alive after interrupted teardown.",
                  "session.stop-failed",
                );
              }),
      },
    ),

    "instances.close": defineCommand(
      { key: "instances.close", input: commands["instances.close"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindControl(getConfig(), operator, ctx, input, input.session, input.document, true),
          ),
        run: (p, step) => {
          if (!p.target.pipeName)
            return Effect.fail(productRefusal("Target Revit session has no ready pipe."));
          const liveDoc = p.documents?.find(
            (d) => String(d.fence.openSequence) === p.input.document.fence.openId,
          );
          if (!liveDoc)
            return Effect.fail(
              productRefusal(
                "The observed SDK open fence for close is unavailable.",
                "stale-fence",
              ),
            );
          return runOperatorStep(
            step,
            "instances.close",
            {
              rpc: "docs.close",
              pipeName: p.target.pipeName,
              document: p.input.document,
              process: p.target.process,
              params: {
                documentKeyId: p.input.document.key,
                saveChanges: p.input.unsaved === "keep",
                expectedFence: liveDoc.fence,
              },
            },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.save": defineCommand(
      { key: "instances.save", input: commands["instances.save"].input },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const operator = yield* requireOperator(deps);
            const binding = yield* bindControl(
              getConfig(),
              operator,
              ctx,
              input,
              input.session,
              input.document,
              true,
            );
            if (input.to.kind !== "save-as") return binding;
            return {
              ...binding,
              footprint: [...binding.footprint, { kind: "file" as const, path: input.to.out }],
            };
          }),
        run: (p, step) => {
          if (!p.target.pipeName)
            return Effect.fail(productRefusal("Target Revit session has no ready pipe."));
          const { document, to, release } = p.input;
          const liveDoc = p.documents?.find(
            (d) => String(d.fence.openSequence) === document.fence.openId,
          );
          if (!liveDoc)
            return Effect.fail(
              productRefusal("The observed SDK open fence for save is unavailable.", "stale-fence"),
            );
          const mode =
            to.kind === "save-as"
              ? "save-as"
              : to.kind === "central"
                ? "sync-to-central"
                : "in-place";
          return runOperatorStep(
            step,
            "instances.save",
            {
              rpc: "docs.save",
              pipeName: p.target.pipeName,
              document,
              process: p.target.process,
              params: {
                documentKeyId: document.key,
                mode,
                expectedFence: liveDoc.fence,
                ...(release !== undefined ? { relinquishAll: release === "all" } : {}),
                ...(to.kind === "save-as"
                  ? { targetPath: to.out, saveAsWorksets: to.worksets === "preserve" }
                  : {}),
                ...(to.kind === "central" && to.comment ? { syncComment: to.comment } : {}),
              },
            },
            p.stepId,
          ).pipe(Effect.map((result) => ({ result })));
        },
        recover: (p, recovery) => recoverControlStep(p, recovery),
      },
    ),

    "instances.answer": defineCommand(
      { key: "instances.answer", input: commands["instances.answer"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            bindAnswer(operator, getConfig(), ctx, input),
          ),
        run: (input, step) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            answerDialog(operator, getConfig(), input, step),
          ),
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
          Effect.flatMap(requireOperator(deps), (operator) =>
            planLaunch(getConfig(), operator, ctx, input).pipe(
              Effect.map(({ plan: { id, says } }) => ({
                prepared: { id, says },
                target: ctx.target,
                claims: [],
                consumes: [],
                footprint: [],
              })),
            ),
          ),
        run: (plan) => Effect.succeed({ result: plan }),
      },
    ),

    "instances.open": defineCommand(
      { key: "instances.open", input: commands["instances.open"].input },
      {
        bind: (input, ctx) =>
          Effect.flatMap(requireOperator(deps), (operator) =>
            planLaunch(getConfig(), operator, ctx, input).pipe(
              Effect.flatMap((planned) =>
                bindLaunch(getConfig(), ctx, deps, planned.start, planned),
              ),
            ),
          ),
        run: (p, step) =>
          Effect.flatMap(requireOperator(deps), (operator) => openDocument(operator, p, step)),
      },
    ),
  };
}
