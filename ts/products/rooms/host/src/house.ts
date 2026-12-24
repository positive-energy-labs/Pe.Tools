import {
  decisionKey,
  decisionSubjectSchema,
  feedDep,
  bindWork,
  type DecisionDraft,
  type DecisionFile,
  type DecisionKey,
  type DocumentKey,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { defineCommand, RevitRead, WorkRead } from "@pe/host-core";
import { checkInputs, Readings, type ConsumedReading } from "@pe/host-core/readings";
import type { DocumentDecisions } from "@pe/host-core/decisions";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import {
  openProductDocument,
  productDecode,
  productRefusal,
} from "@pe/host-internal/product-command";
import type { HostOffers } from "@pe/host-internal/product";
import {
  LOADS_REPORT,
  product,
  regionCode,
  reportPart,
  ROOMS_CFM,
  SUPPLY,
} from "@pe/rooms-contract/product";
import { Effect } from "effect";
import { z } from "zod";
import type { Deps } from "./takeoffs.ts";

const handle = product.readings.house.handle;
type House = z.output<typeof handle.data>;
type Room = House["rooms"][number];
type Use = keyof typeof SUPPLY;
const USES = Object.keys(SUPPLY) as Use[];
const CALC = "rooms.supply-from-report@1/";
const matchValue = z.array(reportPart);
const stagedReport = z.object({ report: z.object({ edit: z.object({ value: z.string() }) }) });

const valued = (file: DecisionFile | null | undefined) =>
  file?.decision.kind === "value" ? file.decision : null;
const roomKey = (cell: "report-match" | "supply-cfm", room: string): DecisionKey =>
  decisionKey({ product: "rooms", cell, subject: decisionSubjectSchema.parse(room) });
const store = (decisions: HostOffers["decisions"]) =>
  decisions
    ? Effect.succeed(decisions)
    : Effect.fail(productRefusal("This host has no decision store.", "decision.store", 503));

const roomList = Effect.fn("Rooms.roomList")(function* (target: DocumentKey) {
  const revit = yield* RevitRead;
  const at = { via: null, target: { kind: "document" as const, key: target } };
  const { body } = yield* revit.native("rooms.roster", { ...at, request: {} });
  const unread = new Map<string, string[]>();
  const rooms: Pick<Room, "subject" | "name" | "level" | "view" | "outer">[] = [];
  for (const level of body.levels)
    for (const plan of level.views) {
      const read = yield* Effect.result(
        revit.native("rooms.snapshot", { ...at, request: { view: plan.uniqueId } }),
      );
      const reasons =
        read._tag === "Failure"
          ? [read.failure.message]
          : (read.success.body.unreadable ?? []).map(({ reason }) => reason);
      for (const reason of reasons)
        unread.set(reason, [...(unread.get(reason) ?? []), `${level.name} · ${plan.name}`]);
      if (read._tag === "Failure") continue;
      for (const row of read.success.body.regions)
        if (row.role === "room")
          rooms.push({
            subject: regionCode(row.uniqueId),
            name: row.name,
            level: level.name,
            view: plan.uniqueId,
            outer: row.outer.map((point) =>
              z.tuple([z.number(), z.number()]).parse(point.slice(0, 2)),
            ),
          });
    }
  return { rooms, unread: Array.from(unread, ([reason, plans]) => ({ reason, plans })) };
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

const readHouse = Effect.fn("Rooms.readHouse")(function* (deps: Deps, target: DocumentKey) {
  yield* recordFeedDep(feedDep.receipts(target));
  const { rooms, unread } = yield* roomList(target);
  const work = yield* (yield* WorkRead).get(bindWork("rooms", target));
  const path = stagedReport.safeParse(work.doc).data?.report.edit.value || null;
  const report: ConsumedReading =
    path && deps.readings
      ? yield* deps.readings.consume(LOADS_REPORT, path)
      : { ok: false, reason: "no load report is chosen on this computer" };
  const current = new Map<ReadingName, ConsumedReading>([[LOADS_REPORT, report]]);

  const decided = yield* Effect.result(
    Effect.flatMap(store(deps.decisions), (decisions) => decisions.read({ key: target })),
  );
  const { decisions, unusable } =
    decided._tag === "Success" ? decided.success : { decisions: [], unusable: 0 };
  const undecided =
    decided._tag === "Failure"
      ? decided.failure.message
      : unusable
        ? `${unusable} decision file(s) in the project folder cannot be read yet, so this list may be missing some.`
        : null;
  const here = new Set<string>(rooms.map(({ subject }) => subject));
  const of = (cell: Parameters<typeof roomKey>[0]) =>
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
      path,
      sha256: (report.ok && report.sha256) || null,
      error: path && !report.ok ? report.reason : null,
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
        if (check.state !== "unchanged") return check as Room["review"];
        if (!offer) return { state: "cant-check", reason: blocked ?? "it is no longer matched" };
        const now = offer[held.basis!.calc.slice(CALC.length) as Use] ?? null;
        if (now === held.value) return { state: "unchanged" };
        const [recorded, value] = [z.number().parse(held.value), now];
        return {
          state: "changed",
          changes: [
            {
              label: "The match",
              field: "supply airflow",
              recorded: { value: recorded, unit: "cfm" },
              current: { value, unit: "cfm" },
            },
          ],
        };
      };
      return {
        ...room,
        parts,
        offer,
        blocked,
        matchSaw: matches.get(room.subject)?.replaces ?? [],
        accepted: (cfm?.open ?? []).flatMap(({ sha256, decision }) =>
          decision.kind === "value" && typeof decision.value === "number"
            ? [{ cfm: decision.value, by: decision.recordedBy, at: decision.recordedAt, sha256 }]
            : [],
        ),
        inEffect: cfm?.inEffect?.sha256 ?? null,
        contested: cfm?.contested ?? false,
        cfmSaw: cfm?.replaces ?? [],
        review: review(),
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
            supply: {
              value: room.accepted.find(({ sha256 }) => sha256 === room.inEffect)?.cfm ?? null,
              unit: "cfm",
            },
            level: { value: room.level },
            decision: { value: room.inEffect },
            contested: { value: room.contested },
            review: { value: room.review?.state ?? null },
          },
          facts: { outline: room.outer },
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
  <S extends z.ZodType<{ readonly room: string; readonly saw: string[] }>>(
    key: string,
    input: S,
    of: (
      input: z.output<S>,
      room: Room,
      house: House,
      reading: ConsumedReading,
    ) => Decided | string,
  ) =>
  (deps: Deps) =>
    defineCommand<unknown, Parameters<DocumentDecisions["record"]>>(
      { key },
      {
        bind: Effect.fn("Rooms.bindDecision")(function* (raw, ctx) {
          const asked = yield* productDecode(input, raw);
          const { target } = yield* openProductDocument(ctx.target);
          const { house, reading } = yield* readHouse(deps, target.key);
          const room = house.rooms.find(({ subject }) => subject === asked.room);
          const { path, sha256, error } = house.report;
          if (!room || !path || !sha256)
            return yield* productRefusal(
              room
                ? `The load report cannot be read: ${error ?? "choose one first"}.`
                : "That room is not on any plan Pe can read in this model.",
              "rooms.decision",
            );
          const decided = of(asked, room, house, reading);
          if (typeof decided === "string") return yield* productRefusal(decided, "rooms.decision");
          const why = `From the load report ${path.split(/[\\/]/).at(-1)}`;
          return {
            prepared: [
              {
                decision: { kind: "value", why, ...decided },
                saw: asked.saw,
                citePath: path,
                citeSha256: sha256,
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
        run: (args) =>
          Effect.flatMap(store(deps.decisions), (decisions) =>
            Effect.map(decisions.record(...args), (result) => ({ result })),
          ),
      },
    );
const { commands } = product;
export const roomDecisions = {
  "rooms.match": decide(
    "rooms.match",
    commands["rooms.match"].input,
    ({ parts }, room, { report }) => {
      const key = roomKey("report-match", room.subject);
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
      const key = roomKey("supply-cfm", room.subject);
      return {
        key,
        label: `Supply airflow for ${room.name}`,
        value: cfm,
        unit: "cfm",
        basis: {
          inputs: room.parts.map(({ id }) => ({
            reading: LOADS_REPORT,
            subject: id,
            values: Object.fromEntries(
              USES.flatMap((use) => {
                const value = reading.ok && reading.rows.get(id)?.values[use];
                return value ? [[use, value]] : [];
              }),
            ),
          })),
          covers: [key.subject],
          calc: CALC + input.use,
        },
      };
    },
  ),
};
