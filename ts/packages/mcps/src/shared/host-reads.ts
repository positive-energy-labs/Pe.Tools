import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import {
  builtinLocalSchemas,
  HOST_RPC_DOCUMENT_KEY_HEADER,
  type OpRequestOf,
} from "@pe/host-contracts/operation-types";
import { adoptTerminalContext, resolveHostBaseUrl } from "@pe/product-catalog/node/host-config";
import { contextFetch } from "@pe/runtime/context";
import { Schema } from "effect";

export async function hostClient() {
  const base = resolveHostBaseUrl();
  await adoptTerminalContext();
  return createPeClient(base, contextFetch);
}

function required(name: string, value: string) {
  if (typeof value !== "string" || !value.trim()) throw Error(`Missing ${name}`);
  return value;
}

export async function savedRead(read: string, args: unknown, historyPoint: string) {
  const point = required("historyPoint", historyPoint);
  return (await hostClient()).call(
    "reads.value",
    { body: { read, args } },
    { headers: { "x-pe-history-point": point } },
  );
}

export async function settingsTiers(owner: string, documentKey: string) {
  const key = "settings.tiers.read";
  const document = required("documentKey", documentKey);
  const host = await hostClient();
  const result = await host.call(
    "operation.call",
    { body: { key, request: { owner } } },
    { headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(document) } },
  );
  return Schema.decodeUnknownSync(builtinLocalSchemas[key].response)(result);
}

type Question = OpRequestOf<"space.query">["question"];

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
  const host = await hostClient();
  const result = await host.call("operation.call", { body: { key, request } });
  return Schema.decodeUnknownSync(builtinLocalSchemas[key].response)(result);
}
