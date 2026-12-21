import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import {
  builtinLocalSchemas,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  type OpRequestOf,
} from "@pe/host-contracts/operation-types";
import { adoptTerminalContext, resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import { contextFetch } from "@pe/runtime/context";
import { Schema } from "effect";

async function client() {
  const base = resolveHostBaseUrl();
  await adoptTerminalContext();
  return createPeClient(base, contextFetch);
}

// Plain Node callers have no type checker. An absent History header or observation
// would turn a saved read into a live one.
function required(name: string, value: string) {
  if (typeof value !== "string" || !value.trim()) throw Error(`Missing ${name}`);
  return value;
}

/** The original answer, including its evaluation and provenance. A miss rejects. */
export async function savedRead(read: string, args: unknown, historyPoint: string) {
  const point = required("historyPoint", historyPoint);
  return (await client()).call(
    "reads.value",
    { body: { read, args } },
    { headers: { "x-pe-history-point": point } },
  );
}

/** Current tiers, including unavailable homes, absent files and errors. */
export async function settingsTiers(owner: string, documentKey: string) {
  const key = "settings.tiers.read";
  const document = required("documentKey", documentKey);
  const host = await client();
  const result = await host.call(
    "operation.call",
    { body: { key, request: { owner } } },
    { headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(document) } },
  );
  return Schema.decodeUnknownSync(builtinLocalSchemas[key].response)(result);
}

type Question = OpRequestOf<"space.query">["question"];

/** One dated observation, including named gaps. Scenes publish a picture and its recipe. */
export async function spaceQuery({
  documentKey,
  observationId,
  question,
}: {
  documentKey: string;
  observationId: string;
  question: Question & { kind: Exclude<Question["kind"], "scene"> };
}) {
  const key = "space.query";
  const request = Schema.decodeUnknownSync(builtinLocalSchemas[key].request)({
    documentKey: required("documentKey", documentKey),
    observationId: required("observationId", observationId),
    question,
  });
  if (request.question.kind === "scene") throw Error("A scene publishes a picture");
  const host = await client();
  const result = await host.call("operation.call", { body: { key, request } });
  return Schema.decodeUnknownSync(builtinLocalSchemas[key].response)(result);
}
