import { readFile } from "node:fs/promises";
import { Effect, Layer } from "effect";
import { Refused, RevitRead, RequestIdentity } from "@pe/host-core";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import {
  callPolicies,
  captureReceiptSchema,
  documentKeySchema,
  nativeOutputSchema,
  nativeReadValue,
  type Caller,
} from "@pe/host-contracts/agent";
import { type PictureCaptures, PictureStoreFull } from "./captures-route.ts";
import type { HostOperationKey, OpResponseOf } from "@pe/host-contracts/operation-types";

/** One operation-owned asset projection, before public response delivery. */
export const projectNativeOutput = (
  pictures: PictureCaptures,
  key: string,
  value: unknown,
  request: unknown,
  target: { documentKey?: string | null },
  caller: Caller,
  origin = "",
) =>
  Effect.tryPromise({
    try: async () => {
      if (callPolicies[key]?.capture !== true) return value;
      const captureKey = key as HostOperationKey;
      if (
        value &&
        typeof value === "object" &&
        "capture" in value &&
        captureReceiptSchema.safeParse(value.capture).success
      )
        return nativeOutputSchema(captureKey).parse(value);
      const raw = nativeResponseSchema(captureKey).parse(
        value,
      ) as OpResponseOf<"revit.context.view-image">;
      if (raw.refused) {
        const { filePath: _, ...body } = raw;
        return nativeOutputSchema(captureKey).parse({ ...body, capture: null, imageUrl: null });
      }
      if (!raw.filePath) throw Error("View image has no PNG path and no refusal reasons");
      const focus =
        (request as { focus?: import("@pe/host-contracts/agent").CaptureReceipt["focus"] } | null)
          ?.focus ?? null;
      const capture = await pictures.keep(await readFile(raw.filePath), {
        origin: /^(?:web|page):./.test(origin)
          ? origin
          : caller.kind === "human"
            ? "human"
            : "agent",
        document: documentKeySchema.safeParse(target.documentKey).success
          ? { key: documentKeySchema.parse(target.documentKey) }
          : {},
        view: {
          ...(raw.view.elementId != null ? { id: raw.view.elementId } : {}),
          ...(raw.view.label ? { name: raw.view.label } : {}),
        },
        focus,
        marks: raw.marks,
        registration: raw.registration ? { ...raw.registration } : null,
      });
      const { filePath: _, ...body } = raw;
      return nativeOutputSchema(captureKey).parse({
        ...body,
        capture,
        imageUrl: capture.url,
      });
    },
    catch: (error) =>
      new Refused({
        message: String(error),
        status: error instanceof PictureStoreFull ? 409 : 502,
        problem: "native.asset",
      }),
  });
export const nativeOutputLayer = (pictures: PictureCaptures) =>
  Layer.effect(
    RevitRead,
    Effect.gen(function* () {
      const raw = yield* RevitRead;
      return RevitRead.of({
        documents: raw.documents,
        // A host-owned native answers its owning op, which projects it; no picture rides it.
        owned: raw.owned,
        native: (key, args) =>
          Effect.gen(function* () {
            const answer = yield* raw.native(key, args);
            if (callPolicies[key]?.capture !== true) return answer;
            const identity = yield* RequestIdentity;
            const value = yield* projectNativeOutput(
              pictures,
              key,
              answer.body,
              args.request,
              args.target.kind === "document" ? { documentKey: args.target.key } : {},
              identity.caller,
            );
            return nativeReadValue(key).parse({ ...answer, body: value });
          }),
      });
    }),
  );
