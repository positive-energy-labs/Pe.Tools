import revitAnswers from "../../../packages/host-contracts/src/fixtures/project-home-answers.json" with { type: "json" };
import { ductSystemsCoreReads } from "../../../products/ducts/host/src/duct-systems/index.ts";
import { fanRoster, networkCalcsBody } from "../../../products/ducts/host/src/fans/index.ts";
import { designLayers, ductsCoreReads } from "../../../products/ducts/host/src/index.ts";
import { rulingDecision } from "../../../products/ducts/domain/src/rulings.ts";
import { elementSubject } from "../../../products/ducts/domain/src/work-subject.ts";
import { snapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { bindWork, documentKeySchema, type DecisionsReading } from "@pe/host-contracts/agent";
import { BridgeWireFields } from "@pe/host-contracts/pe-revit-contract";
import {
  ContentStore,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RevitTransport,
  WorkRoutes,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Context, Effect, Layer, Option, Stream } from "effect";
import { readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { fence, session } from "../../../packages/host-core/tests/journal-harness.ts";
import { FOLDER, ok, SET_A, shared } from "./decision-hosts.ts";

const key = documentKeySchema.parse("clinic-local");
const identity = RequestIdentity.of({
  requestId: "duct-rulings",
  caller: { kind: "human", via: "local" },
  readOnly: false,
});
const END = "open-end:fixture-6:1";
const FAN = elementSubject({ uniqueId: "fixture-100" });
const network = {
  ...snapshot,
  reach: { complete: true, uncoveredPeers: [] },
  issues: [
    {
      id: END,
      kind: "open-end" as const,
      elementId: 6,
      connector: 1,
      note: "end 1 is open",
      groupId: "g1",
    },
  ],
};

const revit = (binding: object) => ({
  reads: [
    ...Object.values(ductSystemsCoreReads),
    designLayers,
    fanRoster,
    networkCalcsBody,
    ductsCoreReads.catalogs,
  ],
  transport: Layer.succeed(RevitTransport, {
    roster: Stream.make({ sessions: [session("clinic")], complete: true }).pipe(
      Stream.concat(Stream.never),
    ),
    events: () =>
      Stream.make(
        JSON.stringify({
          event: "snapshot",
          incarnationId: fence.incarnationId,
          seq: 1,
          documents: [
            {
              key,
              source: "central",
              fence,
              openId: fence.openId,
              title: "Clinic",
              isActive: true,
              changeRevision: 1,
            },
          ],
        }),
      ).pipe(Stream.concat(Stream.never)),
    exchange: (_, request) =>
      Effect.sync(() => {
        const envelope = JSON.parse(request.body!);
        const op = envelope[BridgeWireFields.Key];
        const answers: Record<string, unknown> = {
          "ducts.snapshot.roster": network,
          "ducts.snapshot.walk": network,
          "ducts.tables": { folder: "/ashrae", tables: {}, missing: [], unsupported: {} },
          "project.home.get": binding,
          "revit.context.document-changes": { unchanged: false, verdict: "Unknown" },
        };
        if (!(op in answers)) throw Error(`Unexpected native operation ${op}`);
        return {
          status: 200,
          body: new TextEncoder().encode(
            JSON.stringify({
              requestId: envelope[BridgeWireFields.RequestId],
              key: op,
              verdict: "ok",
              result: answers[op],
            }),
          ),
        };
      }),
  }),
});
const BOUND = { ...revitAnswers.bound, path: FOLDER, set: SET_A };

type Host = ReturnType<ReturnType<typeof shared>["host"]>;
const openModel = (host: Host) =>
  host.run(
    Effect.gen(function* () {
      yield* (yield* RevitFleet).events.pipe(
        Stream.filter(
          (event) => event.type === "roster" && event.roster.documents.some((d) => d.connection),
        ),
        Stream.runHead,
      );
      yield* (yield* RevitRead).native("project.home.get", {
        via: null,
        request: {},
        target: { kind: "document", key, fence },
      });
    }).pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideService(RequestIdentity, identity)),
  );
const pricing = async (host: Host) =>
  ductSystemsCoreReads.pricing.output.parse(
    ok(
      await host.run(
        Effect.flatMap(ReadDoor, (door) =>
          door.value({
            read: ductSystemsCoreReads.pricing.key,
            args: { target: key, system: ["SA"] },
          }),
        ).pipe(Effect.provideService(RequestIdentity, identity)),
      ),
    ).value,
  );
const seen = async (host: Host) => {
  const { decisions, survey } = await pricing(host);
  return {
    problem: decisions.problem?.code ?? null,
    ignored: survey.effective.assumptions[END] !== undefined,
    role: survey.roles[100]?.role,
    survey,
    decisions,
  };
};
const standingOf = (reading: Pick<DecisionsReading, "decisions">, code: string) =>
  reading.decisions.find((row) => JSON.stringify(row.key) === code);
const at = { folder: FOLDER, set: SET_A };
const ignoreEnd = {
  kind: "value" as const,
  key: rulingDecision("assumptions", END),
  label: "Open end",
  value: "ignore",
  why: "Capped in the field.",
};
const role = (value: "fan" | "passive", why: string) => ({
  kind: "value" as const,
  key: rulingDecision("roles", FAN),
  label: "FC-1",
  value,
  why,
});
const roleKey = JSON.stringify(rulingDecision("roles", FAN));

test("A ruling recorded on one computer prices a coworker's duct reading; a disagreement shows both sides until either closes it", async ({
  onTestFinished,
}) => {
  const { host } = shared(onTestFinished);
  const a = host("ana", revit(BOUND));
  const b = host("ben", revit(BOUND));
  a.saw("ana@firm");
  b.saw("ben@firm");
  ok(await openModel(a));
  ok(await openModel(b));
  expect(await seen(b)).toMatchObject({ problem: null, ignored: false, role: "fan" });

  const arrived = b.run(
    Effect.flatMap(ContentStore, (content) =>
      content.changes.pipe(
        Stream.filter((change) => change.relPath.startsWith(`.pe/decisions/${SET_A}`)),
        Stream.runHead,
        Effect.timeout("5 seconds"),
      ),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  ok(await a.record({ ...at, decision: ignoreEnd, saw: [] }));
  const passive = ok(
    await a.record({ ...at, decision: role("passive", "Transfer fan."), saw: [] }),
  );
  expect(Option.isSome(ok(await arrived))).toBe(true);

  const shown = await seen(b);
  expect(shown).toMatchObject({ ignored: true, role: "passive" });
  expect(standingOf(shown.decisions, roleKey)).toMatchObject({
    contested: false,
    inEffect: { decision: { value: "passive", recordedBy: "ana@firm", why: "Transfer fan." } },
  });

  expect(
    await b.record({ ...at, decision: role("fan", "It moves design air."), saw: [] }),
  ).toMatchObject({ _tag: "Failure", failure: { problem: "decision.stale-view" } });
  expect((await seen(b)).role).toBe("passive");

  await b.stop();
  rmSync(b.cachePath, { force: true });
  ok(await openModel(b));
  const rebuilt = await seen(b);
  expect(rebuilt.survey).toEqual(shown.survey);
  expect(rebuilt.decisions).toEqual(shown.decisions);

  if (!passive.recorded) throw Error("unreachable");
  const withdrawn = ok(
    await b.record({
      ...at,
      decision: { kind: "withdrawal", key: role("fan", "").key, label: "FC-1", why: "Asked Ana." },
      saw: [passive.sha256],
    }),
  );
  expect(withdrawn).toMatchObject({ recorded: true, standing: { inEffect: null } });
  expect((await seen(a)).role).toBe("fan");
});

test("Two people who rule before hearing each other both show, and one closes it for both", async ({
  onTestFinished,
}) => {
  const { files, host } = shared(onTestFinished);
  const a = host("ana", revit(BOUND));
  const b = host("ben", revit(BOUND));
  a.saw("ana@firm");
  b.saw("ben@firm");
  ok(await openModel(a));
  ok(await openModel(b));
  ok(await a.record({ ...at, decision: role("passive", "Transfer fan."), saw: [] }));
  const late = join(files(SET_A), "..", "late");
  renameSync(files(SET_A), late);
  ok(await b.record({ ...at, decision: role("fan", "It moves design air."), saw: [] }));
  for (const name of readdirSync(late)) renameSync(join(late, name), join(files(SET_A), name));

  for (const host of [a, b]) {
    const shown = await seen(host);
    expect(shown.role).toBe("fan");
    const standing = standingOf(shown.decisions, roleKey)!;
    expect(standing.contested).toBe(true);
    expect(
      standing.open.map(({ decision }) => [
        decision.recordedBy,
        decision.kind === "value" && decision.value,
      ]),
    ).toEqual([
      ["ben@firm", "fan"],
      ["ana@firm", "passive"],
    ]);
  }
  const { replaces } = standingOf((await seen(b)).decisions, roleKey)!;
  ok(await b.record({ ...at, decision: role("passive", "Ana is right."), saw: replaces }));
  const closed = await seen(a);
  expect(closed.role).toBe("passive");
  expect(standingOf(closed.decisions, roleKey)).toMatchObject({ contested: false });
});

test("A draft left behind after recording prices the same, and an unread folder keeps the last rulings read", async ({
  onTestFinished,
}) => {
  const { drive, host } = shared(onTestFinished);
  const a = host("ana", revit(BOUND));
  a.saw("ana@firm");
  ok(await openModel(a));
  const stage = (doc: Record<string, unknown>, expectedRevision: number) =>
    a.run(
      Effect.gen(function* () {
        const by = yield* writer(identity);
        (yield* WorkRoutes).register("duct-systems", { problems: () => [] });
        return yield* (yield* WorkWrite).put(
          bindWork("duct-systems", key),
          { expectedRevision, doc },
          by,
        );
      }),
    );
  const draft = { edit: { by: "human", value: { kind: "verdict", verdict: "ignore" } } };
  const { revision } = ok(await stage({ assumptions: { [END]: draft } }, 0));
  const drafted = await seen(a);
  expect(drafted.ignored).toBe(true);
  ok(await a.record({ ...at, decision: ignoreEnd, saw: [] }));
  expect((await seen(a)).survey).toEqual(drafted.survey);
  ok(await stage({ assumptions: {} }, revision));
  expect((await seen(a)).survey).toEqual(drafted.survey);

  renameSync(join(drive, "Projects"), join(drive, "Offline"));
  expect(await seen(a)).toMatchObject({ problem: "unreachable", ignored: true });

  const none = host("no-folder", revit(revitAnswers.unbound));
  ok(await openModel(none));
  expect((await seen(none)).problem).toBe("no-folder");
  const moved = host("moved", revit({ ...revitAnswers.movedOrCopy, path: FOLDER, set: SET_A }));
  ok(await openModel(moved));
  expect((await seen(moved)).problem).toBe("unanswered");
});
