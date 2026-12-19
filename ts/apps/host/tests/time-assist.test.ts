import type { TimeContextItem, TimeDraft } from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { assistInput, checkAssistAnswer, type AssistInput } from "../src/time/assist.ts";
import {
  compactActivity,
  evidenceOf,
  localDraftEntries,
  observedOf,
  type ActivityAnswer,
} from "../src/time/compact.ts";

// Pure: the prompt a provider-assisted draft sends and the rules its answer must meet. The draft is
// the Host's own, built by the same allocator as the local draft.
const minute = 60_000;
const coverage = {
  trayCutoffMs: 86_400_000,
  totalRows: 0,
  truncated: false,
  activity: "retained-only",
  hostFacts: "retained-only",
  sync: "imported-only",
  skippedSyncs: 0,
  peaRuns: "unavailable",
  foregroundMs: 57 * minute,
  excludedMs: 0,
  unknownMs: 0,
  conflictMs: 0,
} as const;
const fg = (app: string) =>
  ({ kind: "foreground", app, pid: 1, processStartMs: 1, title: "private title" }) as const;
const day = "2027-03-15";
const answer: ActivityAnswer = {
  fromMs: 0,
  toMs: 86_400_000,
  asOfMs: 86_400_000,
  version: "a".repeat(64),
  coverage,
  rows: [
    { source: "attention", at: 0, through: 30 * minute, event: fg("Revit") },
    { source: "attention", at: 40 * minute, through: 52 * minute, event: fg("Mail") },
    { source: "attention", at: 60 * minute, through: 75 * minute, event: fg("Revit") },
  ] as ActivityAnswer["rows"],
};
const compact = compactActivity(answer);
const allocation = localDraftEntries(compact, observedOf(answer));
const draft: TimeDraft = {
  day,
  zone: "UTC",
  revision: 1,
  digest: "b".repeat(64),
  createdAt: 1,
  updatedAt: 1,
  evidence: evidenceOf(answer, compact, allocation),
  entries: allocation.entries,
  contextIds: [],
  initial: allocation.entries,
  assist: null,
};
const [revit, mail] = draft.entries;
const note = (excerpt: string): TimeContextItem => ({
  id: randomUUID(),
  day,
  source: "calendar",
  label: "Coordination call",
  excerpt,
  stagedAt: 1,
  ref: "https://mail.example/" + randomUUID(),
  from: { thread: "thread-" + randomUUID(), turn: "turn-1" },
});
const included = note("Project 4410 coordination");
const built = (...args: [TimeDraft?, ReadonlySet<string>?, TimeContextItem[]?]): AssistInput => {
  const [base = draft, held = new Set<string>(), notes = [included]] = args;
  const input = assistInput(base, held, notes);
  if (typeof input === "string") throw Error(input);
  return input;
};
const inputJson = (input: AssistInput) =>
  JSON.parse(input.prompt.slice(input.prompt.indexOf("INPUT:\n") + 7));

test("the prompt carries the Host's measured entries, totals and only the included notes' text", () => {
  expect(revit?.measured?.app).toBe("Revit");
  const input = built();
  const json = inputJson(input);
  expect(json.entries).toEqual([
    { entry: "entry-1", app: "Revit", measuredMs: 45 * minute },
    { entry: "entry-2", app: "Mail", measuredMs: 12 * minute },
  ]);
  expect(json.applications).toEqual([
    { app: "Revit", measuredMs: 45 * minute, alreadySentMs: 0, leftForPersonToReview: false },
    { app: "Mail", measuredMs: 12 * minute, alreadySentMs: 0, leftForPersonToReview: false },
  ]);
  expect(json.notes).toEqual([
    {
      id: included.id,
      source: "calendar",
      label: "Coordination call",
      excerpt: "Project 4410 coordination",
    },
  ]);
  // No key, span, mark, title, source thread or note reference leaves the Host.
  for (const text of [
    revit!.key,
    mail!.key,
    "attention:",
    "spans",
    "private title",
    included.from.thread,
    included.ref!,
  ])
    expect(input.prompt).not.toContain(text);
  expect([...input.refs]).toEqual([
    ["entry-1", revit!.key],
    ["entry-2", mail!.key],
  ]);
});

test("entries already sent and entries the person added are not offered", () => {
  const added = { ...mail!, key: "e" + "1".repeat(16), measured: null };
  const input = built({ ...draft, entries: [revit!, mail!, added] }, new Set([revit!.key]));
  expect(inputJson(input).entries).toEqual([
    { entry: "entry-1", app: "Mail", measuredMs: 12 * minute },
  ]);
  expect(assistInput(draft, new Set([revit!.key, mail!.key]), [])).toBe("nothing");
});

test("included notes past the prompt limit refuse instead of trimming", () => {
  const notes = Array.from({ length: 40 }, () => ({
    ...note("x".repeat(1000)),
    label: "y".repeat(800),
  }));
  expect(assistInput(draft, new Set(), notes)).toBe("too-large");
});

const fill = (change: Record<string, unknown> = {}) => ({
  entry: "entry-1",
  activity: "m-design",
  line: null,
  category: null,
  detail: "Ductwork layout",
  unbilledReason: null,
  notes: [],
  ...change,
});

test("a valid answer fills fields by entry key and never names time", () => {
  const input = built();
  expect(
    checkAssistAnswer(
      {
        entries: [
          fill({ line: "4410", notes: [included.id, included.id] }),
          fill({
            entry: "entry-2",
            activity: "coordination",
            category: "internal-meetings",
            detail: "",
          }),
        ],
      },
      input,
    ),
  ).toEqual(
    new Map([
      [
        revit!.key,
        {
          activity: "m-design",
          line: "4410",
          category: null,
          detail: "Ductwork layout",
          unbilledReason: null,
          notes: [included.id],
        },
      ],
      [
        mail!.key,
        {
          activity: "coordination",
          line: null,
          category: "internal-meetings",
          detail: "",
          unbilledReason: null,
          notes: [],
        },
      ],
    ]),
  );
  // Leaving an entry out is allowed: it keeps its fields.
  expect(checkAssistAnswer({ entries: [] }, input)?.size).toBe(0);
});

test("an answer that breaks any rule is refused whole", () => {
  const input = built();
  const refuse = (...entries: unknown[]) =>
    expect(checkAssistAnswer({ entries }, input)).toBeNull();
  expect(checkAssistAnswer("not an object", input)).toBeNull();
  expect(checkAssistAnswer({ entries: [fill()], extra: true }, input)).toBeNull();
  refuse(fill({ hours: 0.5 })); // time is never the processor's
  refuse(fill({ entry: "entry-3" })); // never offered
  refuse(fill({ entry: revit!.key })); // keys never cross
  refuse(fill(), fill()); // one entry twice
  refuse(fill({ notes: [randomUUID()] })); // a note that was not sent
  refuse(fill({ notes: ["attention:0"] })); // marks are never citations
  refuse(fill({ line: "4410", category: "admin" }));
  refuse(fill({ line: "two words" }));
  refuse(fill({ activity: "invented" }));
  refuse(fill({ category: "training", unbilledReason: "contract" })); // a category is never billed
  refuse(fill({ line: "4410", unbilledReason: "other", detail: " " })); // Other needs a detail
});
