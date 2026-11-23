import { z } from "zod";
import type { HostRead, ReadingContext, UseSource } from "@pe/agent-contracts/route";
// Transport inspects the frame only; the mount is the sole decoder of Value data.
const publicationFrame = z.looseObject({
  generation: z.number(),
  version: z.number(),
  state: z.string(),
  reason: z.string().optional(),
  refreshCause: z.literal("document-changed").optional(),
  value: z
    .looseObject({
      evaluation: z.string(),
      coverage: z.looseObject({
        refused: z.array(z.object({ keys: z.array(z.string()), reason: z.string() })),
        unknown: z.array(z.string()),
      }),
    })
    .nullable(),
});
/** Browser transport is installed by the shell; declarations carry only the contract and fixtures. */
export function hostReadSource(read: HostRead): UseSource {
  const contract = read,
    key = read.key;
  return {
    ...read.source,
    async open(ctx: ReadingContext, deliver: Parameters<UseSource["open"]>[1]) {
      const [{ callCompose }, { publicationSource }] = await Promise.all([
        import("../host/catalog-client.ts"),
        import("../host/publication-source.ts"),
      ]);
      if (ctx.signal.aborted) return;
      return publicationSource({
        async read(context, publication, release) {
          const args = z.record(z.string(), z.unknown()).parse(contract.input.parse(context.args));
          const picked = context.target;
          if (picked?.kind === "document" && !picked.key)
            throw Error("A native document read requires a document key");
          const body = {
            args: { ...args, target: picked ?? { kind: "host" } },
            ...(contract.request ?? (() => ({ read: key })))(args, picked ?? undefined),
          };
          const requestArgs = z.record(z.string(), z.unknown()).parse(body.args);
          return publicationFrame.parse(
            await callCompose(
              context,
              contract.endpoint ?? "reads.value",
              {
                body: {
                  ...body,
                  ...publication,
                  release,
                  args:
                    picked?.kind === "document" && Object.hasOwn(requestArgs, "target")
                      ? { ...requestArgs, target: { kind: "document", key: picked.key } }
                      : requestArgs,
                },
              } as never,
              {
                ...(context.historyPoint ? { "x-pe-history-point": context.historyPoint } : {}),
                ...(context.historyPose
                  ? { "x-pe-history-page": encodeURIComponent(JSON.stringify(context.historyPose)) }
                  : {}),
              },
            ),
          );
        },
      }).open(ctx, deliver);
    },
  };
}
