import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  openFenceSchema,
  sdkSessionReferenceSchema,
  sdkSessionSelectionSchema,
  type Address,
  type DocumentKey,
  type DocumentLineageEvent,
  type ExecutionTarget,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { productPathNames } from "@pe/host-contracts/contracts";

import { Effect, Stream } from "effect";

import {
  HOST_RPC_BRIDGE_SESSION_HEADER,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  HOST_RPC_SDK_SESSION_HEADER,
  type HostSessionScope,
} from "@pe/host-contracts/operation-types";
import { resolveRoster, Refused, RevitFleet, type FleetRoster } from "@pe/host-core";
import { type TargetDocumentRow } from "@pe/host-internal/target-homes";
import { SaveAsOccupied, type RouteWorkspace } from "@pe/runtime";
import { DesktopHostConfig } from "./desktop-config.ts";
import { occurrenceSchema, type Expiry, type HostFacts } from "./host-facts.ts";
import { listBridgeSessions } from "./local-ops.ts";
import type { ShellRoster, ShellState } from "./shell-state.ts";
import { observeRevitRoster, recordRevitConnection } from "./update-startup.ts";

const sdkSessionTargetSchema = z.union([sdkSessionSelectionSchema, sdkSessionReferenceSchema]);

export const HOST_RPC_DOCUMENT_FENCE_HEADER = "x-pe-document-fence";

type TargetHeaders = Readonly<Record<string, string | undefined>>;
/** Local operations can intersect SDK, bridge and document selectors. Native reads execute on one
 * address, so lower-priority headers (and, for key-only reads, the fence) are never evaluated. */
function decodeTargetHeaders<K extends string, S>(
  headers: TargetHeaders,
  keyOf: (decoded: string) => K,
  sdkSchema: z.ZodType<S>,
  mode: "scope" | "native" | "native-key",
) {
  const fullScope = mode === "scope";
  const bridge = headers[HOST_RPC_BRIDGE_SESSION_HEADER];
  const bridgeSessionId = fullScope ? bridge : bridge?.trim() || undefined;
  const key = headers[HOST_RPC_DOCUMENT_KEY_HEADER];
  const documentKey =
    key === undefined || (!fullScope && !key) ? undefined : keyOf(decodeURIComponent(key));
  const rawFence =
    fullScope || (documentKey && mode === "native")
      ? headers[HOST_RPC_DOCUMENT_FENCE_HEADER]
      : undefined;
  const rawSdk = headers[HOST_RPC_SDK_SESSION_HEADER];
  const sdk = fullScope ? rawSdk : documentKey || bridgeSessionId ? undefined : rawSdk || undefined;
  const fence = rawFence === undefined ? undefined : JSON.parse(decodeURIComponent(rawFence));
  return {
    ...(documentKey !== undefined && { documentKey }),
    ...(rawFence !== undefined && {
      documentFence: fullScope
        ? documentActTargetSchema.parse({ key: documentKey, fence }).fence
        : openFenceSchema.parse(fence),
    }),
    ...(sdk !== undefined && { session: sdkSchema.parse(JSON.parse(sdk)) }),
    ...(bridgeSessionId !== undefined && { bridgeSessionId }),
  };
}

// The Pe asset doors historically accept any nonempty lookup key until a fence binds it.
const assetLookupKey = (key: string) => {
  if (!key) throw Error("Pass one document key");
  return key;
};

export const readSessionScope = (
  headers: TargetHeaders,
  mode: "scope" | "asset" = "scope",
): HostSessionScope =>
  decodeTargetHeaders(
    headers,
    mode === "asset" ? assetLookupKey : documentKeySchema.parse,
    sdkSessionTargetSchema,
    "scope",
  );

export function readExecutionTarget(
  headers: TargetHeaders,
  mode: "native" | "native-key",
): ExecutionTarget | undefined {
  const {
    documentKey: key,
    documentFence: fence,
    bridgeSessionId: session,
    session: selection,
  } = decodeTargetHeaders(headers, documentKeySchema.parse, sdkSessionSelectionSchema, mode);
  if (key) return { kind: "document", key, ...(session && { session }), ...(fence && { fence }) };
  if (session) return { kind: "session", session };
  return selection && { kind: "sdk-session", selection };
}

/** Translate the SDK roster and lineage from a `@pe/host-core` `FleetRoster` snapshot. */
const shellRoster = Effect.fnUntraced(function* (roster: FleetRoster) {
  const sessions = yield* listBridgeSessions(Effect.succeed(roster));
  const documents = roster.documents.map((doc) => ({
    key: doc.act.key,
    fence: doc.act.fence as OpenFence | null,
  }));
  const lineage: readonly DocumentLineageEvent[] = roster.lineage ?? [];
  return { documents, sessions, lineage } satisfies ShellRoster;
});

export function lineageWorkMoves(
  applications: readonly DocumentLineageEvent[],
): Parameters<RouteWorkspace["applyDocumentLineage"]>[0] {
  return applications.map((event) => {
    if (
      !event.fromFence ||
      !event.toFence ||
      event.fromFence.incarnationId !== event.incarnationId ||
      event.toFence.incarnationId !== event.incarnationId ||
      event.fromFence.openId !== event.toFence.openId ||
      event.fromFence.keyEpoch >= event.toFence.keyEpoch
    )
      throw Error("Save As lineage lacks an attested destination lifetime");
    return { id: `${event.lineageId}#${event.seq}`, from: event.fromKey, to: event.toKey };
  });
}

export interface DocumentRow {
  readonly key: DocumentKey;
  readonly session: string;
  readonly fence: OpenFence | null;
  readonly address: Address | null;
  readonly projectHome?: string | null;
}

export const documentRowSchema = z.object({
  key: documentKeySchema,
  session: z.string(),
  fence: openFenceSchema.nullable(),
  address: addressSchema.nullable(),
  projectHome: z.string().nullable().optional(),
});

export function resolveSessionInRoster(
  roster: FleetRoster,
  scope: HostSessionScope,
): Effect.Effect<{ readonly sessionId: string; readonly document?: TargetDocumentRow }, Refused> {
  const result = resolveRoster(roster, scope);
  if (result instanceof Refused) {
    const problem =
      result.problem === "document-closed"
        ? "target.closed"
        : result.problem === "ambiguous"
          ? "target.ambiguous"
          : result.problem;
    return Effect.fail(
      problem === result.problem
        ? result
        : // The roster's own fact rides through the rename: a roster check sends nothing.
          new Refused({
            status: result.status,
            message: result.message,
            problem,
            ...(result.dispatched && { dispatched: result.dispatched }),
          }),
    );
  }
  return Effect.succeed({ sessionId: result.sessionId, document: result.document });
}

const emptyId = "00000000-0000-0000-0000-000000000000";
const expirySlots = z.array(z.uuid()).length(65);
export async function readExpiry(file: FileHandle, listed: readonly { name: string }[]) {
  if ((await file.stat()).size !== 16 + 65 * 37) return "corrupt" as const;
  const [header, ...slots] = (await file.readFile("utf8")).split("|");
  const count = Number(header);
  const ids = slots.slice(0, slots.findLastIndex((id) => id !== emptyId) + 1);
  if (
    !/^\d{16}$/.test(header) ||
    !Number.isSafeInteger(count) ||
    !expirySlots.safeParse(slots).success ||
    !ids.length ||
    ids.length > count ||
    ids.includes(emptyId)
  )
    return "corrupt" as const;
  // The marker lands before deletion. Check even the excess files outside the import cap.
  if (listed.some((f) => f.name.endsWith(`-${ids[0]}.json`))) return;
  return { count, ids };
}

/** Revit publishes immutable files even while the host is down. A partial or inaccessible
 * entry must not starve its neighbours. Only mark a batch seen after its SQLite commit. */
export function occurrenceScan(folder: string, facts: HostFacts) {
  let seen = new Set<string>();
  let after = "";
  let lastExpiry: string | undefined;
  return Effect.tryPromise(async (signal) => {
    const listing = await readdir(folder, { withFileTypes: true });
    const files = listing
      .filter((f) => f.isFile() && /^\d{19}-[a-f0-9-]{36}\.json$/.test(f.name))
      .map((f) => f.name)
      .sort();
    const retained = files.map((name) => name.slice(20, -5));
    const next = new Set<string>();
    const batch = [];
    // Resume after the last attempt, including failures, so a bad page cannot starve the next.
    const start = Math.max(
      0,
      files.findIndex((name) => name > after),
    );
    let budget = 1024;
    let failures = 0;
    for (let i = 0; i < files.length; i++) {
      const name = files[(start + i) % files.length]!;
      if (signal.aborted) return;
      if (!seen.has(name)) {
        if (!budget--) break;
        after = name;
        try {
          const file = await open(join(folder, name), "r");
          try {
            if ((await file.stat()).size > 128 * 1024) throw Error("Oversize native occurrence");
            const record = occurrenceSchema.parse(JSON.parse(await file.readFile("utf8")));
            if (record.Id !== name.slice(20, -5)) throw Error("Occurrence identity mismatch");
            batch.push(record);
          } finally {
            await file.close();
          }
        } catch (error) {
          if (!failures++) console.warn("Unreadable document occurrence", name, error);
          continue;
        }
      }
      if (next.size < 1024) next.add(name);
    }
    if (signal.aborted) return;
    let expiry: Expiry | undefined;
    if (listing.some((f) => f.name === "expired")) {
      expiry = "unsettled";
      try {
        const file = await open(join(folder, "expired"), "r");
        try {
          expiry = (await readExpiry(file, listing)) ?? "unsettled";
        } finally {
          await file.close();
        }
      } catch (error) {
        console.warn("Unreadable occurrence expiry marker", error);
      }
    }
    if (signal.aborted) return;
    const stamp =
      typeof expiry === "object" ? `${expiry.count}:${expiry.ids[0]}:${expiry.ids.length}` : expiry;
    const key = `${stamp}:${files.length > 1024}`;
    if (batch.length || next.size !== seen.size || key !== lastExpiry)
      facts.importNative(batch, retained, expiry);
    lastExpiry = key;
    seen = next;
  });
}

function observeOccurrences(folder: string, facts: HostFacts) {
  return occurrenceScan(folder, facts).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        if ((error.cause as NodeJS.ErrnoException)?.code !== "ENOENT")
          console.warn("Document occurrence scan failed", error);
      }),
    ),
    Effect.andThen(Effect.sleep("2 seconds")),
    Effect.forever,
  );
}

/** Fleet arrivals and document lineage advance the same shell inventory. */
export const bindShellInventory = Effect.fn("ShellInventory.bind")(function* (
  fleet: RevitFleet["Service"],
  shell: ShellState,
  inventoryInput: { current?: object; committed?: object },
  applyLineage: (
    moves: ReturnType<typeof lineageWorkMoves>,
    commit: Parameters<NonNullable<Parameters<ShellState["ingest"]>[1]>>[1],
  ) => ReturnType<RouteWorkspace["applyDocumentLineage"]>,
  log: HostFacts,
) {
  const config = yield* DesktopHostConfig;
  const folder = config
    .stateTree()
    .directory(productPathNames.globalDirectoryName, "element-digests", "occurrences");
  yield* Effect.forkScoped(observeOccurrences(folder.path, log));
  let rollover = false;
  let observed = new Map<string, DocumentKey>();
  let knownSessions = new Set<string>();
  const recordDocuments = async ({ documents }: ShellRoster) => {
    const events: Parameters<HostFacts["appendAll"]>[0][number][] = [];
    const current = new Map(
      documents.flatMap(({ fence, key }) =>
        fence ? [[JSON.stringify([fence.incarnationId, fence.openId]), key] as const] : [],
      ),
    );
    for (const [lifetime, document] of current) {
      const prior = observed.get(lifetime);
      if (prior === document) continue;
      events.push({
        kind: "document-lifecycle",
        action: prior ? "inventory-moved" : "inventory-arrived",
        document: prior ?? document,
        next: document,
        lifetime,
      });
    }
    for (const [lifetime, document] of observed)
      if (!current.has(lifetime))
        events.push({
          kind: "document-lifecycle",
          action: "inventory-departed",
          document,
          next: null,
          lifetime,
        });
    await log.appendAll(events);
    observed = current;
  };
  const refresh = (roll: boolean) =>
    Effect.suspend(() => {
      rollover ||= roll;
      const sampled = inventoryInput.current;
      return fleet.roster.pipe(
        Effect.flatMap(shellRoster),
        Effect.flatMap((snapshot) =>
          Effect.tryPromise({
            try: async () => {
              if (sampled !== inventoryInput.current) return;
              const previous = inventoryInput.committed;
              inventoryInput.committed = sampled;
              try {
                await shell.ingest(
                  snapshot,
                  (applications, finish) => {
                    inventoryInput.committed = previous;
                    const moves = lineageWorkMoves(applications);
                    return applyLineage(moves, () => {
                      inventoryInput.committed = sampled;
                      finish();
                    });
                  },
                  rollover,
                );
                rollover = false;
              } catch (error) {
                inventoryInput.committed = previous;
                throw error;
              }
              await recordDocuments(snapshot);
            },
            catch: (error) =>
              error instanceof SaveAsOccupied
                ? error
                : Error("Could not commit document inventory"),
          }),
        ),
        Effect.match({
          onSuccess: () => {},
          onFailure: (error) =>
            shell.update({ Inventory: { kind: "failure", error: String(error) } }),
        }),
      );
    });
  yield* refresh(false);
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) => {
      if (event.type === "document-changed") return Effect.void;
      inventoryInput.current = event;
      if (event.type === "session-ended") {
        knownSessions.delete(event.sessionId);
        return refresh(true);
      }
      if (config.lane === "installed") observeRevitRoster(event.roster.sessions);
      const nextSessions = new Set(event.roster.sessions.map((s) => s.sessionId));
      const arrivals = event.roster.sessions.filter((s) => !knownSessions.has(s.sessionId));
      for (const { sdkSessionId } of arrivals) recordRevitConnection(sdkSessionId, config);
      const membershipChanged = nextSessions.size !== knownSessions.size || arrivals.length > 0;
      knownSessions = nextSessions;
      return refresh(membershipChanged);
    }).pipe(Effect.ignore),
  );
});
