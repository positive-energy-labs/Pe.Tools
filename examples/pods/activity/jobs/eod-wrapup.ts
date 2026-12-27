import { hostClient } from "@pe/mcps/host-client";
import { runPea } from "./host.ts";

const MIN_ACTIVE_MINUTES = 15;

type ActivityRow = {
  source: string;
  at: number;
  through?: number | null;
  kind?: string;
  app?: string;
  title?: string;
  from?: string;
};

type ActivityPage = {
  rows: ActivityRow[];
  nextCursor: string | null;
  coverage: {
    observed: { from: string; syncedMs: number }[];
  };
};

const rawInput = JSON.parse(process.argv[2] ?? "{}") as {
  fromMs?: number;
  toMs?: number;
  force?: boolean;
  trigger?: string;
  dayKey?: string;
};

const now = new Date();
const startOfToday = new Date(
  now.getFullYear(),
  now.getMonth(),
  now.getDate(),
  0,
  0,
  0,
  0,
).getTime();
const fromMs = Number(rawInput.fromMs) > 0 ? Number(rawInput.fromMs) : startOfToday;
const toMs = Number(rawInput.toMs) > 0 ? Number(rawInput.toMs) : now.getTime();

const host = await hostClient();
const rows: ActivityRow[] = [];
let cursor: string | null = null;
let coverage: ActivityPage["coverage"] = { observed: [] };
for (let page = 0; page < 20; page++) {
  const answer = (await host.call("reads.value", {
    body: {
      read: "shell.activity",
      args: { fromMs, toMs, ...(cursor ? { cursor } : {}) },
    },
  })) as { value: ActivityPage };
  rows.push(...answer.value.rows);
  coverage = answer.value.coverage;
  cursor = answer.value.nextCursor;
  if (!cursor) break;
}

const byApp = new Map<string, number>();
let activeMs = 0;
let meetingCount = 0;
for (const row of rows) {
  if (row.source === "tray" && row.kind === "foreground") {
    const dur = Math.max(0, (row.through ?? row.at) - row.at);
    activeMs += dur;
    const label = row.app || "unknown";
    byApp.set(label, (byApp.get(label) ?? 0) + dur);
  }
  if (
    row.source === "capture" ||
    (row.source === "observed" && (row.from === "google-meet" || row.from === "fireflies"))
  ) {
    meetingCount += 1;
  }
}

const activeMinutes = Math.round(activeMs / 60_000);
if (!rawInput.force && activeMinutes < MIN_ACTIVE_MINUTES) {
  console.log(
    JSON.stringify({
      skipped: true,
      reason: "quiet-day",
      activeMinutes,
      thresholdMinutes: MIN_ACTIVE_MINUTES,
    }),
  );
  process.exit(0);
}

const topApps = [...byApp.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 8)
  .map(([app, ms]) => `${app}: ${Math.round(ms / 60_000)}m`)
  .join(", ");

const staleSources = coverage.observed
  .filter((each) => toMs - each.syncedMs > 2 * 3_600_000)
  .map((each) => each.from);

const dayLabel = rawInput.dayKey ?? new Date(fromMs).toISOString().slice(0, 10);
const prompt = [
  `End-of-day activity wrap-up for ${dayLabel} (${activeMinutes} active minutes, ${meetingCount} meeting/capture spans).`,
  topApps ? `Top apps: ${topApps}.` : "",
  staleSources.length
    ? `Stale activity sources (>2h old): ${staleSources.join(", ")} — run their Activity Pod scripts first if needed.`
    : "",
  `Read shell.activity for ${new Date(fromMs).toISOString()} through ${new Date(toMs).toISOString()}, group the day into concise draft time entries by project/task, and flag any ambiguous spans that need my confirmation.`,
]
  .filter(Boolean)
  .join("\n");

const result = await runPea({
  threadKey: "pod:activity:eod-wrapup",
  threadMode: "fresh_session",
  title: "Daily Activity Wrap-Up",
  prompt,
});

console.log(
  JSON.stringify({
    skipped: false,
    activeMinutes,
    meetingCount,
    staleSources,
    ...result,
  }),
);
