import type { InputsCheck } from "@pe/host-contracts/agent";
import {
  choiceLabel,
  LINE_LABEL,
  LOADS,
  type Finding,
  type Line,
  type LoadLine,
  type SizingUnit,
} from "@pe/sizing-contract/product";
import type { SystemLoads } from "./compare.ts";

type ServedLine = Pick<SizingUnit["lines"][number], "line" | "load" | "capacity" | "short">;
interface System {
  readonly id: string;
  readonly label: string;
}
interface Basis {
  readonly check: InputsCheck;
  readonly systems: readonly System[];
}
export interface Judged {
  readonly found: boolean;
  readonly match: {
    readonly role: "indoor" | "outdoor";
    readonly staged: boolean;
    readonly systems: readonly (System & {
      readonly now: string | null;
      readonly hasIndoorUnit: boolean;
    })[];
  } | null;
  readonly sharedWith: readonly string[];
  readonly settingsProblem: string | null;
  readonly reportChosen: boolean;
  readonly reportProblem: string | null;
  readonly parts: readonly SystemLoads[];
  readonly lines: readonly ServedLine[];
  readonly reportConditions: SizingUnit["reportConditions"];
  readonly choice: SizingUnit["choice"];
  readonly recorded:
    | (Basis & {
        readonly against: Readonly<Record<Line, number>>;
        readonly basisLoads: Readonly<Record<Line, number | null>>;
      })
    | null;
  readonly undecided: string | null;
  readonly contested: boolean;
  readonly overrides: readonly (Basis & { readonly line: LoadLine })[];
  readonly rooms: { readonly count: number; readonly problem: string | null };
}

export const btuh = (value: number) => Math.round(value).toLocaleString("en-US");
const say = (
  status: string | null,
  text: string,
  fix: Finding["fix"] = null,
  title: string | null = null,
): Finding => ({ status, title, text, fix, blocks: false });
const stop = (...said: Parameters<typeof say>): Finding => ({ ...say(...said), blocks: true });
const note = (text: string, fix: Finding["fix"] = null, title: string | null = null) =>
  say(null, text, fix, title);
const listed = (rows: readonly (Finding | null | false | undefined | 0 | "")[]) =>
  rows.filter((row) => !!row);

export const statusOf = (findings: readonly Finding[]) =>
  findings.find(({ status }) => status)?.status ?? null;
export const refusalOf = (findings: readonly Finding[]) => {
  const first = findings.find(({ blocks }) => blocks);
  return first ? [first.title, first.text].filter(Boolean).join(" ") : null;
};

const negativeLatent = ({ printed: { latent } }: SystemLoads, name: string) =>
  latent !== null &&
  latent < 0 &&
  note(`${name} load is ${btuh(latent)} Btu/h. It counts as 0 for sizing.`);

export function judgeSystem(
  label: string,
  system: SystemLoads,
  loads: Readonly<Record<Line, number | null>>,
  hasIndoorUnit: boolean,
): Finding[] {
  const [sensible, latent, heating] = LOADS.map(
    (line) => `${loads[line] === null ? "an unread" : btuh(loads[line])} ${line}`,
  );
  return listed([
    !hasIndoorUnit &&
      say(
        "No unit matched",
        `System ${label} needs ${sensible}, ${latent} and ${heating} Btu/h.`,
        "match",
        "No unit matched.",
      ),
    negativeLatent(system, "Latent"),
  ]);
}

const CHANGED = {
  report: ["Report changed", "The load report"],
  match: ["Match changed", "The match"],
  load: ["Set load changed", "A load set here"],
  rooms: ["Room list changed", "The room list"],
} as const;
type Cause = keyof typeof CHANGED;
type Changes = Partial<Record<Cause, string[]>>;

const saidValue = (value: unknown) =>
  typeof value === "number" ? value.toLocaleString("en-US") : String(value);
const labels = (systems: readonly System[]) => systems.map(({ label }) => label).join(", ");

function changesSince({ check, systems }: Basis, now: readonly System[]): Changes {
  const inputs = check.state === "changed" ? check.changes : [];
  const [rooms = [], report = []] = [true, false].map((covered) =>
    inputs
      .filter(({ field }) => (field === "covered") === covered)
      .map(({ label, field, recorded, current }) =>
        covered
          ? `${label} was ${current.value ? "added" : "removed"}`
          : `${label}, ${field}: ${saidValue(recorded.value)} → ${saidValue(current.value)}`,
      ),
  );
  const [before, after] = [systems, now].map((of) => new Set(of.map(({ id }) => id)));
  const rematched = before!.symmetricDifference(after!).size > 0;
  return {
    ...(report.length && { report }),
    ...(rematched && { match: [`${labels(systems)} → ${labels(now) || "none"}`] }),
    ...(rooms.length && { rooms }),
  };
}

function changedLoads(
  { against, basisLoads }: NonNullable<Judged["recorded"]>,
  { lines, overrides }: Judged,
  now: readonly System[],
  changes: Changes,
): Changes {
  const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) <= 2 * now.length;
  const moved = lines.flatMap(({ line, load }) =>
    line === "totalCooling" || load === null || near(load, against[line])
      ? []
      : [
          {
            setHere:
              overrides.some((override) => override.line === line) ||
              !near(basisLoads[line], against[line]),
            text: `${LINE_LABEL[line].toLowerCase()} load: ${btuh(against[line])} → ${btuh(load)}`,
          },
        ],
  );
  const load = moved.filter(({ setHere }) => setHere).map(({ text }) => text);
  const report = moved.filter(({ setHere }) => !setHere).map(({ text }) => text);
  return {
    ...(!changes.report && !changes.match && report.length && { report }),
    ...(load.length && { load }),
  };
}

export function judgeUnit(unit: Judged): Finding[] {
  const { match, choice, recorded, lines, parts, reportConditions } = unit;
  const { values } = choice;
  const systems = match?.systems ?? [];
  const together = systems.length;
  const outdoor = match?.role === "outdoor";
  const staged = Object.keys(choice.staged).length > 0;
  const missing = (cells: readonly (keyof typeof values)[]) =>
    cells.filter((cell) => values[cell] === null);
  const noCapacity = missing(LOADS);
  const noSource = missing(["sourcePath", "sourcePage"]);
  const still = (cells: typeof noCapacity) => `Missing: ${cells.map(choiceLabel).join(", ")}.`;

  const since = recorded ? changesSince(recorded, systems) : {};
  const complete = lines.every(({ load }) => load !== null);
  const changes: Changes =
    recorded && complete ? { ...since, ...changedLoads(recorded, unit, systems, since) } : since;
  const causes = (Object.keys(CHANGED) as Cause[]).filter((cause) => changes[cause]);
  const unchecked =
    recorded?.check.state === "cant-check"
      ? recorded.check.reason
      : recorded
        ? unit.rooms.problem
        : unit.undecided;
  const review = staged ? null : "review";

  const latent = lines.find(({ line }) => line === "latent");
  const spareLatent =
    typeof latent?.capacity === "number" && latent.load !== null && latent.capacity > latent.load;
  const alone = systems.filter(({ hasIndoorUnit }) => !hasIndoorUnit).length;
  const typed = -parts.reduce((total, { typedCredit }) => total + typedCredit, 0);
  const differs = (cell: "outdoorDb" | "enteringDb" | "heatingOutdoorDb", words: string) => {
    const [ours, theirs] = [values[cell], reportConditions[cell]];
    return (
      ours !== null &&
      theirs !== undefined &&
      ours !== theirs &&
      note(`This capacity is for ${ours} °F ${words}. The report uses ${theirs} °F.`)
    );
  };

  const ordered = listed([
    !unit.found &&
      stop(
        "Not in this model",
        "The choice is kept. Match the system to another unit, or withdraw it.",
        "match",
        "Unit not found in this model.",
      ),
    unit.found &&
      !match &&
      stop("No system matched", "Match this unit to a report system first.", "match"),
    unit.settingsProblem &&
      stop(
        "Can't read settings",
        unit.settingsProblem,
        "settings",
        "Sizing settings can't be read:",
      ),
    match &&
      !unit.reportChosen &&
      stop("No load report", "Choose a load report in Rooms first.", "rooms"),
    match &&
      unit.reportChosen &&
      unit.reportProblem &&
      stop("Can't read the report", unit.reportProblem, "rooms", "The load report can't be read:"),
    ...systems.map(
      ({ label, now }) =>
        !unit.reportProblem &&
        now !== label &&
        stop(
          "Match it again",
          now
            ? `${label} is now called ${now} in the report. Match it again.`
            : `${label} is not in this report. Match it again.`,
          "match",
        ),
    ),
    parts.length > 0 &&
      !complete &&
      stop(
        "Report is missing a load",
        "The report does not give every load for this system.",
        "rooms",
      ),
    ...causes.map((cause) => {
      const [status, what] = CHANGED[cause];
      return say(
        status,
        `${what} changed after this choice was recorded. The choice was not changed. ${changes[cause]!.join("; ")}.`,
        review,
      );
    }),
    unit.contested &&
      say(
        "Two answers",
        "Two people recorded different answers for this unit. The newest is shown.",
      ),
    ...lines.map(
      ({ line, short }) =>
        short &&
        say(
          `${LINE_LABEL[line]} short by ${btuh(short)}`,
          `${LINE_LABEL[line]} is short by ${btuh(short)} Btu/h.${
            line === "sensible" && spareLatent
              ? " Pe does not count spare latent capacity toward sensible."
              : ""
          }`,
          "capacity",
        ),
    ),
    match?.staged &&
      stop("Match not recorded", "The match is staged. Record the match first.", "match"),
    match &&
      noCapacity.length > 0 &&
      stop(
        "Needs capacity",
        `Enter this unit's capacity at design conditions from its cut sheet. Nominal tons are not enough. ${still(noCapacity)}`,
        "capacity",
        "Needs capacity.",
      ),
    match &&
      values.model === null &&
      stop("Needs a model", "Enter the model from its cut sheet.", "capacity", "Needs a model."),
    match &&
      noSource.length > 0 &&
      stop(
        "Needs a source",
        `Attach the cut sheet page these capacities came from. ${still(noSource)}`,
        "source",
        "Needs a source.",
      ),
    !causes.length &&
      !unit.reportProblem &&
      unchecked &&
      say(
        "Can't check",
        unchecked,
        recorded && review,
        "Pe can't check whether this choice still holds:",
      ),
  ]);
  const blocked = ordered.some(({ blocks }) => blocks);
  const settled = !causes.length && !unchecked && !unit.contested;

  return listed([
    ...ordered,
    !blocked &&
      (staged || !recorded
        ? say("Not recorded", "This choice is not recorded yet.")
        : settled && stop("Recorded", "This choice is already recorded.")),
    outdoor &&
      alone > 0 &&
      note(
        `${alone} of ${together} connected systems ${alone === 1 ? "has" : "have"} no unit matched.`,
        "match",
        "Outdoor load is incomplete.",
      ),
    outdoor &&
      changes.match &&
      note(
        `The cut sheet capacity must cover these ${together} indoor units together.`,
        "capacity",
        "Capacity is not for this combination.",
      ),
    together > 1 && note(`Sum of ${together} systems. They may not peak at the same time.`),
    ...unit.sharedWith.map((name) =>
      note(`${name} is matched to the same system. Each unit is compared with the whole load.`),
    ),
    ...unit.overrides.flatMap(({ line, ...basis }) => {
      const stale = changesSince(basis, systems);
      return (Object.keys(CHANGED) as Cause[]).map(
        (cause) =>
          stale[cause] &&
          note(
            `${CHANGED[cause][1]} changed after the ${line} load was set here. ${stale[cause].join("; ")}.`,
          ),
      );
    }),
    typed > 0 &&
      note(
        `The report includes a ${btuh(typed)} Btu/h return-air latent credit someone typed. Unconfirmed by firm engineer.`,
      ),
    ...parts.map((part, index) =>
      negativeLatent(part, together > 1 ? `${systems[index]!.label}: latent` : "Latent"),
    ),
    ...lines.map(
      ({ line, capacity, load }) =>
        line !== "totalCooling" &&
        capacity === "none" &&
        load &&
        note(
          `This unit has no ${line} capacity. The report needs ${btuh(load)} Btu/h from other equipment.`,
        ),
    ),
    differs("outdoorDb", "outdoors"),
    differs("enteringDb", "entering air"),
    differs("heatingOutdoorDb", "outdoors in heating"),
    match &&
      !unit.rooms.problem &&
      !unit.rooms.count &&
      note("Rooms are not matched to this system, so Pe can't tell you when they change.", "rooms"),
    match?.role === "indoor" &&
      unit.rooms.count === 1 &&
      parts.some(({ method }) => method === "average") &&
      note("This unit serves one room. Check it against the peak."),
  ]);
}

export function judgeSheet(sheet: {
  readonly fileName: string | null;
  readonly reportProblem: string | null;
  readonly reportGone: boolean;
  readonly decisionsProblem: string | null;
  readonly settingsProblem: string | null;
  readonly partial: boolean;
  readonly units: number;
}): Finding[] {
  const { fileName, reportProblem, decisionsProblem, settingsProblem } = sheet;
  return listed([
    !fileName &&
      reportProblem &&
      (decisionsProblem
        ? note(decisionsProblem, null, "Pe can't read this project's recorded choices.")
        : note("Choose one in Rooms to compare equipment.", "rooms", "No load report chosen.")),
    fileName &&
      reportProblem &&
      (sheet.reportGone
        ? note(
            `${fileName} is not at its saved location on this computer.`,
            "rooms",
            "Load report not found.",
          )
        : note(
            "Recorded choices are shown with the loads they used. Pe can't tell whether the report has changed.",
            null,
            "This computer can't read the load report.",
          )),
    fileName && reportProblem && note(reportProblem, null, "Details:"),
    settingsProblem && note(settingsProblem, "settings", "Sizing settings can't be read."),
    sheet.partial && note("Revit did not return every unit, so this list may be missing some."),
    !sheet.units && note("Place the unit in Revit, then match it."),
  ]);
}
