import {
  decisionKey,
  decisionSubjectSchema,
  feedDep,
  type DecisionDraft,
  type DecisionFile,
  type DecisionKey,
  type DocumentKey,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { defineCommand, HomeRead, RevitRead } from "@pe/host-core";
import { checkInputs, Readings, type ConsumedReading } from "@pe/host-core/readings";
import type { DocumentDecisions } from "@pe/host-core/decisions";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import { openProductDocument, productRefusal } from "@pe/host-internal/product-command";
import { chosenReport, LOADS_REPORT } from "@pe/loads-contract/imported-report";
import {
  product,
  regionCode,
  reportPart,
  ROOMS_CFM,
  SUPPLY,
  supplyDecision,
} from "@pe/rooms-contract/product";
import { Effect } from "effect";
import { z } from "zod";
import { ring } from "./index.ts";
import type { Deps } from "./takeoffs.ts";

const handle = product.readings.house.handle;
type House = z.output<typeof handle.data>;
type Room = House["rooms"][number];
type Use = keyof typeof SUPPLY;
const USES = Object.keys(SUPPLY) as Use[];
const CALC = "rooms.supply-from-report@1/";
const KEPT = "rooms.supply-kept@1";
const matchValue = z.array(reportPart);

const valued = (file: DecisionFile | null | undefined) =>
  file?.decision.kind === "value" ? file.decision : null;
const inCfm = (value: number | null) => ({ value, unit: "cfm" });
const matchKey = (room: string): DecisionKey =>
  decisionKey({
    product: "rooms",
    cell: "report-match",
    subject: decisionSubjectSchema.parse(room),
  });
const roomList = Effect.fn("Rooms.roomList")(function* (target: DocumentKey) {
  const { body } = yield* (yield* RevitRead).native("rooms.snapshot", {
    via: null,
    target: { kind: "document", key: target },
    request: {},
  });
  const plans = body.levels.flatMap(({ name: level, views }) =>
    views.map(({ uniqueId, name }) => ({ uniqueId, level, title: `${level} · ${name}` })),
  );
  const titles = new Map(plans.map(({ uniqueId, title }) => [uniqueId, title]));
  const unread = Array.from(
    Map.groupBy(body.unreadable ?? [], ({ reason }) => reason),
    ([reason, rows]) => ({
      reason,
      plans: [...new Set(rows.flatMap(({ view }) => (view && titles.get(view)) || []))],
    }),
  );
  const zones = new Map(
    body.regions.flatMap(({ role, uniqueId, name }) => (role === "zone" ? [[uniqueId, name]] : [])),
  );
  const onPlan = Map.groupBy(
    body.regions.filter(({ role }) => role === "room"),
    ({ view }) => view,
  );
  const rooms = plans.flatMap(({ uniqueId: view, level }) =>
    (onPlan.get(view) ?? []).map(({ uniqueId, name, zone, sqft, outer }) => ({
      subject: regionCode(uniqueId),
      name,
      level,
      view,
      zone: zone ? { subject: regionCode(zone), name: zones.get(zone) ?? "" } : null,
      area: sqft,
      outer: ring(outer),
    })),
  );
  return { rooms, unread };
});

function offerOf(
  parts: Room["parts"],
  claims: ReadonlyMap<string, readonly (number | undefined)[]>,
  report: ConsumedReading,
): Pick<Room, "offer" | "blocked"> {
  const blocked = (reason: string) => ({ offer: null, blocked: reason });
  if (!parts.length) return { offer: null, blocked: null };
  if (!report.ok) return blocked(report.reason);
  const offer: Record<Use, number | null> = {
    CFMSupplyActual: 0,
    CFMSupplyCooling: 0,
    CFMSupplyHeating: 0,
  };
  for (const { id, label, share } of parts) {
    const row = report.rows.get(id);
    if (!row) return blocked(`${label} is not in this report`);
    if (row.label !== label)
      return blocked(`${label} is now called ${row.label} in the report; match it again`);
    const shares = claims.get(id) ?? [];
    if (shares.length > 1 && shares.includes(undefined))
      return blocked(`${label} is ${shares.length} rooms here; give each its share`);
    const total = shares.reduce<number>((sum, part) => sum + (part ?? 1), 0);
    if (Math.abs(total - 1) > 0.001)
      return blocked(`the shares of ${label} make ${Math.round(total * 100)}%, not 100%`);
    for (const use of USES) {
      const value = row.values[use]?.value;
      const sum = offer[use];
      offer[use] = typeof value === "number" && sum !== null ? sum + value * (share ?? 1) : null;
    }
  }
  for (const use of USES) offer[use] = offer[use] && Math.round(offer[use] * 100) / 100;
  return { offer, blocked: null };
}

const inputsOf = (
  parts: Room["parts"],
  report: ConsumedReading,
): NonNullable<Decided["basis"]>["inputs"] =>
  parts.map(({ id }) => ({
    reading: LOADS_REPORT,
    subject: id,
    values: Object.fromEntries(
      USES.flatMap((use) => {
        const value = report.ok && report.rows.get(id)?.values[use];
        return value ? [[use, value]] : [];
      }),
    ),
  }));

function systemOf(
  parts: Room["parts"],
  report: ConsumedReading,
): Pick<Room, "system" | "noSystem"> {
  const none = (noSystem: string) => ({ system: null, noSystem });
  if (!report.ok) return none(report.reason);
  if (!parts.length) return none("it is not matched to a report room");
  const systems = new Set<string>();
  for (const { id, label } of parts) {
    const row = report.rows.get(id);
    if (row?.label !== label) return none(`${label} is not in this report under that name`);
    const system = row.values.System?.value;
    if (typeof system !== "string") return none(`the report puts ${label} on no single system`);
    systems.add(system);
  }
  const [system] = systems;
  return systems.size === 1
    ? { system: decisionSubjectSchema.parse(system), noSystem: null }
    : none(`its report rooms are on ${systems.size} systems`);
}

const readHouse = Effect.fn("Rooms.readHouse")(function* (deps: Deps, target: DocumentKey) {
  yield* recordFeedDep(feedDep.receipts(target));
  const { rooms, unread } = yield* roomList(target);
  const report: ConsumedReading = deps.readings
    ? yield* deps.readings.consume(LOADS_REPORT, target)
    : { ok: false, reason: "this host reads no load reports" };
  const current = new Map<ReadingName, ConsumedReading>([[LOADS_REPORT, report]]);

  const { problem, decisions, unusable } = yield* (yield* HomeRead).decisions(target);
  const { source, contested, saw } = chosenReport(decisions);
  const sha256 = report.ok && report.sha256 === source?.sha256 ? source!.sha256 : null;
  const undecided =
    problem?.message ??
    (unusable
      ? `${unusable} decision file(s) in the project folder cannot be read yet, so this list may be missing some.`
      : null);
  const here = new Set<string>(rooms.map(({ subject }) => subject));
  const of = (cell: "report-match" | "supply-cfm") =>
    new Map(
      decisions.flatMap((entry) =>
        entry.key.product === "rooms" && entry.key.cell === cell
          ? [[String(entry.key.subject), entry] as const]
          : [],
      ),
    );
  const matches = of("report-match");
  const accepted = of("supply-cfm");
  const partsOf = (room: string) =>
    matchValue.safeParse(valued(matches.get(room)?.inEffect)?.value).data ?? [];
  const claims = new Map<string, (number | undefined)[]>();
  for (const room of matches.keys())
    if (here.has(room) || unread.length)
      for (const { id, share } of partsOf(room)) claims.set(id, [...(claims.get(id) ?? []), share]);

  const house: House = {
    unread,
    undecided,
    report: {
      fileName: source?.fileName ?? null,
      sha256,
      error: source && !report.ok ? report.reason : null,
      contested,
      saw,
      rooms: report.ok ? Array.from(report.rows, ([id, { label }]) => ({ id, label })) : [],
    },
    rooms: rooms.map((room): Room => {
      const parts = partsOf(room.subject);
      const { offer, blocked } = offerOf(parts, claims, report);
      const cfm = accepted.get(room.subject);
      const held = valued(cfm?.inEffect);
      const review = (): Room["review"] => {
        if (!held) return undecided ? { state: "cant-check", reason: undecided } : null;
        const check = checkInputs(held.basis, current);
        if (check.state !== "unchanged") return check;
        if (!offer) return { state: "cant-check", reason: blocked ?? "it is no longer matched" };
        const offered = held.fingerprints?.[decisionSubjectSchema.parse(room.subject)] ?? {
          [held.basis!.calc.slice(CALC.length)]: inCfm(Number(held.value)),
        };
        const changes = Object.entries(offered).flatMap(([field, recorded]) => {
          const current = inCfm(offer[field as Use] ?? null);
          return current.value === recorded.value
            ? []
            : [{ label: "The match", field, recorded, current }];
        });
        return changes.length ? { state: "changed", changes } : check;
      };
      const reviewed = review();
      const { key } = supplyDecision(room);
      const keep =
        held && offer && sha256 && !cfm?.contested && reviewed?.state !== "unchanged"
          ? {
              basis: { inputs: inputsOf(parts, report), covers: [key.subject], calc: KEPT },
              fingerprints: {
                [key.subject]: Object.fromEntries(USES.map((use) => [use, inCfm(offer[use])])),
              },
              citations: [{ sha256, label: source!.fileName }],
            }
          : null;
      return {
        ...room,
        parts,
        offer,
        blocked,
        matchSaw: matches.get(room.subject)?.replaces ?? [],
        accepted: (cfm?.open ?? []).flatMap(({ sha256, decision }) =>
          decision.kind === "value" && typeof decision.value === "number"
            ? [
                {
                  cfm: decision.value,
                  by: decision.recordedBy,
                  at: decision.recordedAt,
                  sha256,
                  citations: decision.citations ?? [],
                },
              ]
            : [],
        ),
        inEffect: cfm?.inEffect?.sha256 ?? null,
        contested: cfm?.contested ?? false,
        cfmSaw: cfm?.replaces ?? [],
        ...systemOf(parts, report),
        review: reviewed,
        keep,
      };
    }),
  };
  return { house, reading: report };
});

export const publishRoomsCfm = (deps: Deps) => (target: string) =>
  Effect.map(readHouse(deps, target as DocumentKey), ({ house }) => ({
    facts: house,
    rows: new Map(
      house.rooms.map((room) => [
        decisionSubjectSchema.parse(room.subject),
        {
          label: room.name || "Unnamed room",
          values: {
            supply: inCfm(
              room.accepted.find(({ sha256 }) => sha256 === room.inEffect)?.cfm ?? null,
            ),
            level: { value: room.level },
            decision: { value: room.inEffect },
            contested: { value: room.contested },
            review: { value: room.review?.state ?? null },
            zone: { value: room.zone?.subject ?? null },
            area: { value: room.area, unit: "ft²" },
            system: { value: room.system },
          },
          facts: { outline: room.outer, noSystem: room.noSystem },
        },
      ]),
    ),
  }));

export const houseRead = defineRead(handle, ({ target }) =>
  Effect.gen(function* () {
    const read = yield* (yield* Readings).consume(ROOMS_CFM, target);
    if (!read.ok) return yield* productRefusal(read.reason, "rooms.house");
    return handle.data.parse(read.facts);
  }),
);

type Decided = Pick<
  Extract<DecisionDraft, { kind: "value" }>,
  "key" | "label" | "value" | "unit" | "basis"
>;
const decide =
  <I extends { readonly room: string; readonly saw: string[] }>(
    key: string,
    input: z.ZodType<I>,
    of: (input: I, room: Room, house: House, reading: ConsumedReading) => Decided | string,
  ) =>
  (deps: Deps) =>
    defineCommand<I, Parameters<DocumentDecisions["record"]>>(
      { key, input },
      {
        bind: Effect.fn("Rooms.bindDecision")(function* (asked, ctx) {
          const { target } = yield* openProductDocument(ctx.target);
          const { house, reading } = yield* readHouse(deps, target.key);
          const room = house.rooms.find(({ subject }) => subject === asked.room);
          const { fileName, sha256, error } = house.report;
          if (!room || !fileName || !sha256)
            return yield* productRefusal(
              room
                ? `The load report cannot be read: ${error ?? "choose one first"}.`
                : "That room is not on any plan Pe can read in this model.",
              "rooms.decision",
            );
          const decided = of(asked, room, house, reading);
          if (typeof decided === "string") return yield* productRefusal(decided, "rooms.decision");
          const why = `From the load report ${fileName}`;
          return {
            prepared: [
              {
                decision: {
                  kind: "value",
                  why,
                  ...decided,
                  citations: [{ sha256, label: fileName }],
                },
                saw: asked.saw,
              },
              target,
              ctx.by.caller,
            ],
            target,
            claims: [],
            consumes: [],
            footprint: [],
          };
        }),
        run: (args) => Effect.map(deps.decisions.record(...args), (result) => ({ result })),
      },
    );
const { commands } = product;
export const roomDecisions = {
  "rooms.match": decide(
    "rooms.match",
    commands["rooms.match"].input,
    ({ parts }, room, { report }) => {
      const key = matchKey(room.subject);
      const labels = new Map<string, string>(report.rooms.map(({ id, label }) => [id, label]));
      const gone = parts.find(({ id }) => !labels.has(id));
      if (gone) return `${gone.id} is not a room in this load report.`;
      if (new Set(parts.map(({ id }) => id)).size < parts.length)
        return "The same report room is listed twice.";
      return {
        key,
        label: `Load report rooms for ${room.name}`,
        value: parts.map((part) => ({ ...part, label: labels.get(part.id)! })),
        basis: { inputs: [], covers: [key.subject], calc: "rooms.report-match@1" },
      };
    },
  ),
  "rooms.accept-cfm": decide(
    "rooms.accept-cfm",
    commands["rooms.accept-cfm"].input,
    (input, room, { report }, reading) => {
      const cfm = room.offer?.[input.use] ?? null;
      if (cfm === null)
        return `Nothing to accept for ${room.name}: ${room.blocked ?? (room.parts.length ? `the report gives no ${SUPPLY[input.use]} airflow` : "it is not matched to a report room")}.`;
      if (report.sha256 !== input.report || cfm !== input.cfm)
        return `Nothing was recorded. The report or the match changed: ${room.name} is now ${cfm} cfm. Look again, then accept.`;
      const about = supplyDecision(room);
      return {
        ...about,
        value: cfm,
        unit: "cfm",
        basis: {
          inputs: inputsOf(room.parts, reading),
          covers: [about.key.subject],
          calc: CALC + input.use,
        },
      };
    },
  ),
};
