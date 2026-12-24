import { emails, gatewayTool, observe, type Row } from "./host.ts";

const fromMs = Date.now() - 14 * 86_400_000;
const answer = await gatewayTool("fireflies_fireflies_get_transcripts", {
  format: "json",
  fromDate: new Date(fromMs).toISOString().slice(0, 10),
  limit: 50,
});
const rows: Row[] = (Array.isArray(answer) ? answer : []).flatMap((meeting: any) => {
  const at = Date.parse(meeting?.dateString);
  const minutes = Number(meeting?.duration);
  if (!(at > 0) || typeof meeting.id !== "string") return [];
  return [
    {
      id: meeting.id.slice(0, 256),
      at,
      through: at + Math.round((minutes > 0 ? minutes : 0) * 60_000),
      kind: "recording",
      title: String(meeting.title ?? "").slice(0, 256),
      data: { people: emails(meeting.participants) },
    },
  ];
});
await observe("fireflies", rows, fromMs);
