import { z } from "zod";
import { peClient } from "./pe-client";
import { publicationSource } from "./publication-source";

/** A host-scoped Value with the shared publication subscription and release lifecycle. */
export function openHostValue<T>(
  read: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  deliver: (value: T | null, reason: string | null) => void,
  client: Pick<typeof peClient, "response">,
  refreshing: string,
): () => void {
  const controller = new AbortController();
  let current: T | null = null;
  const source = publicationSource({
    async read(_ctx, publication, release) {
      const response = await client.response("reads.value", {
        body: { ...publication, read, args, release },
      });
      if (!response.ok) {
        const refusal = z
          .object({ message: z.string(), problem: z.string() })
          .safeParse(await response.json().catch(() => null));
        throw Error(
          refusal.success
            ? `${refusal.data.message} [${refusal.data.problem}]`
            : `Reading refused (${response.status})`,
        );
      }
      return await response.json();
    },
  });
  const stop = source.open(
    {
      target: { kind: "host" },
      workKey: null,
      workRevision: null,
      page: {},
      work: null,
      args,
      inputs: {},
      signal: controller.signal,
      attempt: { target: { kind: "host" }, workKey: null, generation: 0 },
      trigger: { kind: "demand" },
    },
    (frame) => {
      if (frame.kind === "complete") {
        const parsed = schema.safeParse(frame.value.value?.data);
        if (!parsed.success) return deliver(current, `${read} answer does not match its contract`);
        current = parsed.data;
        deliver(current, frame.fresh ? null : frame.reason || refreshing);
      } else if (frame.kind === "failure") deliver(current, String(frame.error));
      else if (frame.kind !== "log") deliver(current, refreshing);
    },
  );
  return () => {
    controller.abort();
    if (typeof stop === "function") stop();
  };
}
