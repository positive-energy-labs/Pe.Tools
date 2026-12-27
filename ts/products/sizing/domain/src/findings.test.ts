import { CHOICE_CELLS, type SizingUnit } from "@pe/sizing-contract/product";
import { describe, expect, it } from "vite-plus/test";
import { compareLine, sizingLoads, systemLoads } from "./compare.ts";
import {
  judgeSheet,
  judgeSystem,
  judgeUnit,
  refusalOf,
  statusOf,
  type Judged,
} from "./findings.ts";

const system = (over: Record<string, number | boolean> = {}) =>
  systemLoads(
    Object.fromEntries(
      Object.entries({
        CalculatedPeakMethodForSystem: false,
        CalculatedCoolingSensibleLoadAverage: 18_000,
        CalculatedCoolingLatentLoadAverage: 2_000,
        CalculatedHeatingLoad: 24_000,
        ...over,
      }).map(([field, value]) => [field, { value }]),
    ),
  );
const ONE = { id: "one", label: "1 AHU-1" };
const TWO = { id: "two", label: "2 AHU-2" };
const matched = (...systems: (typeof ONE)[]) => ({
  role: "indoor" as const,
  staged: false,
  systems: systems.map((each) => ({ ...each, now: each.label, hasIndoorUnit: true })),
});
type Values = SizingUnit["choice"]["values"];
const FULL: Values = {
  ...(Object.fromEntries(CHOICE_CELLS.map((cell) => [cell, null])) as Values),
  model: "MX-24",
  sensible: 19_000,
  latent: 2_100,
  heating: 26_000,
  sourcePath: "made-up-cut-sheet.txt",
  sourcePage: 3,
};
const UNCHANGED = { state: "unchanged" } as const;
const AGAINST = { sensible: 18_000, latent: 2_000, heating: 24_000, totalCooling: 20_000 };
const RECORDED = { check: UNCHANGED, systems: [ONE], against: AGAINST, basisLoads: AGAINST };
const STAGED = { model: "human" } as const;

type Over = Partial<Omit<Judged, "lines" | "choice">> & {
  readonly values?: Partial<Values>;
  readonly staged?: SizingUnit["choice"]["staged"];
  readonly set?: { readonly latent?: number };
};
const judge = ({ values = {}, staged = {}, set = {}, ...over }: Over = {}) => {
  const parts = over.parts ?? [system()];
  const loads = sizingLoads(parts, set);
  const choice = { values: { ...FULL, ...values }, sheet: null, staged };
  return judgeUnit({
    found: true,
    match: matched(ONE),
    sharedWith: [],
    settingsProblem: null,
    reportChosen: true,
    reportProblem: null,
    parts,
    lines: (["sensible", "latent", "heating", "totalCooling"] as const).map((line) =>
      compareLine(line, parts, loads, choice.values, { low: null, high: null }),
    ),
    reportConditions: {},
    choice,
    recorded: null,
    undecided: null,
    contested: false,
    overrides: (["latent"] as const)
      .filter((line) => line in set)
      .map((line) => ({ line, check: UNCHANGED, systems: [ONE] })),
    rooms: { count: 2, problem: null },
    ...over,
  });
};
const moved = (label: string, field: string, before: unknown, now: unknown) => ({
  state: "changed" as const,
  changes: [
    {
      label,
      field,
      recorded: { value: before as number },
      current: { value: now as number },
    },
  ],
});
const reportMoved = moved("1 AHU-1", "average sensible load", 18_000, 18_500);
const since = (what: string, detail: string) =>
  `${what} changed after this choice was recorded. The choice was not changed. ${detail}.`;
const CANT_CHECK = { state: "cant-check", reason: "it was recorded without its values" } as const;
const unreadable = {
  reportProblem: "The made-up reader is not installed",
  parts: [],
  recorded: { ...RECORDED, check: CANT_CHECK },
};
const renamed = {
  match: {
    ...matched(ONE),
    systems: [{ ...ONE, now: "1 AHU-9", hasIndoorUnit: true }],
  },
  parts: [],
};

describe("the status and refusal of a unit", () => {
  const NOT_FOUND =
    "Unit not found in this model. The choice is kept. Match the system to another unit, or withdraw it.";
  const REMATCH = "1 AHU-1 is now called 1 AHU-9 in the report. Match it again.";
  const ALREADY = "This choice is already recorded.";
  const settings = "Sizing settings can't be read: Unexpected end of file";
  const reader = "The load report can't be read: The made-up reader is not installed";
  const noCapacity =
    "Needs capacity. Enter this unit's capacity at design conditions from its cut sheet. Nominal tons are not enough. Missing: Latent capacity.";
  const noSource =
    "Needs a source. Attach the cut sheet page these capacities came from. Missing: Cut sheet page.";
  const stagedMatch = { match: { ...matched(ONE), staged: true } };

  it.each<[string, Over, string, string | null]>([
    ["the unit is gone", { found: false, recorded: RECORDED }, "Not in this model", NOT_FOUND],
    [
      "nothing is matched",
      { match: null, parts: [] },
      "No system matched",
      "Match this unit to a report system first.",
    ],
    [
      "settings are broken",
      { settingsProblem: "Unexpected end of file" },
      "Can't read settings",
      settings,
    ],
    [
      "no report is chosen",
      { reportChosen: false, reportProblem: "none is chosen", parts: [] },
      "No load report",
      "Choose a load report in Rooms first.",
    ],
    ["the report is unreadable", unreadable, "Can't read the report", reader],
    ["a system was renamed", renamed, "Match it again", REMATCH],
    [
      "a system left the report",
      {
        ...renamed,
        match: { ...matched(ONE), systems: [{ ...ONE, now: null, hasIndoorUnit: true }] },
      },
      "Match it again",
      "1 AHU-1 is not in this report. Match it again.",
    ],
    [
      "the report lacks a load",
      { parts: [systemLoads({})] },
      "Report is missing a load",
      "The report does not give every load for this system.",
    ],
    [
      "the report changed",
      { recorded: { ...RECORDED, check: reportMoved } },
      "Report changed",
      null,
    ],
    ["the match changed", { recorded: { ...RECORDED, systems: [TWO] } }, "Match changed", null],
    [
      "a load was set here",
      { recorded: RECORDED, set: { latent: 1_200 } },
      "Set load changed",
      null,
    ],
    [
      "a room left",
      { recorded: { ...RECORDED, check: moved("Hall", "covered", true, false) } },
      "Room list changed",
      null,
    ],
    ["two people answered", { recorded: RECORDED, contested: true }, "Two answers", null],
    ["a load is short", { values: { latent: 1_500 } }, "Latent short by 500", null],
    [
      "the match is staged",
      stagedMatch,
      "Match not recorded",
      "The match is staged. Record the match first.",
    ],
    ["a capacity is blank", { values: { latent: null } }, "Needs capacity", noCapacity],
    [
      "the model is blank",
      { values: { model: null } },
      "Needs a model",
      "Needs a model. Enter the model from its cut sheet.",
    ],
    ["the page is blank", { values: { sourcePage: null } }, "Needs a source", noSource],
    [
      "rooms are unreadable",
      { recorded: RECORDED, rooms: { count: 0, problem: "no" } },
      "Can't check",
      null,
    ],
    ["it was never recorded", {}, "Not recorded", null],
    ["an edit is staged", { recorded: RECORDED, staged: STAGED }, "Not recorded", null],
    ["it is recorded", { recorded: RECORDED }, "Recorded", ALREADY],

    [
      "OLD PAIR recorded + broken settings",
      { recorded: RECORDED, settingsProblem: "Unexpected end of file" },
      "Can't read settings",
      settings,
    ],
    [
      "OLD PAIR short + broken settings",
      { values: { latent: 1_500 }, settingsProblem: "Unexpected end of file" },
      "Can't read settings",
      settings,
    ],
    [
      "OLD PAIR gone + broken settings",
      { found: false, settingsProblem: "Unexpected end of file" },
      "Not in this model",
      NOT_FOUND,
    ],
    [
      "OLD PAIR report changed + renamed",
      { ...renamed, recorded: { ...RECORDED, check: reportMoved } },
      "Match it again",
      REMATCH,
    ],
    [
      "OLD PAIR report changed + staged match",
      { ...stagedMatch, recorded: { ...RECORDED, check: reportMoved } },
      "Report changed",
      "The match is staged. Record the match first.",
    ],
    [
      "OLD PAIR no capacity + staged match",
      { ...stagedMatch, values: { latent: null } },
      "Match not recorded",
      "The match is staged. Record the match first.",
    ],
    [
      "OLD PAIR no capacity + unreadable report",
      { ...unreadable, values: { latent: null } },
      "Can't read the report",
      reader,
    ],
    [
      "OLD PAIR no capacity + missing load",
      { parts: [systemLoads({})], values: { latent: null } },
      "Report is missing a load",
      "The report does not give every load for this system.",
    ],
    [
      "OLD PAIR recorded + two answers",
      { recorded: RECORDED, contested: true },
      "Two answers",
      null,
    ],
    [
      "OLD PAIR no model, nothing else blank",
      { values: { model: null }, recorded: RECORDED },
      "Needs a model",
      "Needs a model. Enter the model from its cut sheet.",
    ],
  ])("%s", (_, over, status, refusal) => {
    const findings = judge(over);
    expect({ status: statusOf(findings), refusal: refusalOf(findings) }).toEqual({
      status,
      refusal,
    });
  });
});

describe("what a unit's findings say", () => {
  const outdoor = (hasIndoorUnit: boolean) => {
    const both = matched(ONE, TWO);
    return {
      match: {
        ...both,
        role: "outdoor" as const,
        systems: [both.systems[0]!, { ...both.systems[1]!, hasIndoorUnit }],
      },
      parts: [system(), system()],
    };
  };
  const stale = {
    line: "latent" as const,
    check: reportMoved,
    systems: [TWO],
  };
  it.each<[string, Over, string[]]>([
    [
      "names the report value that moved",
      { recorded: { ...RECORDED, check: reportMoved } },
      [since("The load report", "1 AHU-1, average sensible load: 18,000 → 18,500")],
    ],
    [
      "names both matches",
      { recorded: { ...RECORDED, systems: [TWO] } },
      [since("The match", "2 AHU-2 → 1 AHU-1")],
    ],
    [
      "names the load set here, not the report",
      { recorded: RECORDED, set: { latent: 1_200 } },
      [since("A load set here", "latent load: 2,000 → 1,200")],
    ],
    [
      "names a load set here that was withdrawn",
      { recorded: { ...RECORDED, against: { ...AGAINST, latent: 1_200, totalCooling: 19_200 } } },
      [since("A load set here", "latent load: 1,200 → 2,000")],
    ],
    [
      "names the room",
      { recorded: { ...RECORDED, check: moved("Hall", "covered", false, true) } },
      [since("The room list", "Hall was added")],
    ],
    [
      "names two causes separately",
      { recorded: { ...RECORDED, check: reportMoved, systems: [TWO] } },
      [
        since("The load report", "1 AHU-1, average sensible load: 18,000 → 18,500"),
        since("The match", "2 AHU-2 → 1 AHU-1"),
      ],
    ],
    [
      "names what changed under a load set here",
      { overrides: [stale], set: { latent: 1_200 } },
      [
        "The load report changed after the latent load was set here. 1 AHU-1, average sensible load: 18,000 → 18,500.",
        "The match changed after the latent load was set here. 2 AHU-2 → 1 AHU-1.",
      ],
    ],
    [
      "spare latent",
      { values: { sensible: 17_000 } },
      [
        "Sensible is short by 1,000 Btu/h. Pe does not count spare latent capacity toward sensible.",
      ],
    ],
    [
      "an incomplete outdoor load",
      outdoor(false),
      [
        "Outdoor load is incomplete. 1 of 2 connected systems has no unit matched.",
        "Sum of 2 systems. They may not peak at the same time.",
      ],
    ],
    [
      "a combination that changed",
      { ...outdoor(true), recorded: RECORDED },
      [
        "Capacity is not for this combination. The cut sheet capacity must cover these 2 indoor units together.",
      ],
    ],
    [
      "a shared system",
      { sharedWith: ["HEAD-7"] },
      ["HEAD-7 is matched to the same system. Each unit is compared with the whole load."],
    ],
    [
      "a typed credit",
      { parts: [system({ MiscellaneousReturnLatentGain: -500 })] },
      [
        "The report includes a 500 Btu/h return-air latent credit someone typed. Unconfirmed by firm engineer.",
      ],
    ],
    [
      "a negative latent load",
      { parts: [system({ CalculatedCoolingLatentLoadAverage: -300 })] },
      ["Latent load is -300 Btu/h. It counts as 0 for sizing."],
    ],
    [
      "a load the unit does not serve",
      { values: { heating: "none" } },
      ["This unit has no heating capacity. The report needs 24,000 Btu/h from other equipment."],
    ],
    [
      "different conditions",
      { values: { outdoorDb: 95 }, reportConditions: { outdoorDb: 92 } },
      ["This capacity is for 95 °F outdoors. The report uses 92 °F."],
    ],
    [
      "no rooms",
      { rooms: { count: 0, problem: null } },
      ["Rooms are not matched to this system, so Pe can't tell you when they change."],
    ],
    [
      "one room on an average load",
      { rooms: { count: 1, problem: null } },
      ["This unit serves one room. Check it against the peak."],
    ],
    [
      "decisions it cannot read",
      { undecided: "1 decision file cannot be read" },
      ["Pe can't check whether this choice still holds: 1 decision file cannot be read"],
    ],
  ])("%s", (_, over, expected) => {
    const said = judge(over).map(({ title, text }) => [title, text].filter(Boolean).join(" "));
    for (const words of expected) expect(said).toContain(words);
  });

  it("asks for another look only when nothing is staged over the changed choice", () => {
    const recorded = { ...RECORDED, check: reportMoved };
    expect(judge({ recorded })[0]).toMatchObject({ status: "Report changed", fix: "review" });
    expect(judge({ recorded, staged: STAGED })[0]).toMatchObject({
      status: "Report changed",
      fix: null,
    });
  });

  it("gives a report system a status only while no indoor unit serves it", () => {
    const loads = sizingLoads([system()]);
    const alone = judgeSystem("2 AHU-2", system(), loads, false);
    expect(statusOf(alone)).toBe("No unit matched");
    expect(alone[0]!.text).toBe(
      "System 2 AHU-2 needs 18,000 sensible, 2,000 latent and 24,000 heating Btu/h.",
    );
    expect(judgeSystem("2 AHU-2", system(), loads, true)).toEqual([]);
  });

  it("tells a missing report from an unreadable one and from none chosen", () => {
    const sheet = {
      fileName: "made-up.r10",
      reportProblem: "gone",
      reportGone: false,
      decisionsProblem: null,
      settingsProblem: null,
      partial: false,
      units: 0,
    };
    const titles = (over: Partial<typeof sheet> | { fileName: null }) =>
      judgeSheet({ ...sheet, ...over }).map(({ title, text }) => title ?? text);
    const place = "Place the unit in Revit, then match it.";
    expect(titles({})).toEqual(["This computer can't read the load report.", "Details:", place]);
    expect(titles({ reportGone: true })).toEqual(["Load report not found.", "Details:", place]);
    expect(titles({ fileName: null })).toEqual(["No load report chosen.", place]);
  });
});
