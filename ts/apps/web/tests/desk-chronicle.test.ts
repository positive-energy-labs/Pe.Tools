import { expect, test } from "vite-plus/test";
import { fmtDuration, logX, projectActivityRow, timeFromLogX } from "../src/frame/desk/chronicle";

test("Desk holds a turn across refreshes and separates turns with similar IDs", () => {
  const turn = {
    source: "pea",
    run: { thread: "project:start", turn: "1" },
    at: 4_000,
    through: 9_000,
    end: "unknown",
    title: "Open model",
    model: "Pea",
    ordinal: 1,
    parent: null,
    status: "running",
  } as const;
  const before = projectActivityRow(turn);
  const completed = projectActivityRow({
    ...turn,
    through: 12_000,
    end: "ended",
    status: "completed",
  });
  const other = projectActivityRow({ ...turn, run: { thread: "project", turn: "start:1" } });
  expect(before?.unsettled).toBe(true);
  expect(completed?.unsettled).toBeUndefined();
  expect(completed?.id).toBe(before?.id);
  expect(other?.id).not.toBe(before?.id);
});

test("An unknown capture end cannot claim a call or a measured duration", () => {
  const event = projectActivityRow({
    source: "capture",
    id: "mic",
    at: 0,
    through: 300_000,
    end: "unknown",
    device: "microphone",
    app: "Dictation",
  });
  expect(event).toMatchObject({ title: "Dictation", subtitle: "End unknown", unsettled: true });
});

test("Desk names the command an action ran", () => {
  const action = {
    source: "action",
    seq: 7,
    id: "0f8fad5b-d9cb-469f-a165-70867728950e",
    revision: 2,
    at: 1,
    key: "scripting.execute",
    label: "renumber-sheets.cs",
    run: null,
    state: "succeeded",
    document: null,
    fence: null,
  } as const;
  expect(projectActivityRow(action)?.title).toBe("scripting.execute · renumber-sheets.cs");
  expect(projectActivityRow({ ...action, key: "instances.save", label: null })?.title).toBe(
    "instances.save",
  );
});

test("Desk time scale round trips recent and week-old events, durations carry rounded minutes", () => {
  const now = 1_800_000_000_000;
  for (const age of [0, 1, 1500, 60_000, 6 * 3_600_000, 7 * 86_400_000]) {
    expect(timeFromLogX(logX(now - age, now), now)).toBe(now - age);
  }
  expect(fmtDuration(7_199_000)).toBe("2h");
});
