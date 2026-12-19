import {
  newTimeEntryKey,
  type TimeContextItem,
  type TimeDraftEntry,
} from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { assistInput, checkAssistAnswer, type AssistInput } from "../src/time/assist.ts";
import { compactActivity, type ActivityAnswer } from "../src/time/compact.ts";

// Pure: the prompt a provider-assisted draft sends and the rules its answer must meet.
const coverage = {
  trayCutoffMs: 1_000_000_000,
  totalRows: 0,
  truncated: false,
  activity: "retained-only",
  hostFacts: "retained-only",
  sync: "imported-only",
  skippedSyncs: 0,
  peaRuns: "unavailable",
  foregroundMs: 0,
  excludedMs: 0,
  unknownMs: 0,
  conflictMs: 0,
} as const;
const fg = (app: string) => ({ kind: "foreground", app, pid: 1, processStartMs: 1 }) as const;
const minute = 60_000;
const answerOf = (rows: ActivityAnswer["rows"]): ActivityAnswer => ({
  fromMs: 0,
  toMs: 86_400_000,
  asOfMs: 86_400_000,
  version: "a".repeat(64),
  coverage,
  rows,
});
const day = "2027-03-15";
const item = (excerpt: string, extra: Partial<TimeContextItem> = {}): TimeContextItem => ({
  id: randomUUID(),
  day,
  source: "calendar",
  label: "Coordination call",
  excerpt,
  stagedAt: 1,
  from: { thread: "thread-" + randomUUID(), turn: "turn-1" },
  ...extra,
});
const inputOf = (
  rows: ActivityAnswer["rows"],
  context: TimeContextItem[] = [],
  carried: TimeDraftEntry[] = [],
) => {
  const answer = answerOf(rows);
  return assistInput(answer, compactActivity(answer), { day, zone: "UTC", carried, context });
};
const built = (...args: Parameters<typeof inputOf>) => {
  const input = inputOf(...args);
  if (input === "too-large") throw Error("too large");
  return input;
};
const inputJson = (input: AssistInput) =>
  JSON.parse(input.prompt.slice(input.prompt.indexOf("INPUT:\n") + 7));

test("the prompt carries full totals, merged citable intervals and only the given context fields", () => {
  const ref = "https://mail.example/" + randomUUID();
  const thread = item("Weekly coordination", { ref });
  const input = built(
    [
      { source: "attention", at: 0, through: 10 * minute, event: fg("Revit") },
      { source: "attention", at: 10 * minute, through: 30 * minute, event: fg("Revit") },
      { source: "attention", at: 30 * minute, through: 40 * minute, event: { kind: "idle" } },
      { source: "attention", at: 40 * minute, through: 52 * minute, event: fg("Mail") },
    ],
    [thread],
  );
  const json = inputJson(input);
  expect(json.intervals).toEqual([
    { id: "attention:0", app: "Revit", fromMs: 0, throughMs: 30 * minute },
    { id: "attention:2400000", app: "Mail", fromMs: 40 * minute, throughMs: 52 * minute },
  ]);
  expect(json.totals.byApplication).toEqual([
    { app: "Revit", ms: 30 * minute },
    { app: "Mail", ms: 12 * minute },
  ]);
  expect(json.context).toEqual([
    {
      id: thread.id,
      source: "calendar",
      label: "Coordination call",
      excerpt: "Weekly coordination",
    },
  ]);
  // The source thread and the reference never leave the Host.
  expect(input.prompt).not.toContain(thread.from.thread);
  expect(input.prompt).not.toContain(ref);
  expect(input.intervalsOmitted).toBe(0);
});

test("a dense day bounds the citable list but not the totals", () => {
  const rows: ActivityAnswer["rows"] = Array.from({ length: 2000 }, (_, i) => ({
    source: "attention",
    at: i * 10_000,
    through: (i + 1) * 10_000,
    event: fg(i % 2 ? "Mail" : "Revit"),
  }));
  const input = built(rows);
  const json = inputJson(input);
  expect(input.intervalsOmitted).toBeGreaterThan(0);
  expect(json.intervals.length + input.intervalsOmitted).toBe(2000);
  expect(json.totals.byApplication).toEqual([
    { app: "Revit", ms: 1000 * 10_000 },
    { app: "Mail", ms: 1000 * 10_000 },
  ]);
  expect(Buffer.byteLength(JSON.stringify(json.intervals))).toBeLessThanOrEqual(24 * 1024);
});

test("selected context past the prompt limit refuses instead of trimming", () => {
  const context = Array.from({ length: 40 }, () =>
    item("x".repeat(1000), { label: "y".repeat(120) }),
  );
  const rows: ActivityAnswer["rows"] = Array.from({ length: 600 }, (_, i) => ({
    source: "attention",
    at: i * 10_000,
    through: (i + 1) * 10_000,
    event: fg(i % 2 ? "Mail" : "Revit"),
  }));
  expect(inputOf(rows, context)).toBe("too-large");
});

const note = item("Project 4410 coordination");
const input = built(
  [
    { source: "attention", at: 0, through: 30 * minute, event: fg("Revit") },
    { source: "attention", at: 40 * minute, through: 52 * minute, event: fg("Mail") },
  ],
  [note],
);
const entry = (change: Record<string, unknown> = {}) => ({
  hours: 0.5,
  activity: "m-design",
  line: null,
  category: null,
  detail: "Ductwork layout",
  unbilledReason: null,
  basis: ["attention:0"],
  ...change,
});

test("a valid answer becomes draft entries measured from the intervals they cite", () => {
  expect(
    checkAssistAnswer(
      {
        entries: [
          entry({ basis: ["attention:0", note.id], line: "4410" }),
          entry({ hours: 0.2, activity: "coordination", basis: ["attention:2400000"] }),
        ],
      },
      input,
      [],
    ),
  ).toEqual([
    {
      key: expect.stringMatching(/^e[0-9a-z]{16}$/),
      hours: 0.5,
      activity: "m-design",
      line: "4410",
      category: null,
      detail: "Ductwork layout",
      unbilledReason: null,
      basis: ["attention:0", note.id],
      measured: { ms: 30 * minute, app: "Revit" },
    },
    {
      key: expect.stringMatching(/^e[0-9a-z]{16}$/),
      hours: 0.2,
      activity: "coordination",
      line: null,
      category: null,
      detail: "Ductwork layout",
      unbilledReason: null,
      basis: ["attention:2400000"],
      measured: { ms: 12 * minute, app: "Mail" },
    },
  ]);
});

test("an answer that breaks any draft rule is refused whole", () => {
  const refuse = (value: unknown) => expect(checkAssistAnswer(value, input, [])).toBeNull();
  refuse("not an object");
  refuse({ entries: [entry()], extra: true });
  refuse({ entries: [entry({ basis: ["attention:999"] })] }); // never sent
  refuse({ entries: [entry({ basis: [randomUUID()] })] }); // unselected context
  refuse({ entries: [entry({ basis: [note.id] })] }); // context alone measures nothing
  refuse({ entries: [entry({ hours: 0.51 })] }); // 30 min is 0.50 h
  refuse({ entries: [entry({ hours: 1e-9 })] }); // not a hundredth
  refuse({ entries: [entry({ hours: 0.123 })] });
  refuse({ entries: [entry({ line: "4410", category: "admin" })] });
  refuse({ entries: [entry({ line: "two words" })] });
  refuse({ entries: [entry({ activity: "invented" })] });
  // Each fits its own citation, but one interval is cited twice.
  refuse({ entries: [entry({ hours: 0.1 }), entry({ hours: 0.1 })] });
  // One entry measured across two applications.
  refuse({ entries: [entry({ hours: 0.1, basis: ["attention:0", "attention:2400000"] })] });
  refuse({ entries: Array.from({ length: 65 }, () => entry({ hours: 0.01 })) });
});

test("entries already sent stay outside the answer and their time is not claimed again", () => {
  const sent = (hours: number, app: string | null): TimeDraftEntry => ({
    key: newTimeEntryKey(),
    hours,
    activity: "m-design",
    line: "4410",
    category: null,
    detail: "Sent detail " + randomUUID(),
    unbilledReason: null,
    basis: [],
    measured: app ? { ms: hours * 3_600_000, app } : null,
  });
  const revitSent = sent(0.25, "Revit");
  const withSent = built(
    [
      { source: "attention", at: 0, through: 30 * minute, event: fg("Revit") },
      { source: "attention", at: 40 * minute, through: 52 * minute, event: fg("Mail") },
    ],
    [],
    [revitSent],
  );
  // Only the sent entry's application and hours cross, never its text or key.
  expect(inputJson(withSent).alreadySent).toEqual([{ app: "Revit", hours: 0.25 }]);
  expect(withSent.prompt).not.toContain(revitSent.detail);
  expect(withSent.prompt).not.toContain(revitSent.key);
  // 0.50 h of Revit less 0.25 h sent leaves 0.25 h.
  expect(
    checkAssistAnswer({ entries: [entry({ hours: 0.25 })] }, withSent, [revitSent]),
  ).toHaveLength(1);
  expect(
    checkAssistAnswer({ entries: [entry({ hours: 0.26 })] }, withSent, [revitSent]),
  ).toBeNull();
  // A sent entry with no measured application still counts against the day: 0.70 h measured.
  const unmeasured = sent(0.5, null);
  const mail = entry({ activity: "coordination", basis: ["attention:2400000"] });
  expect(
    checkAssistAnswer({ entries: [{ ...mail, hours: 0.2 }] }, withSent, [unmeasured]),
  ).toHaveLength(1);
  expect(
    checkAssistAnswer({ entries: [entry({ hours: 0.1 }), { ...mail, hours: 0.2 }] }, withSent, [
      unmeasured,
    ]),
  ).toBeNull();
  // Sent entries count toward the 64-entry draft.
  const many = Array.from({ length: 63 }, () => sent(0.01, null));
  expect(checkAssistAnswer({ entries: [entry({ hours: 0.01 })] }, withSent, many)).toHaveLength(1);
  expect(
    checkAssistAnswer(
      { entries: [entry({ hours: 0.01 }), { ...mail, hours: 0.01 }] },
      withSent,
      many,
    ),
  ).toBeNull();
});
