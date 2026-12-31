import {
  mapSdkCustody,
  nativeProcessSchema,
  sameOpenFence,
  type Consumed,
  type DocumentActTarget,
  type Footprint,
  type NativeProcess,
  type SdkSessionSelection,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import { parseProcessStartUtcToTicks } from "@pe/host-contracts/node/service-identity";
import type {
  PublicSessionObservation,
  TrackedDocumentSummary,
} from "@pe/host-contracts/pe-revit-contract";
import { Refused, type BindContext, type Bound } from "@pe/host-core";
import { productRefusal, productTry } from "@pe/host-internal/product-command";
import { Effect, Option } from "effect";
import { randomUUID } from "node:crypto";
import { type DesktopHostConfigValue } from "../desktop-config.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  sessionOwnedByConfig,
  type RevitOperatorService,
} from "../local/revit-transport.ts";
import { MachineOwner, processOf, sessionMayBeLive, type AttachmentRead } from "../machine.ts";
import { documentCensus } from "../sdk-document-identity.ts";
import { operatorCall } from "./operator.ts";

export type Incarnation = { selection: SdkSessionSelection; process: NativeProcess };
export type Target = Incarnation & {
  readonly launchId: string;
  readonly custody: "controlled" | "observed";
  readonly pipeName: string | null;
};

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

export function sameProcessStartUtc(a: string, b: string): boolean {
  if (a === b) return true;
  const ticksA = parseProcessStartUtcToTicks(a);
  const ticksB = parseProcessStartUtcToTicks(b);
  if (ticksA && ticksB) return ticksA === ticksB;
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  return Number.isFinite(msA) && msA === msB;
}

export function processGone(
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

export const controlDocument = (
  docs: readonly TrackedDocumentSummary[] | null | undefined,
  target: DocumentActTarget,
) => docs?.find((doc) => matchesAct(target, docSummaryToAct(doc)));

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

export const lifecycleRoster = Effect.fnUntraced(function* (problem: RefusalCode) {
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

export const observeLifecycle = Effect.fn("Instances.observeLifecycle")(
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
    if (document && !controlDocument(documents, document))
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

export type ControlPrepared<I = unknown> = {
  readonly target: Target;
  readonly input: I;
  readonly stepId: string;
  readonly documents?: readonly TrackedDocumentSummary[] | null;
  readonly openDocuments?: string;
};

export const bindControl = <I>(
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
