import type { z } from "zod";
import {
  documentReadingKey,
  valueReadResponse,
  type ExecutionTarget,
  type FeedEvent,
} from "@pe/host-contracts/agent";
import { peClient } from "#/host/pe-client";
import { useReading } from "#/work/use-reading";

/** The part of a read contract a plain route needs: its registered name and its data decoder. */
interface HostValueRead<D> {
  readonly key: string;
  readonly data: z.ZodType<D>;
}

/**
 * One registered host Value, read once (`reads.value`). The host keeps a publication slot per
 * subscription, so each read takes a slot of its own and gives it back when it has answered;
 * staying current is the feed's job (`useHostValue`), never a second stream per read.
 */
async function readHostValue<D>(
  read: HostValueRead<D>,
  args: Readonly<Record<string, unknown>>,
  target: ExecutionTarget,
  signal: AbortSignal,
): Promise<D> {
  const body = {
    read: read.key,
    args: { ...args, target },
    subscription: crypto.randomUUID(),
    generation: 0,
  };
  try {
    const answer = valueReadResponse.parse(
      await peClient.call("reads.value", { body }, { signal }),
    );
    if (!answer.value) throw Error(answer.reason ?? `${read.key} has no value`);
    return read.data.parse(answer.value.data);
  } finally {
    void peClient.call("reads.value", { body: { ...body, release: true } }).catch(() => {});
  }
}

/**
 * A host Value kept current by the tab's feed (ADR 0067, Contract 3). It is read again when its
 * document changes, when `stale` says a feed event touches it, and after a feed gap. Null `args`
 * reads nothing.
 */
export function useHostValue<D>(
  read: HostValueRead<D>,
  args: Readonly<Record<string, unknown>> | null,
  target: ExecutionTarget = { kind: "host" },
  stale?: (event: FeedEvent) => boolean,
) {
  const document = target.kind === "document" ? documentReadingKey(target.key) : null;
  return useReading(
    args === null ? null : JSON.stringify([read.key, args, target]),
    (signal) => readHostValue(read, args ?? {}, target, signal),
    {
      matches: (event) =>
        (event.kind === "reading" && event.key === document) || (stale?.(event) ?? false),
    },
  );
}
