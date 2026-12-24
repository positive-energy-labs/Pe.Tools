import { asked, emails, gatewayTool, observe, type Row } from "./host.ts";

const { fromMs, toMs, given } = asked(2);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll("-", "/");
const rows: Row[] = [];
let pageToken: string | undefined;
for (let page = 0; page < 20; page++) {
  const answer = await gatewayTool("Gmail_search_threads", {
    query: `after:${day(fromMs - 86_400_000)} before:${day(toMs + 2 * 86_400_000)}`,
    pageSize: 50,
    view: "THREAD_VIEW_MINIMAL",
    ...(pageToken ? { pageToken } : {}),
  });
  for (const thread of Array.isArray(answer?.threads) ? answer.threads : [])
    for (const message of Array.isArray(thread?.messages) ? thread.messages : []) {
      const at = Number(message?.internalDate);
      if (!(at >= fromMs && at < toMs) || typeof message.id !== "string") continue;
      rows.push({
        id: message.id.slice(0, 256),
        at,
        through: at,
        kind: (message.labelIds ?? []).includes("SENT") ? "sent" : "received",
        title: String(message.subject ?? "").slice(0, 256),
        data: {
          thread: String(thread.id ?? "").slice(0, 256),
          messages: Number(thread.messageCount) || 1,
          from: String(message.sender ?? "").slice(0, 256),
          to: emails([...(message.toRecipients ?? []), ...(message.ccRecipients ?? [])]),
          link: String(message.viewUrl ?? "").slice(0, 512),
        },
      });
    }
  pageToken = answer?.nextPageToken;
  if (!pageToken) break;
}
await observe("gmail", rows, given ? undefined : fromMs);
console.log(JSON.stringify({ rows: rows.length, more: Boolean(pageToken) }));
