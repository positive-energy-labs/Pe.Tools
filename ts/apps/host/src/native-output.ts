import { readFile } from "node:fs/promises";
import { Effect, Layer } from "effect";
import { Refused, RevitRead, RequestIdentity } from "@pe/host-core";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import {
  callPolicies,
  captureReceiptSchema,
  documentKeySchema,
  nativeOutputSchema,
  nativeReadValue,
  type Caller,
} from "@pe/host-contracts/agent";
import type { EvidenceStoreValue } from "./evidence/routes.ts";
import type { HostOperationKey, OpResponseOf } from "@pe/host-contracts/operation-types";

export const projectNativeOutput = (
  pictures: EvidenceStoreValue,
  key: string,
  value: unknown,
  request: unknown,
  target: { documentKey?: string | null },
  caller: Caller,
  origin = "",
) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (callPolicies[key]?.capture !== true) return value;
      const out = nativeOutputSchema(key as HostOperationKey);
      if (
        value &&
        typeof value === "object" &&
        "capture" in value &&
        captureReceiptSchema.safeParse(value.capture).success
      )
        return out.parse(value);
      const { filePath, ...body } = nativeResponseSchema(key as HostOperationKey).parse(
        value,
      ) as OpResponseOf<"revit.context.view-image">;
      if (body.refused) return out.parse({ ...body, capture: null, imageUrl: null });
      if (!filePath) throw Error("View image has no PNG path and no refusal reasons");
      const focus =
        (request as { focus?: import("@pe/host-contracts/agent").CaptureReceipt["focus"] } | null)
          ?.focus ?? null;
      const capture = await pictures.keep(
        await readFile(filePath, { signal }),
        {
          origin: /^(?:web|page):./.test(origin)
            ? origin
            : caller.kind === "human"
              ? "human"
              : "agent",
          document: documentKeySchema.safeParse(target.documentKey).success
            ? { key: documentKeySchema.parse(target.documentKey) }
            : {},
          view: {
            ...(body.view.elementId != null && { id: body.view.elementId }),
            ...(body.view.label && { name: body.view.label }),
          },
          focus,
          marks: body.marks,
          registration: body.registration ? { ...body.registration } : null,
        },
        signal,
      );
      return out.parse({ ...body, capture, imageUrl: capture.url });
    },
    catch: (error) =>
      new Refused({
        next: { kind: "again" },
        message: String(error),
        status: 502,
        problem: "native.asset",
      }),
  });

export const nativeOutputLayer = (pictures: EvidenceStoreValue) =>
  Layer.effect(
    RevitRead,
    Effect.gen(function* () {
      const raw = yield* RevitRead;
      return RevitRead.of({
        documents: raw.documents,
        native: (key, args) =>
          Effect.gen(function* () {
            const answer = yield* raw.native(key, args);
            if (callPolicies[key]?.capture !== true) return answer;
            const value = yield* projectNativeOutput(
              pictures,
              key,
              answer.body,
              args.request,
              args.target.kind === "document" ? { documentKey: args.target.key } : {},
              (yield* RequestIdentity).caller,
            );
            return nativeReadValue(key).parse({ ...answer, body: value });
          }),
      });
    }),
  );
