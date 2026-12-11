import type { z } from "zod";
import {
  documentReadingKey,
  statelessReadResponse,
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
 * One registered host Value, read once (the stateless `reads.value`): the host keeps nothing for the
 * reader, and staying current is the feed's job (`useHostValue`), never a second stream per read.
 */
async function readHostValue<D>(
  read: HostValueRead<D>,
  args: Readonly<Record<string, unknown>>,
  target: ExecutionTarget,
  signal: AbortSignal,
): Promise<D> {
  const body = { read: read.key, args: { ...args, target } };
  const answer = statelessReadResponse(read.data).parse(
    await peClient.call("reads.value", { body }, { signal }),
  );
  return answer.value;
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
