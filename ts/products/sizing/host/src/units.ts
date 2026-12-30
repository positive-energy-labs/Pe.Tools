import {
  bindWork,
  subjectCode,
  subjectOf,
  subjectRefCodeSchema,
  uniqueIdSchema,
  type CellLike,
  type Citation,
  type DecisionFile,
  type DecisionSubject,
  type DocumentKey,
  type InputsCheck,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { HomeRead, RevitRead, WorkRead } from "@pe/host-core";
import { checkInputs, type ConsumedReading, type ReadingRow } from "@pe/host-core/readings";
import type { HostOffers } from "@pe/host-internal/product";
import { toSettingTierReads } from "@pe/host-internal/product-command";
import {
  CALCULATED_MARK,
  chosenHouse,
  isManualJEnabled,
  LOADS_CALCULATED,
  MANUAL_J_DISABLED,
} from "@pe/loads/contract/calculated-loads";
import { chosenReport, IMPORTED_MARK, LOADS_SYSTEMS } from "@pe/loads/contract/imported-report";
import {
  CHOICE_CELLS,
  LINES,
  LOADS,
  matchSchema,
  readSettings,
  selectionSchema,
  sizingWork,
  type LoadLine,
  type Sizing,
  type SizingUnit,
} from "@pe/sizing/product";
import { compareLine, proposedSystem, sizingLoads, systemLoads } from "@pe/sizing/domain/compare";
import {
  judgeSheet,
  judgeSystem,
  judgeUnit,
  refusalOf,
  statusOf,
} from "@pe/sizing/domain/findings";
import { Effect } from "effect";
import { z } from "zod";

export type Deps = Pick<HostOffers, "readings" | "decisions" | "cited" | "jsonFiles">;
type System = Sizing["systems"][number];
type Values = SizingUnit["choice"]["values"];
type Basis = Parameters<typeof checkInputs>[0];
const BLANK = Object.fromEntries(CHOICE_CELLS.map((cell) => [cell, null])) as Values;
const ROOMS = "rooms.cfm" satisfies ReadingName;
export const CALC = "sizing.compare@1";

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

const missingFile = ({ cited }: Deps, target: DocumentKey, sha256: string) =>
  cited(target, sha256).pipe(
    Effect.as(false),
    Effect.catch(({ problem }) => Effect.succeed(problem === "decision.citation-missing")),
  );

const isSheet = ({ jsonFiles }: Deps, sheet: Citation, path: string) => {
  const { sha256 } = jsonFiles.at(path);
  return sha256 ? sha256 === sheet.sha256 : path.split(/[\\/]/).at(-1) === sheet.label;
};

const staged = (doc: unknown, cell: string, subject: string) => {
  const cells = (doc as Record<string, Record<string, CellLike>>)[cell];
  const edit = cells?.[subject]?.edit;
  return edit && "value" in edit
    ? { value: edit.value, by: edit.by === "pea" ? ("pea" as const) : ("human" as const) }
    : null;
};

export const readUnits = Effect.fn("Sizing.readUnits")(function* (deps: Deps, target: DocumentKey) {
  const homes = yield* HomeRead;
  const { problem, decisions, unusable } = yield* homes.decisions(target);
  const undecided =
    problem?.message ??
    (unusable ? `${unusable} decision file(s) in the project folder cannot be read yet` : null);
  const tiers = yield* homes.tiers("sizing", target);
  const settings = readSettings(toSettingTierReads(tiers));
  const settingsProblem = tiers.find(({ problem }) => problem)?.problem ?? null;
  const key = bindWork("sizing", target);
  const live = yield* (yield* WorkRead).get(key);
  const doc = sizingWork.schema.safeParse(live.doc ?? {}).data ?? {};
  const consume = Effect.fnUntraced(function* (name: ReadingName) {
    const absent: ConsumedReading = { ok: false, reason: `this host does not read ${name}` };
    return deps.readings ? yield* deps.readings.consume(name, target) : absent;
  });
  const manualJ = isManualJEnabled();
  const [imported, calculated, rooms] = yield* Effect.all([
    consume(LOADS_SYSTEMS),
    manualJ
      ? consume(LOADS_CALCULATED)
      : Effect.succeed<ConsumedReading>({ ok: false, reason: MANUAL_J_DISABLED }),
    consume(ROOMS),
  ]);
  const current = new Map<ReadingName, ConsumedReading>([
    [ROOMS, rooms],
    [LOADS_SYSTEMS, imported],
    [LOADS_CALCULATED, calculated],
  ]);

  const [report, house] = [
    chosenReport(decisions).source,
    manualJ ? chosenHouse(decisions).source : null,
  ];
  const origin = report ? "imported" : house ? "calculated" : null;
  const source = report ?? house;
  const [reading, used] =
    origin === "calculated"
      ? ([LOADS_CALCULATED, calculated] as const)
      : ([LOADS_SYSTEMS, imported] as const);
  const reportRows = used.ok ? used.rows : new Map<DecisionSubject, ReadingRow>();
  const loadsOf = new Map(
    Array.from(reportRows, ([id, { values }]) => [id, systemLoads(values)] as const),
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
    return { subject, entry, match: (by && drawn) || recorded || null, by };
  });
  const hasIndoorUnit = (id: string) =>
    matched.some(
      ({ match }) => match?.role === "indoor" && match.systems.some((system) => system.id === id),
    );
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
    const loads = sizingLoads([of]);
    const findings = judgeSystem(label, of, loads, hasIndoorUnit(id));
    return {
      id,
      label,
      loads,
      units: matched.flatMap(({ subject, match }) =>
        match?.systems.some((system) => system.id === id) ? [subject] : [],
      ),
      state: statusOf(findings),
      findings,
    };
  });
  const systemsOf = (basis: Basis): { id: DecisionSubject; label: string }[] =>
    (basis?.inputs ?? []).flatMap(({ subject: id }) =>
      id ? [{ id, label: reportRows.get(id)?.label ?? "a system not in this report" }] : [],
    );
  const checkChoice = (basis: Basis): InputsCheck => {
    const covered = basis?.covers ?? [];
    const now = roomsOn(systemsOf(basis)).map((room) => room.subject);
    const covers = !rooms.ok
      ? covered
      : homeRooms?.unread.length
        ? [...now, ...covered.filter((subject) => !rooms.rows.has(subject))]
        : now;
    const check = checkInputs(basis, current, covers);
    return check.state !== "changed"
      ? check
      : {
          state: "changed",
          changes: check.changes.map((change) =>
            change.label.startsWith("UniqueId:")
              ? { ...change, label: "A room no longer in this model" }
              : change,
          ),
        };
  };

  const units = matched.map((unit) => {
    const { subject, entry, match, by } = unit;
    const chosen = (match?.systems ?? []).map((system) => ({
      ...system,
      now: reportRows.get(system.id)?.label ?? null,
      hasIndoorUnit: hasIndoorUnit(system.id),
    }));
    const ready = used.ok && chosen.every(({ label, now }) => label === now);
    const parts = ready ? chosen.map(({ id }) => loadsOf.get(id)!) : [];

    const rulings = LOADS.flatMap((line) => {
      const file = valued(overridden[line].get(subject)?.inEffect);
      return file && typeof file.value === "number" ? [{ line, file, value: file.value }] : [];
    });
    const overrides = Object.fromEntries(rulings.map(({ line, value }) => [line, value]));
    const loads = sizingLoads(parts, parts.length ? overrides : {});

    const selection = selections.get(subject);
    const kept = valued(selection?.inEffect);
    const recorded = selectionSchema.safeParse(kept?.value).data ?? null;
    const sheet = kept?.citations?.find(({ supports }) => supports === "capacity");
    const before: Partial<Values> = recorded
      ? {
          model: recorded.model,
          ...recorded.capacity,
          ...recorded.at,
          sourcePath: sheet ? (sheet.label ?? "Cut sheet") : null,
          sourcePage: sheet?.page ?? null,
        }
      : {};
    const edits = CHOICE_CELLS.flatMap((cell) => {
      const edit = staged(doc, cell, subject);
      return edit ? [{ cell, ...edit }] : [];
    });
    const drawn: Partial<Values> = Object.fromEntries(
      edits.map(({ cell, value }) => [cell, value]),
    );
    const carried = drawn.model === undefined || drawn.model === before.model ? before : {};
    const typed = drawn.sourcePath;
    const sameSheet =
      recorded && sheet && (typed ? isSheet(deps, sheet, typed) : carried === before);
    if (sameSheet && typed) drawn.sourcePath = before.sourcePath;
    const values = { ...BLANK, ...carried, ...drawn };
    const choice: SizingUnit["choice"] = {
      values: sameSheet ? values : { ...values, sourcePage: drawn.sourcePage ?? null },
      sheet: sameSheet ? sheet.sha256 : null,
      staged: Object.fromEntries(
        edits.flatMap(({ cell, by }) => (drawn[cell] === before[cell] ? [] : [[cell, by]])),
      ),
    };

    const served = roomsOn(chosen);
    const lines = LINES.map((line) => {
      const ruling = rulings.find((entry) => entry.line === line);
      return {
        ...compareLine(line, parts, loads, choice.values, settings.limits[line]),
        recorded: recorded?.against[line] ?? null,
        override: ruling
          ? { value: ruling.value, why: ruling.file.why, recordedBy: ruling.file.recordedBy }
          : null,
        overrideSaw: line === "totalCooling" ? [] : (overridden[line].get(subject)?.replaces ?? []),
      };
    });
    const reportConditions = Object.fromEntries(
      Object.entries({
        outdoorDb: "SummerOutdoorDryBulb",
        enteringDb: "SummerIndoorDryBulb",
        heatingOutdoorDb: "WinterOutdoorDryBulb",
      }).flatMap(([name, field]) => {
        const value = ready && chosen[0] && reportRows.get(chosen[0].id)?.values[field]?.value;
        return typeof value === "number" ? [[name, value]] : [];
      }),
    );
    const findings = judgeUnit({
      found: entry !== null,
      match: match && { role: match.role, staged: by !== null, systems: chosen },
      sharedWith: matched.flatMap((other) =>
        other !== unit &&
        match &&
        other.match?.role === match.role &&
        other.match.systems.some(({ id }) => chosen.some((system) => system.id === id))
          ? [nameOf(other)]
          : [],
      ),
      settingsProblem,
      reportChosen: source !== null,
      reportProblem: used.ok ? null : used.reason,
      parts,
      lines,
      reportConditions,
      choice,
      recorded:
        recorded && kept
          ? {
              check: checkChoice(kept.basis),
              systems: systemsOf(kept.basis),
              against: recorded.against,
              basisLoads: sizingLoads(
                (kept.basis?.inputs ?? []).map((input) => systemLoads(input.values)),
                overrides,
              ),
            }
          : null,
      undecided,
      contested: Boolean(matches.get(subject)?.contested || selection?.contested),
      overrides: rulings.map(({ line, file: { basis } }) => ({
        line,
        check: checkInputs(basis, current),
        systems: systemsOf(basis),
      })),
      rooms: { count: served.length, problem: rooms.ok ? null : rooms.reason },
    });
    const proposed = match
      ? null
      : proposedSystem(entry?.mark, systems.filter(({ id }) => !hasIndoorUnit(id)));
    const beside =
      origin === "imported" && manualJ && calculated.ok && ready
        ? chosen.flatMap(({ id }) => calculated.rows.get(id) ?? [])
        : [];
    return {
      subject,
      name: nameOf(unit),
      type: [entry?.familyName, entry?.typeName].filter(Boolean).join(" · "),
      level: entry?.levelName ?? null,
      found: entry !== null,
      state: statusOf(findings),
      match: match && { ...match, staged: by },
      matchSaw: matches.get(subject)?.replaces ?? [],
      proposed: proposed && {
        role: "indoor" as const,
        systems: [{ id: proposed.id, label: proposed.label }],
      },
      rooms: served.map(({ label }) => label),
      lines,
      against: LINES.every((line) => loads[line] !== null)
        ? (loads as NonNullable<SizingUnit["against"]>)
        : null,
      calculated:
        beside.length && beside.length === chosen.length
          ? {
              label: CALCULATED_MARK,
              loads: sizingLoads(beside.map(({ values }) => systemLoads(values))),
            }
          : null,
      reportConditions,
      choice,
      refusal: refusalOf(findings),
      recorded:
        recorded && kept
          ? {
              ...recorded,
              recordedBy: kept.recordedBy,
              recordedAt: kept.recordedAt,
              sha256: kept.sha256,
              why: kept.why,
              citations: kept.citations ?? [],
            }
          : null,
      selectionSaw: selection?.replaces ?? [],
      findings,
      inputs: parts.map(({ fields }, index) => {
        const { id } = chosen[index]!;
        const { values } = reportRows.get(id)!;
        return {
          reading,
          subject: id,
          values: Object.fromEntries(fields.map((field) => [field, values[field]!])),
        };
      }),
      covers: served.map((room) => room.subject),
    };
  });

  return {
    work: { key, revision: live.revision },
    report: {
      fileName: source?.fileName ?? null,
      sha256: source?.sha256 ?? null,
      origin,
      mark: origin && (origin === "imported" ? IMPORTED_MARK : CALCULATED_MARK),
    },
    findings: judgeSheet({
      fileName: source?.fileName ?? null,
      reportProblem: used.ok ? null : used.reason,
      reportGone: !used.ok && source !== null && (yield* missingFile(deps, target, source.sha256)),
      decisionsProblem: problem?.message ?? null,
      settingsProblem,
      partial,
      units: units.length,
    }),
    settings,
    systems,
    units: units.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
  };
});
