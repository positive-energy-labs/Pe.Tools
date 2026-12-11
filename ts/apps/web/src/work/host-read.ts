import { useMemo } from "react";
import { z } from "zod";
import {
  canonicalRouteInput,
  documentReadingKey,
  workKey,
  type DocumentKey,
  type ExecutionTarget,
  type FeedEvent,
  type Immutable,
  type ReadingState,
  type WorkKey,
} from "@pe/host-contracts/agent";
import type { HostRead } from "@pe/host-contracts/agent/route";
import { peClient } from "#/host/pe-client";
import { readableRefusal } from "#/route/readable-refusal";
import { useReading } from "./use-reading";
import { feed, type FeedClient } from "./feed-client";

const publicationEnvelope = z.looseObject({
  state: z.string(),
  reason: z.string().optional(),
  value: z
    .looseObject({
      evaluation: z.string(),
      data: z.unknown(),
      coverage: z.looseObject({
        refused: z.array(z.object({ keys: z.array(z.string()), reason: z.string() })),
        unknown: z.array(z.string()),
      }),
    })
    .nullable(),
});

export interface HostReadResult<T> {
  readonly reading: ReadingState<T> & {
    readonly publication: {
      readonly evaluation: string;
      readonly works?: readonly WorkKey[];
    } | null;
  };
  readonly value: T | undefined;
  readonly error: string | null;
  readonly loading: boolean;
  readonly refresh: () => void;
}

/**
 * Fetch one host reading via `reads.value` (and release its one-shot subscription) or its fixture,
 * held current by `/feed` invalidations through `useReading()`.
 */
export function useHostRead<T>(
  read: HostRead,
  args: Record<string, unknown> | null,
  options: {
    readonly target?: ExecutionTarget | null;
    readonly fixture?: string | null;
    readonly watchWorks?: readonly WorkKey[];
    readonly watchCommands?: boolean;
    readonly feed?: FeedClient;
    readonly client?: Pick<typeof peClient, "response">;
  } = {},
): HostReadResult<T> {
  const client = options.client ?? peClient;
  const target = options.target ?? null;
  const fixture = options.fixture ?? null;
  const documentKey: DocumentKey | null =
    target?.kind === "document" && target.key ? target.key : null;
  const docReadKey = documentKey ? documentReadingKey(documentKey) : null;
  const workAddresses = useMemo(
    () => new Set((options.watchWorks ?? []).map((key) => workKey(key))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [canonicalRouteInput(options.watchWorks ?? [])],
  );
  const signature = useMemo(
    () =>
      args === null
        ? null
        : canonicalRouteInput({
            read: read.key,
            args,
            target: target?.kind === "document" ? { kind: "document", key: target.key } : target,
            fixture,
          }),
    [read.key, args, target, fixture],
  );
  const { value, error, loading, refresh } = useReading<{
    readonly data: T;
    readonly evaluation: string;
    readonly works?: readonly WorkKey[];
    readonly reason?: string;
    readonly current: boolean;
  }>(
    signature,
    async (signal) => {
      if (fixture !== null && read.source.provide) {
        const packet = await read.source.provide(fixture, read.input.parse(args ?? {}));
        if (!packet?.value) throw Error(`Missing fixture ${fixture} for ${read.key}`);
        const parsed = read.output.parse(packet);
        if (!parsed.value) throw Error(parsed.reason ?? `Fixture ${fixture} returned no value`);
        return {
          data: parsed.value.data as T,
          evaluation: parsed.value.evaluation,
          works: parsed.value.works,
          current: parsed.state === "current",
          reason: parsed.reason,
        };
      }
      const parsedArgs = z.record(z.string(), z.unknown()).parse(read.input.parse(args ?? {}));
      const picked = target ?? { kind: "host" as const };
      const built = (read.request ?? (() => ({ read: read.key })))(parsedArgs, picked) as {
        readonly read?: string;
        readonly args?: Record<string, unknown>;
      };
      const bodyArgs = {
        ...parsedArgs,
        target: picked.kind === "document" ? { kind: "document", key: picked.key } : picked,
      };
      const subscription = crypto.randomUUID();
      const body = {
        subscription,
        generation: 0,
        read: built.read ?? read.key,
        args: { ...bodyArgs, ...(built.args ?? {}) },
      };
      const response = await client.response("reads.value", { body }, { signal });
      void client.response("reads.value", { body: { ...body, release: true } }).catch(() => {});
      if (!response.ok) {
        const raw = await response.json().catch(() => null);
        throw Error(
          readableRefusal(raw?.error ?? raw, `Reading ${read.key} refused (${response.status})`),
        );
      }
      const frame = publicationEnvelope.parse(await response.json());
      const packet = read.output.parse(frame);
      if (!packet.value)
        throw Error(readableRefusal(packet.reason, `Value unavailable (${read.key})`));
      const coverage = packet.value.coverage;
      const coverageReason =
        coverage.unknown.length || coverage.refused.length
          ? coverage.refused.map((entry) => entry.reason).join("; ") ||
            packet.reason ||
            `Coverage unknown for ${coverage.unknown.join(", ")}`
          : undefined;
      return {
        data: packet.value.data as T,
        evaluation: packet.value.evaluation,
        works: packet.value.works,
        current: packet.state === "current" && !coverageReason,
        reason: coverageReason ?? packet.reason,
      };
    },
    {
      feed: options.feed ?? feed,
      matches: (event: FeedEvent) => {
        if (event.kind === "reading")
          return (
            event.key === read.key ||
            (docReadKey !== null && event.key === docReadKey) ||
            event.key.startsWith(`${read.key}:`)
          );
        if (event.kind === "work") return workAddresses.has(event.key);
        if (event.kind === "command" && options.watchCommands !== false)
          return event.state !== "running";
        if (event.kind === "document" && documentKey !== null)
          return event.document === documentKey || event.next === documentKey;
        return false;
      },
    },
  );
  const reading = useMemo<HostReadResult<T>["reading"]>(() => {
    const publication = value
      ? { evaluation: value.evaluation, ...(value.works ? { works: value.works } : {}) }
      : null;
    const data = value?.data as Immutable<T> | undefined;
    if (error) {
      return data !== undefined
        ? { state: "stale", value: data, reason: error, publication }
        : { state: "refused", reason: error, publication };
    }
    if (loading) {
      return data !== undefined
        ? { state: "refreshing", value: data, publication }
        : { state: "reading", publication };
    }
    if (!value || data === undefined) {
      return { state: signature === null ? "not-yet-run" : "reading", publication: null };
    }
    if (!value.current) {
      return {
        state: "stale",
        value: data,
        reason: value.reason ?? "Incomplete Value",
        publication,
      };
    }
    return { state: "ready", value: data, publication };
  }, [value, error, loading, signature]);
  return { reading, value: value?.data, error, loading, refresh };
}
