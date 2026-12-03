import { Schema } from "effect";
import { nativeDispatchDeclaration } from "./command-registry.ts";
import {
  documentActTargetSchema,
  type Caller,
  type ExecutionTarget,
  nativePrincipals,
  type Principal,
} from "@pe/agent-contracts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/mcps/product-operations";
import { readBridge } from "./bridge.ts";
import { type RevitBridge } from "@pe/host-internal/bridge";
import { refused } from "@pe/host-internal/command-executor";
import { Refused } from "@pe/host-internal/refused";
import { runSdkBoundary, type SdkSession } from "./sdk-session.ts";

type GeneratedOperation = (typeof hostOpCatalog)[number];
type CatalogEntry = { fingerprint: string; rows: Promise<readonly GeneratedOperation[]> };
const catalogs = new WeakMap<object, Map<string, CatalogEntry>>();
const generatedByKey = new Map<string, GeneratedOperation>(
  hostOpCatalog.map((operation) => [operation.key, operation]),
);

const boundOperationsSchema = Schema.Struct({
  hostContractVersion: Schema.Number,
  keys: Schema.Array(Schema.String),
});

/**
 * A Revit session's `host.ops.catalog` answer joined to the generated catalog, which owns every
 * row's schemas and metadata (HostProtocol 58). A key the generated catalog does not know, or another
 * contract version, means the host and the Revit add-in come from different builds: refused, named.
 */
export function boundOperations(value: unknown): readonly GeneratedOperation[] {
  const answer = Schema.decodeUnknownSync(boundOperationsSchema)(value);
  if (answer.hostContractVersion !== HOST_CONTRACT_VERSION)
    throw refused(
      `Revit speaks host contract ${answer.hostContractVersion} and this host speaks ${HOST_CONTRACT_VERSION}; rebuild the one that is behind.`,
    );
  const operations = answer.keys.flatMap((key) => generatedByKey.get(key) ?? []);
  const unknown = answer.keys.filter((key) => !generatedByKey.has(key));
  if (unknown.length)
    throw refused(
      `Revit binds operations this host's generated catalog does not know: ${unknown.join(", ")}. Regenerate the catalog (pnpm --filter @pe/host-contracts codegen) or rebuild the Revit add-in.`,
    );
  return operations;
}

/** Registry bindings precede bridge registration. Retain metadata, never a native response/receipt. */
async function operationRows(bridge: RevitBridge["Service"], target: SdkSession) {
  const read = async () => {
    const answer = await runSdkBoundary(
      readBridge<unknown>(bridge, { session: target.sessionId, key: null }, "host.ops.catalog", {}),
    );
    return boundOperations(answer);
  };
  let held = catalogs.get(bridge);
  if (!held) {
    held = new Map();
    catalogs.set(bridge, held);
    const entries = held;
    bridge.subscribe((event) => {
      if (event.kind === "connected" || event.kind === "disconnected")
        entries.delete(event.sessionId);
    });
  }
  const fingerprint = JSON.stringify([
    target.processId,
    target.processStartUtcUnixMs,
    target.buildStamp,
    target.state?.runtimeAssemblies,
  ]);
  const previous = held.get(target.sessionId);
  if (previous?.fingerprint === fingerprint) return previous.rows;
  const entries = held;
  const entry: CatalogEntry = { fingerprint, rows: Promise.resolve([]) };
  entries.set(target.sessionId, entry);
  entry.rows = read().then(
    (rows) => {
      if (entries.get(target.sessionId) !== entry)
        throw refused("Bridge attachment changed while reading operation catalog");
      return rows;
    },
    (error) => {
      if (entries.get(target.sessionId) === entry) entries.delete(target.sessionId);
      throw error;
    },
  );
  return entry.rows;
}
/** One rule for /call and /actions: a declared human-only op refuses every other caller. */
export function requireEligibleCaller(
  definition: { key: string; principal?: readonly Principal[] },
  caller: Caller,
  door: string,
) {
  if (definition.principal && !definition.principal.some((principal) => principal === caller.kind))
    throw new Refused({
      code: "human.only",
      door,
      reason: `'${definition.key}' is unavailable to ${caller.kind} callers.`,
    });
}
export async function operationDefinition(
  key: string,
  bridge: RevitBridge["Service"],
  target?: SdkSession,
) {
  const local = tsOnlyOperationCatalog.find((row) => row.key === key);
  if (local) return local;
  const generated = nativeDispatchDeclaration(key);
  if (!generated) throw refused(`Generated metadata unavailable for '${key}'`);
  if (!target) throw refused("An SDK-resolved attachment is required");
  const definition = (await operationRows(bridge, target)).find((row) => row.key === key);
  if (!definition) throw refused(`This Revit session does not bind '${key}'`);
  if (!["Read", "TransactRead", "SessionWrite", "ModelWrite"].includes(generated.effect))
    throw refused(`Unknown operation effect for '${key}'`);
  return {
    ...definition,
    effect: generated.effect,
    principal: nativePrincipals(definition.actor),
  };
}
export function assertExplicitDocumentKey(
  key: string,
  needs: string,
  documentKey?: string | null,
): void {
  if (!isTsOnlyOperationKey(key) && needs !== "nothing" && needs !== "session" && !documentKey)
    throw refused(
      "A matching exact open document lifetime is required; no active-document fallback",
    );
}
export function gatewayTarget(
  key: string,
  needs: string,
  session?: SdkSession,
  documentKey?: string,
): Exclude<ExecutionTarget, { kind: "sdk-session" }> {
  if (isTsOnlyOperationKey(key)) return { kind: "host" };
  if (!session) throw refused("An SDK-resolved attachment is required");
  if (needs === "nothing" || needs === "session")
    return { kind: "session", session: session.sessionId };
  const held = documentKey
    ? (session.state?.openDocuments.filter((doc) => doc.key === documentKey) ?? [])
    : [];
  const document = held.length === 1 ? held[0] : undefined;
  const act = documentActTargetSchema.safeParse({ key: document?.key, fence: document?.fence });
  if (
    !document ||
    !act.success ||
    (needs === "family-document" && !document.isFamilyDocument) ||
    (needs === "project-document" && document.isFamilyDocument)
  )
    throw refused(
      "A matching exact open document lifetime is required; no active-document fallback",
    );
  return { kind: "document", ...act.data };
}
