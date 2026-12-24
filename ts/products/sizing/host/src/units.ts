import {
  bindWork,
  type DecisionDraft,
  subjectCode,
  subjectOf,
  subjectRefCodeSchema,
  uniqueIdSchema,
  unreviewed,
  type CellLike,
  type DecisionFile,
  type DecisionSubject,
  type DocumentKey,
  type SettingTierRead,
  type InputsCheck,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { HomeRead, RevitRead, WorkRead, type SettingTier } from "@pe/host-core";
import { checkInputs, type ConsumedReading, type ReadingRow } from "@pe/host-core/readings";
import type { HostOffers } from "@pe/host-internal/product";
import {
  CALCULATED_MARK,
  chosenHouse,
  LOADS_CALCULATED,
} from "@pe/loads-contract/calculated-loads";
import { chosenReport, IMPORTED_MARK, LOADS_SYSTEMS } from "@pe/loads-contract/imported-report";
import {
  CHOICE_CELLS,
  choiceLabel,
  LINE_LABEL,
  LINES,
  LOADS,
  matchSchema,
  readSettings,
  selectionSchema,
  sizingWork,
  type ChoiceCell,
  type LoadLine,
  type Sizing,
  type SizingUnit,
} from "@pe/sizing-contract/product";
import { compareLine, proposedSystem, sizingLoads, systemLoads } from "@pe/sizing-domain/compare";
import { Effect } from "effect";
import { z } from "zod";

export type Deps = Pick<HostOffers, "readings" | "decisions" | "cited">;
type Says = SizingUnit["says"][number];
type System = Sizing["systems"][number];
type BasisInputs = NonNullable<Extract<DecisionDraft, { kind: "value" }>["basis"]>["inputs"];
const ROOMS = "rooms.cfm" satisfies ReadingName;
export const CALC = "sizing.compare@1";

const say = (text: string, title: string | null = null, fix: Says["fix"] = null): Says => ({
  title,
  text,
  fix,
});
type Note = readonly [on: unknown, text: string, title?: string | null, fix?: Says["fix"]];
const notes = (rows: readonly Note[]) =>
  rows.flatMap(([on, text, title, fix]) => (on ? [say(text, title, fix)] : []));
const negative = (latent: number | null, name: string): Note => [
  latent !== null && latent < 0,
  `${name} load is ${btuh(latent ?? 0)} Btu/h. It counts as 0 for sizing.`,
];
const btuh = (value: number) => Math.round(value).toLocaleString("en-US");
const valued = (file: DecisionFile | null | undefined) =>
  file?.decision.kind === "value" ? { sha256: file.sha256, ...file.decision } : null;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const roster = Effect.fn("Sizing.roster")(function* (
  target: DocumentKey,
  recorded: Iterable<string>,
) {
  const revit = yield* RevitRead;
  const at = { via: null, target: { kind: "document", key: target } } as const;
  const { body: catalog } = yield* revit.native("revit.catalog.loaded-families", {
    ...at,
    request: {
      filter: { categoryNames: ["Mechanical Equipment"], placementScope: "PlacedOnly" },
      budget: { maxEntries: 1000 },
    },
  });
  const placed = yield* Effect.forEach(catalog.families, ({ familyId, familyUniqueId }) =>
    revit.native("revit.resolve.family-instances", {
      ...at,
      request: { familyId, familyUniqueId, maxResults: 1000 },
    }),
  );
  const subjects = new Set(Array.from(recorded, (code) => subjectRefCodeSchema.parse(code)));
  for (const { body } of placed)
    for (const { elementUniqueId } of body.instances)
      subjects.add(
        subjectCode({ keyKind: "UniqueId", key: uniqueIdSchema.parse(elementUniqueId) }),
      );
  const ids = [...subjects].flatMap((subject) => {
    const ref = subjectOf(subject);
    return ref.keyKind === "UniqueId" ? [[subject, ref.key] as const] : [];
  });
  const entries = ids.length
    ? (yield* revit.native("revit.detail.elements", {
        ...at,
        request: {
          query: { kind: "ElementReferences", elementUniqueIds: ids.map(([, id]) => id) },
        },
      })).body.entries
    : [];
  const byId = new Map(entries.map((entry) => [entry.elementUniqueId, entry]));
  return {
    units: ids.map(([subject, id]) => ({ subject, entry: byId.get(id) ?? null })),
    partial:
      catalog.summary.truncated ||
      placed.some(({ body }) => body.page.isTruncated) ||
      placed.some(({ body }) => body.issues.some(({ severity }) => severity === "Error")),
  };
});

const servedTiers = (tiers: readonly SettingTier[]): SettingTierRead[] =>
  tiers.map(({ home, at, sha256, value, problem }) => ({
    tier: home.tier,
    home: home.homeId,
    name: home.label,
    path: at.relPath,
    sha256,
    ...(value != null && { json: value }),
    ...(problem && { error: problem }),
  }));

const reportSays = Effect.fn("Sizing.reportSays")(function* (
  { cited }: Deps,
  target: DocumentKey,
  source: { readonly fileName: string; readonly sha256: string } | null,
  used: ConsumedReading,
  homeProblem: string | undefined,
) {
  if (used.ok) return [];
  if (!source)
    return [
      homeProblem
        ? say(homeProblem, "Pe can't read this project's recorded choices.")
        : say("Choose one in Rooms to compare equipment.", "No load report chosen.", "rooms"),
    ];
  const gone = yield* cited(target, source.sha256).pipe(
    Effect.as(false),
    Effect.catch(({ problem }) => Effect.succeed(problem === "decision.citation-missing")),
  );
  return [
    gone
      ? say(
          `${source.fileName} is not at its saved location on this computer.`,
          "Load report not found.",
          "rooms",
        )
      : say(
          "Recorded choices are shown with the loads they used. Pe can't tell whether the report has changed.",
          "This computer can't read the load report.",
        ),
    say(used.reason, "Details:"),
  ];
});

const staged = (doc: unknown, cell: string, subject: string) => {
  const cells = (doc as Record<string, Record<string, CellLike>>)[cell];
  const edit = cells?.[subject]?.edit;
  return edit && "value" in edit
    ? { value: edit.value, by: unreviewed(edit) ? ("pea" as const) : ("human" as const) }
    : null;
};

export const readUnits = Effect.fn("Sizing.readUnits")(function* (deps: Deps, target: DocumentKey) {
  const homes = yield* HomeRead;
  const { problem, decisions, unusable } = yield* homes.decisions(target);
  const tiers = yield* homes.tiers("sizing", target);
  const settings = readSettings(servedTiers(tiers));
  const settingsProblem = tiers.find(({ problem }) => problem)?.problem;
  const key = bindWork("sizing", target);
  const live = yield* (yield* WorkRead).get(key);
  const doc = sizingWork.schema.safeParse(live.doc ?? {}).data ?? {};
  const consume = Effect.fnUntraced(function* (name: ReadingName) {
    const absent: ConsumedReading = { ok: false, reason: `this host does not read ${name}` };
    return deps.readings ? yield* deps.readings.consume(name, target) : absent;
  });
  const [imported, calculated, rooms] = yield* Effect.all([
    consume(LOADS_SYSTEMS),
    consume(LOADS_CALCULATED),
    consume(ROOMS),
  ]);
  const current = new Map<ReadingName, ConsumedReading>([
    [ROOMS, rooms],
    [LOADS_SYSTEMS, imported],
    [LOADS_CALCULATED, calculated],
  ]);

  const [report, house] = [chosenReport(decisions).source, chosenHouse(decisions).source];
  const origin = report ? "imported" : house ? "calculated" : null;
  const source = report ?? house;
  const [reading, used] =
    origin === "calculated"
      ? ([LOADS_CALCULATED, calculated] as const)
      : ([LOADS_SYSTEMS, imported] as const);
  const credit = settings.returnAirLatentCredit;
  const reportRows = used.ok ? used.rows : new Map<DecisionSubject, ReadingRow>();
  const loadsOf = new Map(
    Array.from(reportRows, ([id, { values }]) => [id, systemLoads(values, credit)] as const),
  );

  const held = (cell: string, ruling?: LoadLine) =>
    new Map(
      decisions.flatMap((entry) =>
        entry.key.product === "sizing" && entry.key.cell === cell && entry.key.ruling === ruling
          ? [[entry.key.subject as string, entry] as const]
          : [],
      ),
    );
  const matches = held("unit-match");
  const selections = held("selection");
  const overridden = {
    sensible: held("override", "sensible"),
    latent: held("override", "latent"),
    heating: held("override", "heating"),
  };
  const { units: listed, partial } = yield* roster(
    target,
    [...matches, ...selections].flatMap(([subject, { inEffect }]) => (inEffect ? [subject] : [])),
  );
  const matched = listed.map(({ subject, entry }) => {
    const recorded = matchSchema.safeParse(valued(matches.get(subject)?.inEffect)?.value).data;
    const edit = staged(doc, "match", subject);
    const drawn = matchSchema.safeParse(edit?.value).data;
    const by = drawn && !same(drawn, recorded) ? edit!.by : null;
    return { subject, entry, recorded, match: (by && drawn) || recorded || null, by };
  });
  const servedBy = (id: string, role: "indoor" | "outdoor") =>
    matched.filter(({ match }) => match?.role === role && match.systems.some((s) => s.id === id));
  const nameOf = ({ entry }: { entry: { name: string; mark?: string | null } | null }) =>
    entry?.mark?.trim() || entry?.name || "Unit not in this model";

  const homeRooms = z
    .object({ unread: z.array(z.unknown()) })
    .safeParse(rooms.ok ? rooms.facts : null).data;
  const roomsOn = (systems: readonly { id: string }[]) =>
    rooms.ok
      ? Array.from(rooms.rows).flatMap(([subject, { label, values }]) =>
          systems.some(({ id }) => id === values.system?.value) ? [{ subject, label }] : [],
        )
      : [];

  const systems = Array.from(reportRows, ([id, { label }]): System => {
    const of = loadsOf.get(id)!;
    const units = servedBy(id, "indoor");
    const loads = sizingLoads([of]);
    const asked = LOADS.map(
      (line) => `${loads[line] === null ? "an unread" : btuh(loads[line]!)} ${line}`,
    );
    return {
      id,
      label,
      loads,
      units: matched.flatMap(({ subject, match }) =>
        match?.systems.some((system) => system.id === id) ? [subject] : [],
      ),
      says: notes([
        [
          !units.length,
          `System ${label} needs ${asked[0]}, ${asked[1]} and ${asked[2]} Btu/h.`,
          "No unit matched.",
          "match",
        ],
        negative(of.printed.latent, "Latent"),
      ]),
    };
  });

  const units = matched.map(
    (unit): SizingUnit & { inputs: BasisInputs; covers: DecisionSubject[] } => {
      const { subject, entry, match, by } = unit;
      const chosen = match?.systems ?? [];
      const mismatch = chosen.flatMap(({ id, label }) => {
        const row = reportRows.get(id);
        return !used.ok || row?.label === label
          ? []
          : [
              row
                ? `${label} is now called ${row.label} in the report. Match it again.`
                : `${label} is not in this report. Match it again.`,
            ];
      });
      const ready = used.ok && !mismatch.length;
      const parts = ready ? chosen.map(({ id }) => loadsOf.get(id)!) : [];

      const overrides = Object.fromEntries(
        LOADS.flatMap((line) => {
          const value = valued(overridden[line].get(subject)?.inEffect)?.value;
          return typeof value === "number" ? [[line, value]] : [];
        }),
      );
      const loads = sizingLoads(parts, parts.length ? overrides : {});

      const selection = selections.get(subject);
      const kept = valued(selection?.inEffect);
      const recorded = selectionSchema.safeParse(kept?.value).data ?? null;
      const drawn = Object.fromEntries(
        CHOICE_CELLS.flatMap((cell) => {
          const edit = staged(doc, cell, subject);
          return edit ? [[cell, edit] as const] : [];
        }),
      ) as Partial<Record<ChoiceCell, NonNullable<ReturnType<typeof staged>>>>;
      const base = drawn.model && drawn.model.value !== recorded?.model ? null : recorded;
      const sheet = base
        ? (kept?.citations?.find(({ supports }) => supports === "capacity") ?? null)
        : null;
      const before: Partial<Record<ChoiceCell, unknown>> = {
        ...(recorded && { model: recorded.model, ...recorded.capacity, ...recorded.at }),
        sourcePage: kept?.citations?.find(({ supports }) => supports === "capacity")?.page,
      };
      const edits = Object.fromEntries(
        Object.entries(drawn).flatMap(([cell, { value, by }]) =>
          value === before[cell as ChoiceCell] ? [] : [[cell, by]],
        ),
      );
      const at = <T>(cell: ChoiceCell, from: T | null | undefined) =>
        (drawn[cell]?.value ?? from ?? null) as T | null;
      const path = at<string>("sourcePath", null);
      const page = at("sourcePage", path ? null : sheet?.page);
      const choice: SizingUnit["choice"] = {
        model: at("model", base?.model),
        capacity: {
          sensible: at("sensible", base?.capacity.sensible),
          latent: at("latent", base?.capacity.latent),
          heating: at("heating", base?.capacity.heating),
        },
        at: {
          outdoorDb: at("outdoorDb", base?.at.outdoorDb),
          enteringDb: at("enteringDb", base?.at.enteringDb),
          enteringWb: at("enteringWb", base?.at.enteringWb),
          airflow: at("airflow", base?.at.airflow),
          heatingOutdoorDb: at("heatingOutdoorDb", base?.at.heatingOutdoorDb),
        },
        source: path
          ? { path, label: path.split(/[\\/]/).at(-1)!, page }
          : sheet
            ? { sha256: sheet.sha256, label: sheet.label ?? "Cut sheet", page }
            : null,
        staged: edits,
      };

      const inputs: BasisInputs = parts.map(({ fields }, index) => {
        const { id } = chosen[index]!;
        const { values } = reportRows.get(id)!;
        return {
          reading,
          subject: id,
          values: Object.fromEntries(fields.map((field) => [field, values[field]!])),
        };
      });
      const served = roomsOn(chosen);
      const lines = LINES.map((line) => {
        const ruling = line === "totalCooling" ? null : overridden[line].get(subject);
        const file = valued(ruling?.inEffect);
        return {
          ...compareLine(line, parts, loads, choice.capacity, settings.limits[line]),
          recorded: recorded?.against[line] ?? null,
          override:
            file && typeof file.value === "number"
              ? {
                  value: file.value,
                  recordedBy: file.recordedBy,
                  recordedAt: file.recordedAt,
                  sha256: file.sha256,
                  why: file.why,
                  review: checkInputs(file.basis, current),
                  contested: ruling!.contested,
                }
              : null,
          overrideSaw: ruling?.replaces ?? [],
        };
      });
      const against = LINES.every((line) => loads[line] !== null)
        ? (loads as NonNullable<SizingUnit["against"]>)
        : null;

      const reviewOf = (): InputsCheck | null => {
        if (!recorded || !kept)
          return problem || unusable
            ? {
                state: "cant-check",
                reason:
                  problem?.message ??
                  `${unusable} decision file(s) in the project folder cannot be read yet`,
              }
            : null;
        const covered = kept.basis?.covers ?? [];
        const now = served.map((room) => room.subject);
        const covers = !rooms.ok
          ? covered
          : homeRooms?.unread.length
            ? [...now, ...covered.filter((subject) => !rooms.rows.has(subject))]
            : now;
        const check = checkInputs(kept.basis, current, covers);
        if (check.state === "changed")
          return {
            state: "changed",
            changes: check.changes.map((change) =>
              change.label.startsWith("UniqueId:")
                ? { ...change, label: "A room no longer in this model" }
                : change,
            ),
          };
        const matchedThen = kept.basis?.inputs.map((input) => input.subject as string) ?? [];
        if (!same([...matchedThen].sort(), chosen.map(({ id }) => id as string).sort()))
          return {
            state: "changed",
            changes: [
              {
                label: "The match",
                field: "report systems",
                recorded: {
                  value: matchedThen
                    .map(
                      (id) =>
                        reportRows.get(id as DecisionSubject)?.label ??
                        "a system not in this report",
                    )
                    .join(", "),
                },
                current: { value: chosen.map(({ label }) => label).join(", ") || "none" },
              },
            ],
          };
        if (check.state === "cant-check") return check;
        if (!against)
          return { state: "cant-check", reason: mismatch[0] ?? "Its loads can't be read." };
        const changes = LINES.flatMap((line) =>
          Math.abs(against[line] - recorded.against[line]) <= 2 * chosen.length
            ? []
            : [
                {
                  label: "Load used",
                  field: LINE_LABEL[line].toLowerCase(),
                  recorded: { value: recorded.against[line], unit: "Btu/h" },
                  current: { value: against[line], unit: "Btu/h" },
                },
              ],
        );
        if (changes.length) return { state: "changed", changes };
        return rooms.ok ? check : { state: "cant-check", reason: rooms.reason };
      };
      const review = reviewOf();

      const missing = [
        ...(["model", "sensible", "latent", "heating"] as const).flatMap((cell) =>
          (cell === "model" ? choice.model : choice.capacity[cell]) === null
            ? [choiceLabel(cell)]
            : [],
        ),
        ...(choice.source ? [] : [choiceLabel("sourcePath")]),
        ...(page === null ? [choiceLabel("sourcePage")] : []),
      ];
      const noCapacity = LOADS.some((line) => choice.capacity[line] === null);
      const noSource = !choice.source || page === null;
      const refusal = settingsProblem
        ? `Sizing settings can't be read: ${settingsProblem}`
        : !entry
          ? "This unit is not in the model."
          : !match
            ? "Match this unit to a report system first."
            : by
              ? "The match is staged. Record the match first."
              : !used.ok
                ? used.reason
                : mismatch.length
                  ? mismatch.join(" ")
                  : !against
                    ? "The report does not give every load for this system."
                    : missing.length
                      ? `Missing: ${missing.join(", ")}.`
                      : null;

      const conditions = (field: string) => [
        ...new Set(
          chosen.flatMap(({ id }) => {
            const value = ready && reportRows.get(id)?.values[field]?.value;
            return typeof value === "number" ? [value] : [];
          }),
        ),
      ];
      const reportConditions = Object.fromEntries(
        Object.entries({
          outdoorDb: "SummerOutdoorDryBulb",
          enteringDb: "SummerIndoorDryBulb",
          heatingOutdoorDb: "WinterOutdoorDryBulb",
        }).flatMap(([name, field]) => {
          const [value] = conditions(field);
          return value === undefined ? [] : [[name, value]];
        }),
      );
      const differs = (
        cell: "outdoorDb" | "enteringDb" | "heatingOutdoorDb",
        words: string,
      ): Note => {
        const [ours, theirs] = [choice.at[cell], reportConditions[cell]];
        return [
          ours !== null && theirs !== undefined && ours !== theirs,
          `This capacity is for ${ours} °F ${words}. The report uses ${theirs} °F.`,
        ];
      };
      const typed = -parts.reduce((total, { typedCredit }) => total + typedCredit, 0);
      const [sensible, latent] = lines;
      const together = chosen.length;
      const alone = chosen.filter(({ id }) => !servedBy(id, "indoor").length).length;
      const others = match
        ? matched.filter(
            (other) =>
              other !== unit &&
              other.match?.role === match.role &&
              other.match.systems.some(({ id }) => chosen.some((system) => system.id === id)),
          )
        : [];
      const outdoor = match?.role === "outdoor";
      const rematched =
        review?.state === "changed" && review.changes.some(({ label }) => label === "The match");
      const spare =
        sensible!.short &&
        latent!.load !== null &&
        typeof latent!.capacity === "number" &&
        latent!.capacity > latent!.load;
      const says = notes([
        [
          !entry,
          "The choice is kept. Match the system to another unit, or withdraw it.",
          "Unit not found in this model.",
          "match",
        ],
        ...mismatch.map((text): Note => [true, text, null, "match"]),
        [
          match && noCapacity,
          "Enter this unit's capacity at design conditions from its cut sheet. Nominal tons are not enough.",
          "Needs capacity.",
          "capacity",
        ],
        [
          match && !noCapacity && noSource,
          "Attach the cut sheet page these capacities came from.",
          "Needs a source.",
          "source",
        ],
        [
          outdoor && alone,
          `${alone} of ${together} connected systems ${alone === 1 ? "has" : "have"} no unit matched.`,
          "Outdoor load is incomplete.",
          "match",
        ],
        [
          outdoor && rematched,
          `The cut sheet capacity must cover these ${together} indoor units together.`,
          "Capacity is not for this combination.",
          "capacity",
        ],
        [together > 1, `Sum of ${together} systems. They may not peak at the same time.`],
        ...others.map(
          (other): Note => [
            true,
            `${nameOf(other)} is matched to the same system. Each unit is compared with the whole load.`,
          ],
        ),
        [
          !credit && typed > 0,
          `The report includes a ${btuh(typed)} Btu/h return-air latent credit someone typed. Unconfirmed by firm engineer.`,
          null,
          "settings",
        ],
        [
          credit && parts.length,
          `Latent uses a return-air credit of half the ventilation latent, in place of the ${btuh(typed)} typed in the report. Unconfirmed by firm engineer.`,
          null,
          "settings",
        ],
        [
          parts.some(({ noCredit }) => noCredit),
          "This report does not give the values the return-air credit needs, so there is no latent load to compare.",
          null,
          "settings",
        ],
        ...parts.map(
          ({ printed }, index): Note =>
            negative(printed.latent, together > 1 ? `${chosen[index]!.label}: latent` : "Latent"),
        ),
        [
          spare,
          `Sensible is short by ${btuh(sensible!.short ?? 0)} Btu/h. Pe does not count spare latent capacity toward sensible.`,
        ],
        ...lines.map(
          ({ line, capacity, load }): Note => [
            line !== "totalCooling" && capacity === "none" && load,
            `This unit has no ${line} capacity. The report needs ${btuh(load ?? 0)} Btu/h from other equipment.`,
          ],
        ),
        differs("outdoorDb", "outdoors"),
        differs("enteringDb", "entering air"),
        differs("heatingOutdoorDb", "outdoors in heating"),
        [
          match && rooms.ok && !served.length,
          "Rooms are not matched to this system, so Pe can't tell you when they change.",
          null,
          "rooms",
        ],
        [
          match?.role === "indoor" &&
            served.length === 1 &&
            parts.some(({ method }) => method === "average"),
          "This unit serves one room. Check it against the peak.",
        ],
        [
          matches.get(subject)?.contested || selection?.contested,
          "Two people recorded different answers for this unit. The newest is shown.",
        ],
      ]);
      const short = lines.find((line) => line.short);
      const state = !entry
        ? "Not in this model"
        : !match
          ? "No system matched"
          : review?.state === "changed"
            ? "Report changed"
            : mismatch.length
              ? "Match it again"
              : short
                ? `${LINE_LABEL[short.line]} short by ${btuh(short.short!)}`
                : noCapacity
                  ? "Needs capacity"
                  : noSource
                    ? "Needs a source"
                    : review?.state === "cant-check"
                      ? "Can't check"
                      : by || Object.keys(edits).length
                        ? "Not recorded"
                        : recorded
                          ? "Recorded"
                          : "Not recorded";
      const proposed = match
        ? null
        : proposedSystem(entry?.mark, systems.filter(({ id }) => !servedBy(id, "indoor").length));
      const beside =
        origin === "imported" && calculated.ok && ready && chosen.length
          ? chosen.flatMap(({ id }) => calculated.rows.get(id) ?? [])
          : [];
      return {
        subject,
        name: nameOf(unit),
        type: [entry?.familyName, entry?.typeName].filter(Boolean).join(" · "),
        level: entry?.levelName ?? null,
        found: entry !== null,
        state,
        match: match && { ...match, staged: by },
        matchSaw: matches.get(subject)?.replaces ?? [],
        proposed: proposed && {
          role: "indoor",
          systems: [{ id: proposed.id, label: proposed.label }],
        },
        rooms: served.map(({ label }) => label),
        lines,
        against,
        calculated:
          beside.length && beside.length === chosen.length
            ? {
                label: CALCULATED_MARK,
                loads: sizingLoads(beside.map(({ values }) => systemLoads(values, credit))),
              }
            : null,
        reportConditions,
        choice,
        missing,
        refusal,
        recorded:
          recorded && kept
            ? {
                ...recorded,
                recordedBy: kept.recordedBy,
                recordedAt: kept.recordedAt,
                sha256: kept.sha256,
                why: kept.why,
                citations: kept.citations ?? [],
                contested: selection!.contested,
              }
            : null,
        selectionSaw: selection?.replaces ?? [],
        review,
        says,
        inputs,
        covers: served.map((room) => room.subject),
      };
    },
  );

  return {
    work: { key, revision: live.revision },
    report: {
      fileName: source?.fileName ?? null,
      sha256: source?.sha256 ?? null,
      origin,
      mark: origin && (origin === "imported" ? IMPORTED_MARK : CALCULATED_MARK),
    },
    says: [
      ...(yield* reportSays(deps, target, source, used, problem?.message)),
      ...notes([
        [settingsProblem, settingsProblem ?? "", "Sizing settings can't be read.", "settings"],
        [partial, "Revit did not return every unit, so this list may be missing some."],
        [!units.length, "Place the unit in Revit, then match it."],
      ]),
    ],
    settings,
    systems,
    units: units.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
  };
});
