import { DateTime, Schema } from "effect";
import { SessionRow, type SessionRef, type SessionView } from "@pe/agent-contracts/pea-session";
import { z } from "zod";
import { currentCaller } from "./control.ts";
import { activeSession } from "./session-metadata.ts";
import { sessionEvidence } from "./thread-export.ts";

const querySchema = z
  .strictObject({
    since: z.iso.datetime(),
    before: z.iso.datetime(),
    threadId: z.string().optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(100).default(50),
  })
  .refine((q) => Date.parse(q.since) <= Date.parse(q.before), "since must precede before");

const encodeRow = Schema.encodeSync(SessionRow);
export function threadHistory(options: {
  roster: () => readonly SessionRow[];
  readSession: (ref: SessionRef) => Promise<SessionView>;
  journal: Parameters<typeof sessionEvidence>[1];
}) {
  return async (request: Request): Promise<Response> => {
    const caller = currentCaller();
    if (caller.kind !== "human" && caller.kind !== "pea")
      return Response.json(
        { error: "Session history requires a human or Pea context" },
        { status: 403 },
      );
    let query: z.output<typeof querySchema>;
    try {
      query = querySchema.parse(JSON.parse(new URL(request.url).searchParams.get("query") ?? "{}"));
    } catch {
      return Response.json({ error: "Invalid session history query" }, { status: 400 });
    }
    const { since, before, threadId, offset, limit } = query;
    const rows = options
      .roster()
      .filter((row) => {
        const at = DateTime.toEpochMillis(row.updatedAt);
        return at > Date.parse(since) && at <= Date.parse(before) && !activeSession(row);
      })
      .sort((a, b) => a.ref.localeCompare(b.ref));
    const page = <T>(values: readonly T[]) => ({
      items: values.slice(offset, offset + limit),
      hasMore: values.length > offset + limit,
    });
    if (!threadId) return Response.json(page(rows.map((row) => encodeRow(row))));
    const row = rows.find(({ ref }) => ref === threadId);
    if (!row) return Response.json({ error: "No eligible settled session" }, { status: 404 });
    const evidence = await sessionEvidence(await options.readSession(row.ref), options.journal);
    const entries = [
      ...evidence.session.items.map((item) => ({ kind: "item", item })),
      ...evidence.runs
        .flatMap(({ receipts }) => receipts)
        .concat(evidence.unboundReceipts)
        .filter(({ at }) => Date.parse(at) <= Date.parse(before))
        .map((receipt) => ({ kind: "receipt", receipt })),
    ];
    return Response.json({ threadId: row.ref, ...page(entries) });
  };
}
