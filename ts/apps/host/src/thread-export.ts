import { maskSerializedSecrets } from "@pe/agent-contracts/diagnostic-redaction";
import { Schema } from "effect";
import { SessionView } from "@pe/agent-contracts/pea-session";
import { sha256Hex } from "@pe/host-contracts/kinds";
import type { ReceiptReader, ThreadExport } from "@pe/agent-contracts";

type ReceiptSource = ReceiptReader & {
  opaqueId(kind: "thread" | "turn", value: string): Promise<string>;
};

export async function sessionEvidence(view: SessionView, journal: ReceiptSource) {
  const threadId = await journal.opaqueId("thread", view.ref);
  const receipts = await journal.read({ threadId });
  const joins = await Promise.all(
    view.runs.map(async ({ ref }) => ({
      ref,
      turnId: await journal.opaqueId("turn", `${ref.thread}:${ref.turn}`),
    })),
  );
  const knownTurns = new Set(joins.map(({ turnId }) => turnId));
  const byTurn = Map.groupBy(receipts, ({ join }) => join.turnId);
  return {
    session: Schema.encodeSync(SessionView)(view),
    runs: joins.map(({ ref, turnId }) => ({ ref, receipts: byTurn.get(turnId) ?? [] })),
    unboundReceipts: receipts.filter(({ join }) => !join.turnId || !knownTurns.has(join.turnId)),
  };
}

export async function exportThread(view: SessionView, journal: ReceiptSource) {
  const archive: ThreadExport = {
    schemaVersion: 2,
    kind: "pea-thread",
    capturedAt: new Date().toISOString(),
    threadId: view.ref,
    ...(await sessionEvidence(view, journal)),
  };
  const content = maskSerializedSecrets(JSON.stringify(archive, null, 2)) + "\n";
  const sha256 = sha256Hex(content);
  return new Response(content, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="session-${sha256.slice(0, 12)}.json"`,
      "x-pe-export-sha256": sha256,
      "cache-control": "no-store",
    },
  });
}
