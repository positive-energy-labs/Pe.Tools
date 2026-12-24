import { emails, gatewayTool, observe, type Row } from "./host.ts";

const now = Date.now();
const fromMs = now - 14 * 86_400_000;
const local = (ms: number) => {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const answer = await gatewayTool("GoogleCalendar_list_events", {
  startTime: local(fromMs),
  endTime: local(now + 86_400_000),
});
const rows: Row[] = (Array.isArray(answer?.events) ? answer.events : []).flatMap((event: any) => {
  const at = Date.parse(event?.start?.dateTime);
  const through = Date.parse(event?.end?.dateTime);
  if (!(at > 0) || !(through >= at) || typeof event.id !== "string") return [];
  const mine = (event.attendees ?? []).find((each: any) => each?.self)?.responseStatus ?? null;
  return [
    {
      id: event.id.slice(0, 256),
      at,
      through,
      kind: "event",
      title: String(event.summary ?? "").slice(0, 256),
      data: { people: emails(event.attendees), response: mine },
    },
  ];
});
await observe("google-calendar", rows, fromMs);
