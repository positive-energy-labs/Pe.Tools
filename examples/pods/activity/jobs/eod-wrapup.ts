import { hostClient } from "@pe/mcps/host-client";
import { runPea } from "./host.ts";

const MIN_ACTIVE_MINUTES = 15;

type ActivityRow =
  | {
      source: "tray";
      at: number;
      through: number;
      event: { kind: "foreground"; app: string; title: string } | { kind: "idle" | "locked" };
    }
  | {
      source: "capture";
      at: number;
      through: number;
    }
  | {
      source: "observed";
      from: string;
      at: number;
      through: number;
    }
  | {
      source: string;
      at: number;
      through?: number;
    };

type ActivityPage = {
  rows: ActivityRow[];
  next: unknown | null;
  coverage: {
    foregroundMs: number;
    observed: { from: string; syncedMs: number; fromMs: number | null }[];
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
const [year, month, date] = (rawInput.dayKey ?? "").split("-").map(Number);
const day = year && month && date ? new Date(year, month - 1, date) : now;
const startOfDay = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
const fromMs = Number(rawInput.fromMs) > 0 ? Number(rawInput.fromMs) : startOfDay;
const toMs =
  Number(rawInput.toMs) > 0
    ? Number(rawInput.toMs)
    : Math.min(now.getTime(), startOfDay + 86_400_000);

const host = await hostClient();
const rows: ActivityRow[] = [];
let after: unknown | null = null;
let coverage: ActivityPage["coverage"] = { foregroundMs: 0, observed: [] };
for (let page = 0; page < 20; page++) {
  const answer = (await host.call("reads.value", {
    body: {
      read: "shell.activity",
      args: { fromMs, toMs, ...(after ? { after } : {}) },
    },
  })) as { value: ActivityPage };
  rows.push(...answer.value.rows);
  coverage = answer.value.coverage;
  after = answer.value.next;
  if (!after) break;
}

const byApp = new Map<string, number>();
let trayForegroundMs = 0;
let meetingCount = 0;
for (const row of rows) {
  if (row.source === "tray" && "event" in row && row.event.kind === "foreground") {
    const dur = Math.max(0, row.through - row.at);
    trayForegroundMs += dur;
    const label = row.event.app || "unknown";
    byApp.set(label, (byApp.get(label) ?? 0) + dur);
  }
  if (
    row.source === "capture" ||
    (row.source === "observed" &&
      "from" in row &&
      (row.from === "google-meet" || row.from === "fireflies"))
  ) {
    meetingCount += 1;
  }
}

const activeMs = coverage.foregroundMs > 0 ? coverage.foregroundMs : trayForegroundMs;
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
