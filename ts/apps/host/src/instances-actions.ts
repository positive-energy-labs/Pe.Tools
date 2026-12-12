import {
  nativeProcessSchema,
  sdkSessionSelectionSchema,
  type ActionStep,
  type Basis,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  instancesLaunchSchema,
  instancesStartSchema,
  launchUnsynced,
  type NativeProcess,
  type SdkSessionSelection,
} from "@pe/host-contracts/agent";
import { commands } from "@pe/product-catalog/actions";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  command,
  io,
  refused,
  StepFailure,
  type CommandBinding,
  type CommandContext,
} from "@pe/host-internal/product";
import { Effect } from "effect";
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
import { sessionMayBeLive } from "@pe/host-contracts/pe-api";
import {
  docCloseArgv,
  docListArgv,
  type DocListResult,
  docOpenArgv,
  docSaveArgv,
  opResultArgv,
  sessionDialogsArgv,
  sessionHrArgv,
  sessionListArgv,
  sessionResetArgv,
  sessionStartArgv,
  sessionStopArgv,
  type ControlledObservation,
  type Envelope,
  type Resolved,
  type SessionDialogsResult,
  type SessionListResult,
  type SessionObservation,
  type SessionStartResult,
} from "@pe/host-contracts/pe-revit-contract";
import { type ActionExecution, type StepOptions } from "@pe/host-internal/action-execution";
import { resolveDesktopHostConfig, type DesktopHostConfigValue } from "./desktop-config.ts";
import { ActionIncomplete } from "./fleet-helpers.ts";
import { guardDiscard, guardSave, guards, type GuardedDocument } from "./guards.ts";
import {
  cancelSdkStep,
  classifySdkEnvelope,
  classifySdkOpState,
  SDK_REQUEST_ID as REQUEST_ID,
  sdkEnvelope as sdkEnvelopeEffect,
  type SdkCliLaunchConfig,
  type SdkOpRead,
  type SdkStepInput as StepInput,
} from "./local/index.ts";
import { resolveHomeRecent } from "./revit-home.ts";
import { worksharingHint } from "./pea-source.ts";
import {
  acquisitionSessionId,
  acquisitionIntentSchema,
  acquisitionSchema,
  acquisitionRoot,
  foldAcquisitions,
  heldProcess,
  planAcquisition,
  sameDocumentAct,
  unindependent,
  type Acquisition,
  type AcquisitionIntent,
} from "./acquisition.ts";

import { resolveStartProject } from "./session-route.ts";
import {
  cliStamp,
  hostMachineFace,
  type AttachmentRead,
  readMachineSession,
  receiptProcessOf,
  withinLifecycleCensus,
} from "./machine.ts";
import { documentCensus } from "./sdk-document-identity.ts";
import type { CloudVersionDownloader } from "./cloud-version.ts";

export type InstancesActionDependencies = {
  /** Immutable desktop host configuration (replaces deleted `host-ownership.ts` globals). */
  config?: DesktopHostConfigValue;
  /** Where Pea's copies go; the product's pea-work folder by default. */
  peaWork?: string;
  downloadVersion?: CloudVersionDownloader;
};

const sdkEnvelope = <T, R = unknown>(
  config: SdkCliLaunchConfig,
  args: readonly string[],
  signal?: AbortSignal,
  limit: "2 minutes" | "15 minutes" = "15 minutes",
) =>
  // effect-edge: island, phase 5
  Effect.runPromise(sdkEnvelopeEffect<T, R>(config, args, limit), signal ? { signal } : undefined);

const processIdentity = z.object({ pid: z.number().int(), processStartUtc: z.string() });
const namedSession = z.object({
  id: z.string(),
  receipt: z.object({
    payload: z.string(),
    receiptPath: z.string(),
  }),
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
  if (!expected || !answer) throw refused("SDK adoption did not attest the original process");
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
    throw refused("SDK adoption did not return the original process and a controlled receipt");
}

const namedSessionResult = z.object({
  sessions: z
    .array(
      z.discriminatedUnion("case", [
        namedSession.extend({ case: z.literal("controlled-active"), process: nativeProcessSchema }),
        namedSession.extend({
          case: z.enum([
            "controlled-pending",
            "gone-receipt",
            "stopped-receipt",
            "unverifiable-receipt",
            "failed-receipt",
          ]),
        }),
      ]),
    )
    .max(1),
});

async function namedSdkSession(config: SdkCliLaunchConfig, id: string) {
  const envelope = await sdkEnvelope<unknown>(config, sessionListArgv({ id }));
  const parsed = namedSessionResult.safeParse(envelope.result);
  return parsed.success ? (parsed.data.sessions[0] ?? null) : null;
}

function runSdk<T = unknown>(
  config: SdkCliLaunchConfig,
  execution: ActionExecution,
  key: string,
  input: StepInput,
  options?: StepOptions<T>,
  keepEnvelope = false,
  beforeSend?: () => Promise<void>,
  limit: "2 minutes" | "15 minutes" = "15 minutes",
) {
  return execution.step<T>(
    "native",
    key,
    input,
    (requestId) =>
      Effect.gen(function* () {
        if (beforeSend) yield* io(beforeSend);
        const args = input.argv.map((arg) => (arg === REQUEST_ID ? requestId : arg));
        const envelope = yield* sdkEnvelopeEffect<unknown>(config, args, limit).pipe(
          Effect.mapError((error) => new StepFailure(error.message, 504, "unknown")),
        );
        const classified = classifySdkEnvelope(input, args, requestId, envelope, keepEnvelope);
        switch (classified.kind) {
          case "ok":
            return classified.value as T;
          case "terminal-error":
            return yield* Effect.fail(
              new StepFailure(
                classified.message,
                classified.status,
                classified.outcome,
                classified.payload,
              ),
            );
          case "refused":
            return yield* Effect.fail(
              new StepFailure(classified.message, classified.status, "refused", classified.payload),
            );
          case "unknown":
            return yield* Effect.fail(
              new StepFailure(classified.message, classified.status, "unknown", classified.payload),
            );
        }
      }),
    options,
  );
}

async function recoverSdkStep(config: SdkCliLaunchConfig, step: ActionStep) {
  if (step.state === "succeeded" && step.result && typeof step.result === "object")
    return { step, evidence: { recordedNativeOutcome: true } };
  const envelope = await sdkEnvelope<SdkOpRead>(config, opResultArgv({ requestId: step.id }));
  const classified = classifySdkOpState(step.id, envelope);
  const intent = {
    id: step.id,
    key: step.key,
    kind: step.kind,
    input: step.input,
    transport: "sdk" as const,
  };
  switch (classified.kind) {
    case "succeeded":
      return {
        step: { ...intent, state: "succeeded" as const, result: classified.result },
        evidence: envelope,
      };
    case "cancelled":
      return {
        step: { ...intent, state: "cancelled" as const, error: "Cancelled", status: 499 },
        evidence: envelope,
      };
    case "refused":
      return {
        step: {
          ...intent,
          state: "failed" as const,
          error: classified.message,
          status: 409,
          notDispatched: true as const,
        },
        evidence: envelope,
      };
    case "failed":
      return {
        step: {
          ...intent,
          state: "failed" as const,
          error: classified.message,
          status: classified.status,
        },
        evidence: envelope,
      };
    case "unknown":
      return { step, evidence: envelope };
  }
}

type Incarnation = {
  selection: SdkSessionSelection;
  process: { pid: number; processStartUtc: string; executable: string };
};
/** The input of every verb on a running session: an exact incarnation, and what each verb adds. */
type Target = z.infer<typeof lifecycleTargetSchema>;
type Prepared = z.infer<typeof preparedInstancesSchema>;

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
  // A half-written copy never has the name an open would take.
  await copyFile(from, `${to}.part`, constants.COPYFILE_EXCL);
  await rename(`${to}.part`, to);
  const copied = await hashFile(to);
  if (expectedSha256 && copied.sha256 !== expectedSha256)
    throw Error("The copied source differs from its admitted bytes");
  return copied;
}

/**
 * Remove one recorded temporary file of an acquisition: inside its exclusive root, reached through
 * no link or junction, a plain file. Anything else refuses; a missing file is already removed.
 */
async function removeReserved(root: string, path: string) {
  const inside = relative(resolve(root), resolve(path));
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    throw refused(`${path} is outside its acquisition root`);
  for (let at = resolve(path); ; at = dirname(at)) {
    const stat = await lstat(at).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (stat && (stat.isSymbolicLink() || (at === resolve(path) && !stat.isFile())))
      throw refused(`${at} is not the plain file or folder the acquisition recorded`);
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

/**
 * Create the one folder a handover saves into, because the SDK saves only into an existing folder
 * (DocCommand.NewOutput): inside its acquisition root, reached through no link or junction.
 */
async function reserveFolder(root: string, folder: string) {
  const inside = relative(resolve(root), resolve(folder));
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    throw refused(`${folder} is outside its acquisition root`);
  for (let at = resolve(folder); ; at = dirname(at)) {
    const stat = await lstat(at).catch((error) => {
      console.error("instances-actions: asynchronous operation failed", error);
      return null;
    });
    if (stat?.isSymbolicLink())
      throw refused(`${at} is a link, not the folder the acquisition planned`);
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
    throw refused("The SDK did not attest a recognized session receipt.");
  return receipt.receiptPath;
}

/**
 * The one running SDK session a selection names. With an expected incarnation, a row of any other
 * pid/start pair is refused: a mutable session name alone never selects a restarted Revit.
 */
async function readTarget(
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection,
  expected: Pick<Target["process"], "pid" | "processStartUtc"> | undefined,
  signal?: AbortSignal,
): Promise<Target>;
async function readTarget(
  config: SdkCliLaunchConfig,
  selection: null,
  expected: Pick<Target["process"], "pid" | "processStartUtc">,
  signal?: AbortSignal,
): Promise<Target | null>;
async function readTarget(
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection | null,
  expected: Pick<Target["process"], "pid" | "processStartUtc"> | undefined,
  signal?: AbortSignal,
): Promise<Target | null> {
  const args = sessionListArgv(selection ?? {});
  const envelope = await sdkEnvelope<SessionListResult>(config, args, signal);
  // A refused list (`session.no-match` for a gone name) answers `result: {}`, with no sessions.
  const observed = envelope.diagnostics.length ? [] : envelope.result.sessions;
  if (observed.some((row) => row.case === "unrecognised"))
    throw refused("The SDK session census contains an unrecognized row.");
  const rows = observed.filter(
    (row): row is RunningRow =>
      (row.case === "controlled-active" || row.case === "observed-active") &&
      (!expected ||
        (row.process.pid === expected.pid &&
          row.process.processStartUtc === expected.processStartUtc)),
  );
  // Acquisition cleanup can finish after its exact process stopped; an unread census cannot prove that.
  if (selection === null && rows.length === 0 && !envelope.diagnostics.length) return null;
  if (rows.length !== 1 || envelope.diagnostics.length)
    throw refused(
      expected
        ? "The supplied session incarnation is not the one the SDK records"
        : "The selection does not name exactly one running session",
    );
  const row = rows[0]!;
  const process = nativeProcessSchema.parse(row.process);
  if (row.case === "observed-active")
    return { process, selection: { pid: row.process.pid }, expectSession: null };
  if (selection && "id" in selection && row.id !== selection.id)
    throw refused("The supplied session name does not match the SDK process receipt");
  return {
    process,
    selection: selection ?? { id: row.id },
    expectSession: sessionReceiptPath(row),
  };
}

/** The SDK documents of exactly one process incarnation; any other answer refuses. */
async function listDocuments(
  config: SdkCliLaunchConfig,
  selection: SdkSessionSelection,
  process: { pid: number; processStartUtc: string },
  signal?: AbortSignal,
) {
  const argv = docListArgv(selection);
  // SDKs before the keyed census omit `key`. Pass the observed row through to the guard.
  const envelope = await sdkEnvelope<
    DocListResult & {
      documents: readonly (DocListResult["documents"][number] & Pick<GuardedDocument, "key">)[];
    },
    Resolved | null
  >(config, argv, signal);
  if (
    envelope.exitCode !== 0 ||
    envelope.result.state !== "ok" ||
    envelope.resolved?.pid !== process.pid ||
    envelope.resolved.processStartUtc !== process.processStartUtc
  )
    throw refused("The SDK cannot list the documents of the original process");
  // A stamp that does not decode is unread, so the guard holds.
  return envelope.result.documents.map((doc) => ({ ...doc, stamp: cliStamp.parse(doc.stamp) }));
}

const lifecycleTargetSchema = z.strictObject({
  selection: sdkSessionSelectionSchema,
  expectSession: z.string().nullable(),
  process: nativeProcessSchema,
});
const preparedInstancesSchema = z.strictObject({
  target: lifecycleTargetSchema.nullable(),
  project: z.string().nullable().optional(),
  acquisition: acquisitionIntentSchema.nullable(),
  artifactOf: z.string().optional(),
  source: z.string().optional(),
});

const controlledPreparedSchema = preparedInstancesSchema.extend({
  target: lifecycleTargetSchema,
  acquisition: z.null(),
});

const stopPreparedSchema = controlledPreparedSchema.or(
  z.strictObject({ gone: nativeProcessSchema }),
);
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

/**
 * The row an act names: its key at that exact open lifetime (ADR 0060). A row that reopened the
 * same key has another fence and is not it, so a stale close or save finds nothing to act on.
 */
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
  if (matches.length > 1) throw refused("Several open documents hold this key", "ambiguous");
  const match = matches[0];
  if (
    !match ||
    match.socket.pid !== process.pid ||
    match.socket.processStartUtcUnixMs !== Date.parse(process.processStartUtc) ||
    match.row.openId !== act.fence.openId ||
    !actsOn(act)(match.row)
  )
    throw refused(
      "The document key or open fence changed since this act was admitted",
      "stale-fence",
    );
}

const beforeDocumentSend =
  (process: Pick<Target["process"], "pid" | "processStartUtc">, document: DocumentActTarget) =>
  async () =>
    assertLifecycleAct(await hostMachineFace.roster(), process, document);

/** One complete census provides both resource aliases. The engine alone checks caller trust. */
async function observeLifecycle(
  config: SdkCliLaunchConfig,
  ctx: CommandContext,
  selection?: SdkSessionSelection,
  expected?: Incarnation["process"],
  document?: DocumentActTarget,
  signal?: AbortSignal,
) {
  const target = selection ? await readTarget(config, selection, expected, signal) : null;
  const effects: Footprint = [];
  const consumes: Consumed[] = [];
  let basis = ctx.basis;
  if (target) {
    const census = await readMachineSession(target.process, signal).catch((error: unknown) => {
      throw refused(
        error instanceof Error ? error.message : String(error),
        "lifecycle.ungranted-documents",
      );
    });
    if (
      !census.documents ||
      census.documents.some((doc) => !doc.openId) ||
      new Set(census.documents.map((doc) => doc.openId)).size !== census.documents.length
    )
      throw refused(
        "The SDK has an incomplete document identity census",
        "lifecycle.ungranted-documents",
      );
    const attached = census.attachment;
    // The SDK's census names an open by the id the fence carries; the attached roster row, where
    // there is one, must hold the act's key at that same fence.
    const affected = census.documents.filter(
      (doc) => !document || doc.openId === document.fence.openId,
    );
    if (document) {
      assertLifecycleAct(census.roster, target.process, document);
      if (!affected.length)
        throw refused("The document is absent from the SDK's census", "stale-fence");
    }
    if (
      attached &&
      (census.documents.length !== attached.documents?.length ||
        census.documents.some(
          (doc) =>
            attached.documents?.filter((candidate) => candidate.openId === doc.openId).length !== 1,
        ))
    )
      throw refused(
        "The SDK has no complete lifecycle footprint census",
        "lifecycle.ungranted-documents",
      );
    const session = attached?.session ?? `${target.process.pid}:${target.process.processStartUtc}`;
    for (const alias of new Set([
      session,
      `${target.process.pid}:${target.process.processStartUtc}`,
    ]))
      effects.push({ kind: "session", session: alias });
    effects.push(
      ...(attached?.documents ?? [])
        .filter((doc) => !document || actsOn(document)(doc))
        .flatMap((doc) => (doc.key ? [{ kind: "document" as const, key: doc.key }] : [])),
    );
    consumes.push({
      kind: "incarnation",
      probe: { target: ctx.admission.target, process: target.process },
      expected: true,
    });
    if (!document)
      consumes.push({
        kind: "census",
        probe: { session, process: target.process },
        expected: documentCensus(attached?.documents ?? census.documents),
      });
    if (ctx.caller.kind !== "human") {
      const held = heldProcess(foldAcquisitions(ctx.read.receipts()), target.process);
      if (held) basis = { kind: "acquisition", id: held.id, scope: { kind: "process", session } };
      else if (!census.documents.length && (!attached || !attached.documents?.length))
        basis = { kind: "empty-user-session", session };
    }
    if (document && selection) {
      // The SDK's own list names an open by the id the fence carries.
      const listed = await listDocuments(config, selection, target.process, signal);
      if (!listed.some((doc) => doc.openId === document.fence.openId))
        throw refused("The SDK document lifetime is not open in the original process");
    }
  }
  return { target, effects, consumes, refinement: { basis } };
}

/**
 * `guard` sees the documents the verb closes or saves, before anything is admitted or dispatched:
 * a held act throws here, so its caller hears "held" at once (ADR 0038 rule 4).
 */
async function bindControl(
  config: SdkCliLaunchConfig,
  ctx: CommandContext,
  session: Incarnation,
  document: DocumentActTarget | undefined,
  guard: (documents: readonly GuardedDocument[]) => void,
  signal?: AbortSignal,
): Promise<CommandBinding> {
  const { target, ...facts } = await observeLifecycle(
    config,
    ctx,
    session.selection,
    session.process,
    document,
    signal,
  );
  if (!target) throw refused("The original SDK process is unavailable");
  // The guards' evidence is the SDK's own `doc list`: the session census carries no stamp.
  // A list that cannot be read stands as one unread document, so the act is held.
  if (guards(ctx.caller))
    guard(
      await listDocuments(config, session.selection, target.process, signal).then(
        (docs): GuardedDocument[] =>
          docs.filter((doc) => !document || doc.openId === document.fence.openId),
        (): GuardedDocument[] => [{}],
      ),
    );
  return { ...facts, prepare: async () => ({ target, acquisition: null }) };
}

/** Adoption is the SDK's operation. Its exact response must keep the originally observed process. */
function controlledRequest(
  config: SdkCliLaunchConfig,
  ctx: CommandContext,
  execution: ActionExecution,
  target: Target,
) {
  return Effect.gen(function* () {
    const key = ctx.admission.key;
    const prior = execution.recorded("native", key);
    const adoption = execution.recorded("native", `${key}.adopt`);
    const selection = adoption ? { pid: target.process.pid } : target.selection;
    let expectSession = adoption
      ? null
      : prior
        ? (prior.input as StepInput).expectSession
        : target.expectSession;
    if (adoption || expectSession === null) {
      const input = adoption
        ? (adoption.input as StepInput)
        : { argv: sessionStartArgv({ ...selection, requestId: REQUEST_ID }) };
      const answer = yield* runSdk<{ result: SessionStartResult; resolved: Resolved | null }>(
        config,
        execution,
        `${key}.adopt`,
        input,
        {
          process: target.process,
          check: (envelope) => checkSdkAdoption(target.process, envelope),
        },
        true,
      );
      expectSession = sessionReceiptPath(answer.result.session);
      if (prior && expectSession !== (prior.input as StepInput).expectSession)
        throw refused("The recorded mutation does not expect the adopted receipt");
    }
    if (!expectSession) throw refused("The recorded mutation has no session expectation");
    return { ...selection, requestId: REQUEST_ID, expectSession };
  });
}

function physicalEffects(execution: ActionExecution, native: unknown) {
  return Effect.gen(function* () {
    const session = (native as { session?: { id?: string; process?: NativeProcess } }).session;
    if (session?.id) yield* execution.effect({ kind: "session", session: session.id });
    if (session?.process)
      yield* execution.effect({
        kind: "session",
        session: `${session.process.pid}:${session.process.processStartUtc}`,
      });
  });
}

function controlRun(
  config: SdkCliLaunchConfig,
  ctx: CommandContext,
  execution: ActionExecution,
  argv: (session: Effect.Success<ReturnType<typeof controlledRequest>>) => readonly string[],
  document?: DocumentActTarget,
) {
  return Effect.gen(function* () {
    const { target } = execution.prepared as z.infer<typeof controlledPreparedSchema>;
    const session = yield* controlledRequest(config, ctx, execution, target);
    const result = yield* runSdk(
      config,
      execution,
      ctx.admission.key,
      { expectSession: session.expectSession, argv: argv(session), document },
      { process: target.process },
      false,
      document && beforeDocumentSend(target.process, document),
    );
    yield* physicalEffects(execution, result);
    return result;
  });
}

async function prepareAcquisition(
  config: DesktopHostConfigValue,
  ctx: CommandContext,
  deps: InstancesActionDependencies,
  target: Target | null,
  start: z.infer<typeof instancesStartSchema> | null,
  launch: z.infer<typeof instancesLaunchSchema> | null,
) {
  const project = start ? (resolveStartProject(config.lane, config.sourceRoot) ?? null) : null;
  const held = target ? heldProcess(foldAcquisitions(ctx.read.receipts()), target.process) : null;
  const process: AcquisitionIntent["process"] | null = start
    ? start.owner === "pea"
      ? { kind: "create", year: start.year }
      : null
    : held && !launch?.reload
      ? { kind: "existing", process: target!.process, acquisition: held.id }
      : null;
  if (!process) {
    if (launch?.cloudVersion)
      throw refused(
        "An immutable APS version opens only through a Pea acquisition; it cannot open a connected user model.",
      );
    return { target, project, acquisition: null };
  }
  const hint =
    launch &&
    !launch.template &&
    isAbsolute(launch.source) &&
    extname(launch.source).toLowerCase() === ".rvt"
      ? await worksharingHint(launch.source)
      : false;
  if (hint === null)
    throw refused(
      `Could not read the worksharing state of ${launch!.source}; open it with the person's own session instead.`,
    );
  try {
    return {
      target,
      project,
      acquisition: planAcquisition(
        ctx.admission.id,
        deps.peaWork ?? config.stateTree().peaWork,
        process,
        launch,
        hint,
      ),
    };
  } catch (error) {
    throw refused(error instanceof Error ? error.message : String(error));
  }
}

async function bindLaunch(
  config: DesktopHostConfigValue,
  ctx: CommandContext,
  deps: InstancesActionDependencies,
  start: z.infer<typeof instancesStartSchema> | null,
  launch: z.infer<typeof instancesLaunchSchema> | null,
) {
  const source =
    launch && !launch.template && !launch.reload
      ? await resolveHomeRecent(
          config.revitState.kind === "isolated" ? config.revitState.recentsFile : undefined,
          launch.source,
          start?.year,
        ).catch((error: unknown) => {
          throw refused(error instanceof Error ? error.message : String(error));
        })
      : launch?.source;
  const resolvedSource = source !== launch?.source ? source : undefined;
  if (launch && resolvedSource) launch = { ...launch, source: resolvedSource };
  const selection = launch && "session" in launch.into ? launch.into.session : undefined;
  if (launch?.reload && !selection)
    throw refused("Reload requires an existing Revit session", "stale-fence");
  const { target, ...facts } = await observeLifecycle(
    config,
    ctx,
    selection,
    undefined,
    launch?.reload,
  );
  if (!target && start) facts.effects.push({ kind: "session", session: `new:${ctx.admission.id}` });
  if (launch && isAbsolute(launch.source))
    facts.consumes.push({
      kind: "file",
      probe: { path: launch.source },
      expected: (await hashFile(launch.source)).sha256,
    });
  if (start?.owner === "pea" || launch)
    facts.effects.push({
      kind: "directory",
      path: acquisitionRoot(deps.peaWork ?? config.stateTree().peaWork, ctx.admission.id),
    });
  return {
    ...facts,
    claims: start
      ? [
          {
            kind: "session-slot" as const,
            selector: {
              year: start.year,
              selection:
                start.owner === "pea" ? { id: acquisitionSessionId(ctx.admission.id) } : {},
            },
          },
        ]
      : [],
    prepare: async () => ({
      ...(await prepareAcquisition(config, ctx, deps, target, start, launch)),
      ...(resolvedSource ? { source: resolvedSource } : {}),
    }),
  };
}

function allocateDocument(
  ctx: CommandContext,
  execution: ActionExecution,
  deps: InstancesActionDependencies,
  acquisition: AcquisitionIntent | null,
) {
  return Effect.gen(function* () {
    const origin = acquisition?.document?.origin;
    if (!origin || !("work" in origin)) return;
    if (origin.kind === "version-copy")
      yield* execution.step(
        "file",
        "acquisition.baseline",
        { to: origin.baseline, source: origin.source, version: origin.version },
        () =>
          io(() => {
            if (!deps.downloadVersion) throw Error("Cloud version acquisition is unavailable.");
            return deps.downloadVersion(origin.source, origin.version, origin.baseline);
          }),
      );
    for (const [key, from, to] of [
      ...(origin.kind === "file-copy"
        ? [["acquisition.baseline", origin.source, origin.baseline] as const]
        : []),
      ["acquisition.work", origin.baseline, origin.work],
    ] as const) {
      const source = ctx.consumed.find((dep) => dep.kind === "file" && dep.probe.path === from);
      const baseline = execution.recorded("file", "acquisition.baseline");
      const expectedSha256 =
        source?.kind === "file"
          ? (source.expected ?? undefined)
          : baseline?.state === "succeeded"
            ? (baseline.result as { sha256?: string }).sha256
            : undefined;
      const input = { from, to, ...(expectedSha256 ? { expectedSha256 } : {}) };
      yield* execution.step("file", key, input, () => io(() => copyReserved(input)));
    }
  });
}

function startSession(
  config: SdkCliLaunchConfig,
  execution: ActionExecution,
  start: z.infer<typeof instancesStartSchema>,
  key: string,
  check?: (result: SessionStartResult) => void,
) {
  return Effect.gen(function* () {
    const { target, acquisition, project } = execution.prepared as Prepared;
    if (project === undefined)
      throw refused(
        "The original SDK project was not sealed; retain this receipt and submit a new command.",
      );
    const created = acquisition?.process.kind === "create";
    const prior = execution.recorded("native", key);
    const expectSession =
      created && prior?.state === "failed"
        ? ((yield* io(() => namedSdkSession(config, acquisitionSessionId(acquisition!.id))))
            ?.receipt.receiptPath ?? "absent")
        : prior
          ? ((prior.input as StepInput).expectSession ?? "absent")
          : (target?.expectSession ?? "absent");
    const input = {
      expectSession,
      argv: sessionStartArgv({
        project: project ?? undefined,
        year: Number(start.year),
        ...target?.selection,
        ...(created
          ? { id: acquisitionSessionId(acquisition!.id), snapshot: project !== null }
          : {}),
        allAddins: start.addins === "on",
        background: start.owner === "pea",
        requestId: REQUEST_ID,
        expectSession,
      }),
    };
    const result = yield* runSdk<SessionStartResult>(config, execution, key, input, {
      process: target?.process,
      check,
    });
    yield* physicalEffects(execution, result);
    return result;
  });
}

const temporaryFiles = (acquired: Acquisition) => {
  const origin = acquired.intent.document?.origin;
  if (origin?.kind !== "file-copy" && origin?.kind !== "version-copy") return [];
  return (acquired.handover ? [origin.work] : [origin.work, origin.baseline])
    .filter((path) => acquired.files.includes(path))
    .flatMap((path) => [`${path}.part`, path]);
};
const releasePreparedSchema = z.strictObject({
  target: lifecycleTargetSchema.nullable(),
  open: z.boolean(),
  acquired: acquisitionSchema,
  removals: z.array(z.string()),
});

function heldAcquisition(ctx: CommandContext, id: string) {
  const acquired = foldAcquisitions(ctx.read.receipts()).find((each) => each.id === id);
  if (!acquired) throw refused(`No acquisition '${id}' is in the journal.`, "acquisition.unproven");
  if (acquired.state === "reconciling")
    throw refused(
      `Acquisition '${id}' has a step with no proven outcome, so no handover or cleanup can act on it. Read action '${id}' for what is known, and start a new acquisition if you still need one.`,
      "acquisition.unproven",
    );
  if (acquired.state !== "held")
    throw refused(`Acquisition '${id}' is ${acquired.state}.`, "acquisition.unproven");
  return acquired;
}
const releaseBasis = (ctx: CommandContext, id: string): Basis =>
  ctx.caller.kind === "human"
    ? { kind: "human" }
    : { kind: "acquisition", id, scope: { kind: "release" } };

async function releaseTarget(config: SdkCliLaunchConfig, acquired: Acquisition) {
  const process = acquired.document?.process ?? acquired.process;
  const target = process ? await readTarget(config, null, process) : null;
  if (target && !target.expectSession)
    throw refused("The acquired Revit is not a controlled SDK session");
  return target;
}

export function instancesExecutors(deps: InstancesActionDependencies = {}) {
  let cachedConfig: DesktopHostConfigValue | undefined = deps.config;
  const getConfig = (): DesktopHostConfigValue => (cachedConfig ??= resolveDesktopHostConfig());

  const entries = {
    "instances.restart": command(commands["instances.restart"], controlledPreparedSchema, {
      bind: (ctx) =>
        bindControl(getConfig(), ctx, ctx.admission.input.session, undefined, (docs) =>
          guardDiscard(ctx.caller, docs, "restart"),
        ),
      run: (ctx, execution) =>
        controlRun(getConfig(), ctx, execution, (session) =>
          sessionHrArgv({ ...session, restart: true }),
        ),
    }),
    "instances.reset": command(commands["instances.reset"], controlledPreparedSchema, {
      bind: (ctx) =>
        bindControl(getConfig(), ctx, ctx.admission.input.session, undefined, (docs) =>
          guardDiscard(ctx.caller, docs, "reset"),
        ),
      run: (ctx, execution) =>
        controlRun(getConfig(), ctx, execution, (session) =>
          sessionResetArgv({
            ...session,
            unsaved: ctx.admission.input.unsaved,
            release: ctx.admission.input.release,
            restart: ctx.admission.input.restart,
          }),
        ),
    }),
    "instances.stop": command(commands["instances.stop"], stopPreparedSchema, {
      bind: (ctx) =>
        withinLifecycleCensus(async (signal) => {
          const config = getConfig();
          const { session } = ctx.admission.input;
          const census = await sdkEnvelope<SessionListResult>(config, stopCensus, signal);
          if (processGone(census, session.process))
            return { effects: [], prepare: async () => ({ gone: session.process }) };
          return bindControl(
            config,
            ctx,
            session,
            undefined,
            (docs) => guardDiscard(ctx.caller, docs, "stop"),
            signal,
          );
        }),
      run: (ctx, execution) => {
        const config = getConfig();
        if ("gone" in execution.prepared) {
          const { gone } = execution.prepared;
          return runSdk<Envelope<SessionListResult>>(
            config,
            execution,
            "instances.stop.gone",
            { argv: stopCensus },
            {
              check: (census) => {
                if (!processGone(census, gone))
                  throw refused("The SDK cannot confirm the session is gone");
              },
            },
            true,
          ).pipe(Effect.as({ state: "ok", phase: "already-gone" }));
        }
        return controlRun(config, ctx, execution, (session) =>
          sessionStopArgv({
            ...session,
            unsaved: ctx.admission.input.unsaved,
            force: ctx.admission.input.force,
          }),
        );
      },
    }),
    "instances.close": command(commands["instances.close"], controlledPreparedSchema, {
      bind: (ctx) =>
        bindControl(
          getConfig(),
          ctx,
          ctx.admission.input.session,
          ctx.admission.input.document,
          (docs) => guardDiscard(ctx.caller, docs, "close"),
        ),
      run: (ctx, execution) =>
        controlRun(
          getConfig(),
          ctx,
          execution,
          (session) =>
            docCloseArgv({
              ...session,
              // SDK wire: `--doc` names the open lifetime, taken from the act's fence.
              doc: ctx.admission.input.document.fence.openId,
              unsaved: ctx.admission.input.unsaved,
              expectDoc: ctx.admission.input.document,
            }),
          ctx.admission.input.document,
        ),
    }),
    "instances.save": command(commands["instances.save"], controlledPreparedSchema, {
      bind: async (ctx) => {
        const binding = await bindControl(
          getConfig(),
          ctx,
          ctx.admission.input.session,
          ctx.admission.input.document,
          (docs) => guardSave(ctx.caller, ctx.admission.input.to.kind, docs[0]),
        );
        const to = ctx.admission.input.to;
        if (to.kind !== "save-as") return binding;
        binding.effects.push({ kind: "file", path: to.out });
        const artifactOf = foldAcquisitions(ctx.read.receipts()).find(
          (each) =>
            each.state === "held" &&
            each.document &&
            sameDocumentAct(each.document.act, ctx.admission.input.document) &&
            each.document.process.pid === ctx.admission.input.session.process.pid &&
            each.document.process.processStartUtc ===
              ctx.admission.input.session.process.processStartUtc,
        )?.id;
        return {
          ...binding,
          prepare: async () => ({
            ...((await binding.prepare!()) as object),
            ...(artifactOf ? { artifactOf } : {}),
          }),
        };
      },
      run: (ctx, execution) =>
        Effect.gen(function* () {
          const { document, to, release } = ctx.admission.input;
          const result = yield* controlRun(
            getConfig(),
            ctx,
            execution,
            (session) =>
              docSaveArgv({
                ...session,
                doc: document.fence.openId,
                expectDoc: document,
                release,
                ...(to.kind === "save-as" ? { out: to.out, worksets: to.worksets } : {}),
                ...(to.kind === "central" ? { central: true, comment: to.comment } : {}),
              }),
            document,
          );
          if (execution.prepared.artifactOf && to.kind === "save-as")
            yield* execution.step(
              "file",
              "acquisition.artifact",
              { acquisition: execution.prepared.artifactOf, to: to.out },
              () => io(async () => ({ path: to.out, ...(await hashFile(to.out)) })),
            );
          return result;
        }),
    }),
    "instances.dialogs": command(commands["instances.dialogs"], controlledPreparedSchema, {
      bind: (ctx) =>
        bindControl(getConfig(), ctx, ctx.admission.input.session, undefined, () => {}),
      run: (ctx, execution) =>
        Effect.gen(function* () {
          const config = getConfig();
          const { target } = execution.prepared;
          let input = execution.recorded("native", "instances.dialogs")?.input as
            | StepInput
            | undefined;
          if (!input) {
            const args = sessionDialogsArgv({ pid: target.process.pid });
            const { result } = yield* io(() => sdkEnvelope<SessionDialogsResult>(config, args));
            if (
              result.state !== "ok" ||
              result.pid !== target.process.pid ||
              result.processStartUtc !== target.process.processStartUtc ||
              !result.windows
            )
              throw refused("Dialog read did not return the exact process incarnation");
            input = {
              argv: sessionDialogsArgv({
                pid: target.process.pid,
                hwnd: ctx.admission.input.hwnd,
                dismiss: true,
                expectDialog: result.windows.find(
                  (window) => window.handle === ctx.admission.input.hwnd,
                )?.identity?.observationId,
                expectSession: result.expectSession ?? undefined,
                requestId: REQUEST_ID,
              }),
            };
          }
          return yield* runSdk(config, execution, "instances.dialogs", input, {
            process: target.process,
          });
        }),
    }),
    "instances.start": command(commands["instances.start"], preparedInstancesSchema, {
      bind: (ctx) => bindLaunch(getConfig(), ctx, deps, ctx.admission.input, null),
      run: (ctx, execution) =>
        startSession(getConfig(), execution, ctx.admission.input, "instances.start"),
    }),
    "instances.open": command(commands["instances.open"], preparedInstancesSchema, {
      bind: (ctx) =>
        bindLaunch(
          getConfig(),
          ctx,
          deps,
          "start" in ctx.admission.input.into ? ctx.admission.input.into.start : null,
          ctx.admission.input,
        ),
      run: (ctx, execution) =>
        Effect.gen(function* () {
          const config = getConfig();
          const source = execution.prepared.source;
          const spec = source ? { ...ctx.admission.input, source } : ctx.admission.input;
          const { target, acquisition } = execution.prepared;
          yield* allocateDocument(ctx, execution, deps, acquisition);
          const origin = acquisition?.document?.origin;
          const opened = origin && "work" in origin ? origin.work : spec.source;
          const detached = origin && "detach" in origin ? origin.detach : spec.detach;
          let started: SessionStartResult | undefined;
          let selected: Effect.Success<ReturnType<typeof controlledRequest>>;
          let process: NativeProcess;
          if ("start" in spec.into) {
            started = yield* startSession(
              config,
              execution,
              spec.into.start,
              "instances.open.start",
              (result) => {
                if (result.session.case !== "controlled-active")
                  throw refused("SDK start did not prove an active controlled process");
              },
            );
            // The step postcondition certifies this exact persisted response, including on resume.
            const active = started.session as Extract<
              SessionStartResult["session"],
              { case: "controlled-active" }
            >;
            selected = {
              id: started.id,
              requestId: REQUEST_ID,
              expectSession: sessionReceiptPath(active),
            };
            process = nativeProcessSchema.parse(active.process);
          } else {
            if (!target) throw refused("Exact open destination process is unavailable");
            selected = yield* controlledRequest(config, ctx, execution, target);
            process = target.process;
          }
          const input = {
            expectSession: selected.expectSession,
            document: spec.reload,
            argv: docOpenArgv({
              ...selected,
              // A reload acts on one open lifetime: the SDK takes the open id its fence carries.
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
          };
          const document = yield* runSdk(
            config,
            execution,
            "instances.open",
            input,
            { process },
            false,
            spec.reload && beforeDocumentSend(process, spec.reload),
          );
          yield* physicalEffects(execution, document);
          return {
            acquisition: acquisition?.id ?? null,
            opened,
            copiedFrom: origin && "work" in origin ? origin.source : null,
            detached: detached ?? false,
            ...(started ? { session: started } : {}),
            document,
          };
        }),
    }),
    "instances.handover": handoverCommand(getConfig),
    "instances.cleanup": cleanupCommand(
      getConfig,
      () => deps.peaWork ?? getConfig().stateTree().peaWork,
    ),
  };
  const controls = {
    recover: (step: ActionStep) => recoverSdkStep(getConfig(), step),
    cancel: (id: string) => cancelSdkStep(getConfig(), id),
  };
  for (const entry of Object.values(entries)) Object.assign(entry, controls);
  return entries;
}

function handoverCommand(getConfig: () => DesktopHostConfigValue) {
  return command(commands["instances.handover"], releasePreparedSchema, {
    bind: async (ctx) => {
      const id = ctx.admission.input.acquisition;
      const acquired = heldAcquisition(ctx, id);
      const document = acquired.document;
      if (!document)
        throw refused(
          `Acquisition '${id}' holds no document to hand over.`,
          "acquisition.unproven",
        );
      if (acquired.handover)
        throw refused(
          `Acquisition '${id}' was handed over to ${acquired.handover.result.path}; a result is create-only.`,
          "acquisition.unproven",
        );
      const row = await readMachineSession(document.process).catch((error: unknown) => {
        throw refused(
          `Its exact process has no fresh census: ${String(error)}`,
          "acquisition.unproven",
        );
      });
      const lifetime = document.act;
      assertLifecycleAct(row.roster, document.process, lifetime);
      const product = row.attachment?.documents?.find(
        (doc) =>
          sameDocumentAct(lifetime, doc) &&
          doc.access.kind === "pea" &&
          doc.access.acquisition === id,
      );
      if (!product) {
        const sdk = row.documents?.filter((doc) => doc.openId === lifetime.fence.openId) ?? [];
        throw refused(
          `Acquisition '${id}' ${sdk.length !== 1 ? `has ${sdk.length} SDK documents with its openId in its process now.` : `joins no single independent product document: ${unindependent(sdk[0]!) ?? "no product join"}.`}`,
          "acquisition.unproven",
        );
      }
      const basis: Basis =
        ctx.caller.kind === "human"
          ? { kind: "human" }
          : { kind: "acquisition", id, scope: { kind: "document", lifetime } };
      return {
        refinement: { basis },
        effects: [
          {
            kind: "session",
            session: `${document.process.pid}:${document.process.processStartUtc}`,
          },
          { kind: "file", path: acquired.intent.document!.result },
          { kind: "file", path: acquired.intent.document!.diffPlan },
        ],
        prepare: async () => {
          const target = await releaseTarget(getConfig(), acquired);
          if (!target) throw refused("The acquired Revit is no longer running");
          if (existsSync(acquired.intent.document!.result))
            throw refused(
              `${acquired.intent.document!.result} exists; a handover result is create-only`,
            );
          return { target, open: true, acquired, removals: [] };
        },
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const config = getConfig();
        const { target, acquired } = execution.prepared;
        const id = ctx.admission.input.acquisition;
        const document = acquired.document!.act;
        const sdkOpenId = document.fence.openId;
        const expectSession = target!.expectSession!;
        const intent = acquired.intent.document!;
        const detached = "detach" in intent.origin && intent.origin.detach;
        const folder = dirname(intent.result);
        yield* execution.step("file", "acquisition.result-folder", { to: folder }, () =>
          io(() => reserveFolder(acquired.intent.root, folder)),
        );
        const save: StepInput = {
          document,
          expectSession,
          argv: docSaveArgv({
            doc: sdkOpenId,
            ...target!.selection,
            out: intent.result,
            worksets: detached ? "preserve" : undefined,
            release: "none",
            requestId: REQUEST_ID,
            expectSession,
            expectDoc: document,
          }),
        };
        yield* runSdk(
          config,
          execution,
          "instances.handover.save",
          save,
          { process: target!.process },
          false,
          beforeDocumentSend(target!.process, document),
        );
        return yield* execution.step(
          "file",
          "acquisition.handover",
          { to: intent.diffPlan, result: intent.result },
          () =>
            io(async () => {
              const result = { path: intent.result, ...(await hashFile(intent.result)) };
              const baseline =
                "baseline" in intent.origin
                  ? acquired.baseline
                  : { kind: "new", template: intent.origin.template };
              // ponytail: no domain snapshot extractor is wired to acquisitions yet; hashes are provenance.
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
              // Save may update the work copy; retain its post-save bytes as the cleanup expectation.
              const work =
                "work" in intent.origin
                  ? { path: intent.origin.work, ...(await hashFile(intent.origin.work)) }
                  : null;
              return { result, diffPlan: intent.diffPlan, work };
            }),
        );
      }),
  });
}

function cleanupCommand(getConfig: () => DesktopHostConfigValue, getPeaWork: () => string) {
  return command(commands["instances.cleanup"], releasePreparedSchema, {
    bind: async (ctx) => {
      const config = getConfig();
      const { acquisition: id, unsaved } = ctx.admission.input;
      const acquired = heldAcquisition(ctx, id);
      const removals = temporaryFiles(acquired).filter((path) => existsSync(path));
      // Guard 2 (ADR 0038), read here so a held cleanup answers at once: discarding is the person's
      // act while the acquisition's open project document has unsaved changes.
      if (unsaved === "discard" && acquired.document && guards(ctx.caller)) {
        const target = await releaseTarget(config, acquired);
        const open = target
          ? (await listDocuments(config, target.selection, target.process)).find(
              (doc) => doc.openId === acquired.document!.act.fence.openId,
            )
          : undefined;
        if (open) {
          await beforeDocumentSend(target!.process, acquired.document.act)();
          guardDiscard(ctx.caller, [open], "cleanup");
        }
      }
      return {
        refinement: { basis: releaseBasis(ctx, id) },
        claims: [{ kind: "reconciliation", id }],
        effects: [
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
        prepare: async () => {
          const target = await releaseTarget(config, acquired);
          const listed =
            target && acquired.document
              ? await listDocuments(config, target.selection, target.process)
              : [];
          const act = acquired.document?.act;
          const held = listed.find((doc) => doc.openId === act?.fence.openId);
          if (act && target) {
            const roster = await hostMachineFace.roster();
            if (
              held ||
              roster.some((socket) => socket.documents?.some((doc) => doc.key === act.key))
            )
              assertLifecycleAct(roster, target.process, act);
          }
          const origin = acquired.intent.document?.origin;
          const saved = acquired.handover ? acquired.handover.work : acquired.baseline;
          const changed =
            // An unread stamp counts as changed (fail closed).
            (held && held.stamp?.isModified !== false) ||
            (origin &&
              "work" in origin &&
              saved &&
              existsSync(origin.work) &&
              (await hashFile(origin.work)).sha256 !== saved.sha256);
          if (changed && unsaved === "keep")
            throw refused(
              `Acquisition '${id}' holds changes no handover saved; retain the work copy for recovery, or clean up with unsaved discard.`,
              acquired.handover ? "acquisition.changed-after-handover" : "domain.refused",
            );
          return {
            target,
            open: held !== undefined,
            acquired,
            removals: removals.filter((path) => existsSync(path)),
          };
        },
      };
    },
    run: (ctx, execution) =>
      Effect.gen(function* () {
        const config = getConfig();
        const { target, open, acquired, removals } = execution.prepared;
        const { acquisition: id, unsaved } = ctx.admission.input;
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
          const close: StepInput = {
            document,
            expectSession,
            argv: docCloseArgv({
              doc: document.fence.openId,
              ...target!.selection,
              unsaved: unsaved!,
              requestId: REQUEST_ID,
              expectSession,
              expectDoc: document,
            }),
          };
          yield* runSdk(
            config,
            execution,
            "instances.cleanup.close",
            close,
            { process: target.process },
            false,
            beforeDocumentSend(target.process, document),
          );
          outcome.closed = document.key;
        }
        for (const path of removals) {
          const removed = yield* execution.step("file", "acquisition.remove", { to: path }, () =>
            io(() => removeReserved(acquired.intent.root, path)),
          );
          if (removed.removed) outcome.removed.push(path);
        }
        outcome.kept = yield* io(() =>
          removeEmptyAcquisitionRoot(getPeaWork(), acquired.intent.root),
        );
        if (acquired.process && target) {
          // Only the Revit this acquisition started, and only once nothing else is open there.
          const left = yield* io(() => listDocuments(config, target.selection, target.process));
          if (left.length)
            throw new ActionIncomplete(
              `Kept the Revit acquisition '${id}' started: ${left.length} other document(s) are open there`,
              outcome,
            );
          const stop: StepInput = {
            expectSession,
            argv: sessionStopArgv({
              ...target.selection,
              unsaved: "discard",
              requestId: REQUEST_ID,
              expectSession,
            }),
          };
          yield* runSdk(config, execution, "instances.cleanup.stop", stop, {
            process: target.process,
          });
          outcome.stopped = acquired.process;
        }
        return outcome;
      }),
  });
}
