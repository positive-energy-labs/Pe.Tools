import {
  type Caller,
  type DocumentActTarget,
  type DocumentKey,
  type Footprint,
  type RefusalCode,
} from "@pe/host-contracts/agent";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { Effect, Schema } from "effect";
import { HOST_CONTRACT_VERSION } from "./build-stamp.ts";

import {
  Refused,
  RequestIdentity,
  type FleetDocument,
  type Writer,
  type RevitRead,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { tsOnlyOperationCatalog } from "@pe/product-catalog/operations";

type GeneratedOperation = (typeof hostOpCatalog)[number];
const generatedByKey = new Map<string, GeneratedOperation>(
  hostOpCatalog.map((operation) => [operation.key, operation]),
);

const refuse = (problem: RefusalCode, status: number, message: string) =>
  new Refused({ next: { kind: "again" }, problem, status, message });

const boundOperationsSchema = Schema.Struct({
  hostContractVersion: Schema.Number,
  keys: Schema.Array(Schema.String),
});

export function boundOperations(value: unknown): {
  readonly keys: readonly string[];
  readonly operations: readonly GeneratedOperation[];
} {
  const answer = Schema.decodeUnknownSync(boundOperationsSchema)(value);
  if (answer.hostContractVersion !== HOST_CONTRACT_VERSION)
    throw refuse(
      "operation.contract",
      409,
      `Revit speaks host contract ${answer.hostContractVersion} and this host speaks ${HOST_CONTRACT_VERSION}; rebuild the one that is behind.`,
    );
  const unknown = answer.keys.filter((key) => !generatedByKey.has(key));
  if (unknown.length)
    throw refuse(
      "operation.contract",
      409,
      `Revit binds operations this host's generated catalog does not know: ${unknown.join(", ")}. Regenerate the catalog (pnpm --filter @pe/host-contracts codegen) or rebuild the Revit add-in.`,
    );
  return {
    keys: answer.keys,
    operations: answer.keys.flatMap((key) => generatedByKey.get(key) ?? []),
  };
}

export function checkDocumentKind(needs: string, document: FleetDocument) {
  const family = document.isFamilyDocument;
  if (
    (family === true && (needs === "project" || needs === "project-document")) ||
    (family === false && (needs === "family" || needs === "family-document"))
  )
    throw refuse(
      "target.wrong-document-kind",
      409,
      `This needs a ${family ? "project" : "family"} document, and '${document.act.key}' is a ${family ? "family" : "project"}. Choose another documentKey from find.`,
    );
}

export async function operationDefinition(
  key: string,
  by: Writer,
  revitRead?: RevitRead["Service"],
  sessionId?: string,
) {
  const local = tsOnlyOperationCatalog.find((row) => row.key === key);
  if (local) return local;
  const generated = generatedByKey.get(key);
  if (!generated) throw refuse("read.contract", 404, `Generated metadata unavailable for '${key}'`);
  if (!revitRead || !sessionId) return generated;
  // effect-edge: island, phase 5
  const answer = await Effect.runPromise(
    revitRead
      .native("host.ops.catalog", {
        via: null,
        request: {},
        target: { kind: "session", session: sessionId },
      })
      .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideService(RequestIdentity, by)),
  );
  const bound = boundOperations(answer.body).operations.find((row) => row.key === key);
  if (!bound)
    throw refuse(
      "operation.unavailable",
      409,
      `Operation '${key}' is not bound by the connected Revit session.`,
    );
  return bound;
}

export function admitScript(
  caller: Caller,
  target: { readonly key: DocumentKey; readonly fence?: DocumentActTarget["fence"] },
  door: string,
): Footprint {
  if (caller.kind === "anonymous")
    throw refuse("context.missing", 401, `Refused at ${door}: no caller context.`);
  if (caller.kind === "service" || (caller.kind === "external-mcp" && !caller.device))
    throw refuse(
      "grant.context-cannot-hold",
      403,
      `Refused at ${door}: ${caller.kind === "service" ? "service callers have no product write authority" : "an MCP client writes only once a person pairs it in Sharing settings"}.`,
    );
  if (!target.fence)
    throw refuse("grant.required", 403, "A script write requires an exact document fence.");
  return [{ kind: "document", key: target.key }];
}
