import {
  actionStatusSchema,
  receiptsForWork,
  type ActionReceipt,
  type ActionStatus,
} from "@pe/host-contracts/agent";
import type {
  ReceiptCursor,
  ReceiptFeedState,
  WorkJournalScope,
} from "../../../packages/host-contracts/src/agent/work-journal-door.ts";
import { ActionJournal } from "@pe/host-core";
import { DEFAULT_WORK_HISTORY_LIMITS } from "@pe/runtime";
import { Cause, Effect, Option, Schedule, Stream } from "effect";

type Entry = {
  readonly cursor: number;
  readonly receipt: ActionStatus;
  readonly json: string;
  readonly bytes: number;
};
const pending: ReceiptFeedState = { kind: "pending" };

/** Reads under the subscriber's own RequestIdentity; ending the stream doesn't stop Work. */
export function observeWorkReceipts(
  { key }: Pick<WorkJournalScope, "key">,
  limits: { maxCount: number; maxBytes: number } = DEFAULT_WORK_HISTORY_LIMITS,
) {
  const updates = Stream.unwrap(
    Effect.gen(function* () {
      const journal = yield* ActionJournal;
      const document = key.binding === "document" ? key.target : null;
      const matches = (row: ActionReceipt) =>
        (document !== null && row.target.kind === "document" && row.target.key === document) ||
        receiptsForWork([row], key).length > 0;
      const entries = new Map<string, Entry>();
      // Remember the previous snapshot, including trimmed rows, so a rescan can't republish them.
      let previous = new Map<string, string>();
      let through = 0;
      let from = 0;
      let published = false;
      const encoder = new TextEncoder();
      const open = (row: ActionStatus) => row.state === "running" || row.state === "unknown";

      const snapshot = Effect.fn("WorkReceiptFeed.snapshot")(function* () {
        const latest = yield* journal.read({});
        const present = new Set(latest.map((row) => row.id));
        // A running receipt can fall behind the journal's read window while unrelated work arrives.
        const aged = yield* Effect.forEach(
          [...entries.values()].filter(({ receipt }) => open(receipt) && !present.has(receipt.id)),
          ({ receipt }) => journal.read({ id: receipt.id }),
        );
        const next = new Map<string, string>();
        let changed = !published;
        for (const row of [...aged.flat(), ...[...latest].reverse()]) {
          if (!matches(row)) continue;
          const receipt = actionStatusSchema.parse(row);
          const json = JSON.stringify(receipt);
          next.set(receipt.id, json);
          if ((previous.get(receipt.id) ?? entries.get(receipt.id)?.json) === json) continue;
          changed = true;
          entries.delete(receipt.id);
          entries.set(receipt.id, {
            cursor: ++through,
            receipt,
            json,
            bytes: encoder.encode(json).byteLength,
          });
        }
        previous = next;
        if (!changed) return Option.none<ReceiptFeedState>();

        let bytes = 2 + Math.max(0, entries.size - 1);
        for (const entry of entries.values()) bytes += entry.bytes;
        for (const [id, entry] of entries) {
          if (entries.size <= limits.maxCount && bytes <= limits.maxBytes) break;
          if (open(entry.receipt)) continue;
          bytes -= entry.bytes + (entries.size > 1 ? 1 : 0);
          entries.delete(id);
          from = Math.max(from, entry.cursor + 1);
        }
        published = true;
        return Option.some<ReceiptFeedState>({
          kind: "ready",
          receipts: {
            rows: [...entries.values()].map(({ receipt }) => receipt),
            from: from as ReceiptCursor,
            through: through as ReceiptCursor,
          },
        });
      });

      // The core journal exposes snapshots. Poll under the reader's scope so there is no shared
      // mutable subscription registry and there can only be one query in flight per observation.
      return Stream.fromEffect(snapshot()).pipe(
        Stream.repeat(Schedule.spaced("250 millis")),
        Stream.filter(Option.isSome),
        Stream.map((value) => value.value),
      );
    }),
  ).pipe(
    Stream.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Stream.failCause(cause)
        : Stream.make({
            kind: "failed",
            failure: {
              kind: "failed",
              code: "ReceiptFeedFailed",
              message: "The host could not read this Work's receipts.",
            },
          } satisfies ReceiptFeedState),
    ),
  );
  return Stream.concat(Stream.make(pending), updates);
}
