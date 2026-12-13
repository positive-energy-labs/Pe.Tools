import { NodeHttpClient, NodeServices } from "@effect/platform-node";
import { bindWork, type Claim } from "@pe/host-contracts/agent";
import type { RevitDetailParameterValues } from "@pe/host-contracts/generated";
import {
  ActionJournal,
  Refused,
  RequestIdentity,
  RevitFleet,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  type Command,
} from "@pe/host-core";
import { bindingStep, CommandRejected, type CommandContext } from "@pe/host-internal/product";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Layer } from "effect";
import { expect } from "vite-plus/test";
import { z } from "zod";
import {
  admission,
  asWrite,
  bootHost,
  DOC,
  fence,
  human,
  journalRows,
  SESSION,
} from "../../../packages/host-core/tests/journal-harness.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { sheetExecutors } from "../src/slots/sheet.ts";
import { workWriteBoundary } from "../src/work-write-boundary.ts";
import { effectTest, settle } from "./effect-test.ts";

type Target = RevitDetailParameterValues.Res.ParameterTarget;
const guid = "e370d960-697e-4489-92ea-4f07d558167f";
const target = (parameterId: number, sharedGuid?: string): Target => ({
  uniqueId: "fan-1",
  elementId: 15,
  parameterId,
  sharedGuid,
  storageType: "Integer",
  isReadOnly: false,
  hasValue: true,
  rawValue: "1",
});

/** Exercise both production sheet bindings and the seal against the journal's SQLite and wire. */
const sheetHost = Effect.gen(function* () {
  const host = yield* bootHost("sheet-claims");
  const journal = Context.get(host.ctx, ActionJournal);
  const fleet = Context.get(host.ctx, RevitFleet);
  const marks = Context.get(
    yield* Layer.build(HostDocumentMarks.layer.pipe(Layer.provide(Layer.succeedContext(host.ctx)))),
    HostDocumentMarks,
  );
  const key = bindWork("parameter-sheet", DOC);
  const workspace = new RouteWorkspace({
    workRead: Context.get(host.ctx, WorkRead),
    workWrite: Context.get(host.ctx, WorkWrite),
    workRoutes: Context.get(host.ctx, WorkRoutes),
    run: settle,
    registrations: [
      {
        spec: {
          route: key.route,
          title: "Parameter sheet",
          description: "Staged fan parameters",
          scopeKind: "document",
          schema: z.object({ values: z.record(z.string(), z.number()) }),
        },
        sheet: {
          bindings: {
            values: {
              home: { at: "parameter", parameter: "Flow" },
              domain: { kind: "number" },
              per: "subject",
            },
          },
        },
      },
    ],
  });
  const { revision } = yield* asWrite(
    host,
    human,
  )((by) =>
    Context.get(host.ctx, WorkWrite).put(
      key,
      // Two sheet keys resolve to the same native element and must claim its parameter once.
      { doc: { values: { "fan-1": 2, "UniqueId:fan-1": 2 } }, expectedRevision: 0 },
      by,
    ),
  );
  const work = { key, revision };
  const deps = { workspace, marks };
  const sheets = sheetExecutors(fleet, deps);
  const execute = (id: string, name: "sheet.plan" | "sheet.apply", before: Target[]) =>
    asWrite(
      host,
      human,
    )((by) => {
      const executor = workWriteBoundary(
        sheets[name]!,
        fleet,
        deps,
        undefined,
        name === "sheet.plan",
      );
      const action = admission(id, name, { work });
      // Answer each existing native preparation read on the harness wire. Binding must send none.
      const answerRead = () =>
        host.beforeSend.set(
          "revit.detail.parameter-values",
          Effect.gen(function* () {
            const read = yield* host.controls.revit.holdOp(host.sent.at(-1)!);
            yield* read.release({
              result: { results: before.map((current, index) => ({ index, current, ok: true })) },
            });
          }),
        );
      const command: Command<typeof action.input, { ctx: CommandContext; value: unknown }> = {
        key: name,
        bind: () =>
          Effect.gen(function* () {
            const receipts = (yield* journal.read({})).toReversed();
            const ctx: CommandContext = {
              caller: by.caller,
              admission: action,
              act: () => ({ key: DOC, fence }),
              basis: null,
              consumed: [],
              read: { receipts: (id) => receipts.filter((r) => !id || r.id === id) },
              selectWork: async (spec, handle) =>
                spec.schema.parse((await workspace.view(handle.key, spec.route))!.doc),
              work: {
                read: workspace.read.bind(workspace),
                view: workspace.view.bind(workspace),
                start: (key, seed) => workspace.start(key, seed, by, id),
                write: (key, route, input) => workspace.write(key, route, by, input),
                publish: (key, route, patches, rev) =>
                  workspace.publish(key, route, by, patches, rev, id),
              },
              clock: { now: () => new Date(0).toISOString() },
              ids: { mint: () => crypto.randomUUID() },
            };
            const sent = host.sent.length;
            const bound = yield* Effect.tryPromise({
              try: () => executor.bind(ctx),
              catch: (e) =>
                e instanceof CommandRejected
                  ? new Refused({
                      problem: e.refusal.kind === "domain" ? e.refusal.code : "domain.refused",
                      status: e.status,
                      message: e.message,
                    })
                  : new Refused({ problem: "domain.refused", status: 409, message: String(e) }),
            });
            expect(host.sent).toHaveLength(sent);
            if (bound.preflight) {
              answerRead();
              yield* bindingStep(() => bound.preflight!()).pipe(Effect.orDie);
            }
            answerRead();
            const value = yield* bindingStep(() => bound.prepare!()).pipe(Effect.orDie);
            return {
              prepared: { ctx, value },
              target: action.target,
              claims: bound.claims ?? [],
              consumes: bound.consumes ?? [],
              footprint: bound.effects,
            };
          }),
        run: ({ ctx, value }, runner) =>
          executor
            .run(ctx, {
              prepared: value,
              recorded: () => undefined,
              effect: () => Effect.die("Unexpected sheet effect"),
              publishWork: () => Effect.die("Unexpected publication"),
              step: <A>(_kind: string, key: string, body: unknown) =>
                runner
                  .native({ sessionId: SESSION, target: ctx.act(), key, body, requestId: id })
                  .pipe(
                    Effect.map((reply) =>
                      reply.outcome.kind === "succeeded"
                        ? (reply.outcome.result as A)
                        : (undefined as A),
                    ),
                  ),
            })
            .pipe(
              Effect.provideService(RequestIdentity, by),
              Effect.provide(Layer.merge(NodeServices.layer, NodeHttpClient.layerUndici)),
              Effect.orDie,
              Effect.map((result) => ({ result })),
            ),
      };
      return journal.execute(command, action.input, by, { id });
    });
  return { host, journal, execute };
});

for (const [current, parameterKey] of [
  [target(101, guid.toUpperCase()), { kind: "shared", guid }],
  [target(-1001203), { kind: "builtin", id: -1001203 }],
  [target(101), { kind: "definition", id: 101 }],
] as const) {
  effectTest(
    `sheet.apply excludes only the planned ${parameterKey.kind} target until settlement`,
    () =>
      Effect.gen(function* () {
        const { host, journal, execute } = yield* sheetHost;
        const claim: Claim = {
          kind: "parameter-target",
          documentKey: DOC,
          ownerUniqueId: "fan-1",
          parameterKey,
        };
        const plan = (id: string, row: Target) => execute(id, "sheet.plan", [row, row]);
        const apply = (id: string, row: Target) => execute(id, "sheet.apply", [row, row]);
        expect((yield* plan("plan-a", current)).state).toBe("succeeded");
        host.beforeSend.set(
          "revit.apply.parameter-values",
          Effect.sync(() =>
            host.controls.revit.failNextExchange(SESSION, "uncertain", { admitBeforeFail: true }),
          ),
        );
        expect(yield* apply("holder", current)).toMatchObject({
          state: "unknown",
          consumes: [
            {
              kind: "document-mark",
              probe: { key: DOC },
              expected: Context.get(host.ctx, RevitFleet).documentEpoch(DOC),
            },
          ],
          claims: [claim, { kind: "receipt", id: "plan-a" }],
        });
        const alias = current.sharedGuid ? target(202, guid) : current;
        yield* plan("plan-b", alias);
        const rows = yield* journalRows(host);
        expect(yield* Effect.flip(apply("blocked", alias))).toMatchObject({
          status: 409,
          problem: "action.claimed",
          evidence: { kind: "claimed", by: "holder", claim },
        });
        expect(yield* journalRows(host)).toEqual(rows);
        expect(host.sent).not.toContain("blocked");
        const other = target(303);
        yield* plan("plan-c", other);
        expect((yield* apply("neighbor", other)).state).toBe("succeeded");
        yield* journal.reconcile();
        expect((yield* journal.wait("holder")).state).toBe("succeeded");
        yield* plan("plan-d", alias);
        expect((yield* apply("released", alias)).state).toBe("succeeded");
      }),
  );
}

effectTest(
  "sheet.apply fails closed on invalid target identities without dispatching unclaimed edits",
  () =>
    Effect.gen(function* () {
      const { host, execute } = yield* sheetHost;
      for (const [index, invalid] of [
        { ...target(22), uniqueId: null },
        { ...target(22), uniqueId: " " },
        { ...target(22), uniqueId: "15" },
        target(0),
        target(-2147483649),
        target(Number.MAX_SAFE_INTEGER + 1),
      ].entries()) {
        const rows = [invalid, target(19)];
        const id = `plan-${index}`;
        yield* execute(id, "sheet.plan", rows);
        const sentBefore = host.sent.length;
        const outcome = yield* Effect.flip(execute(`apply-${index}`, "sheet.apply", rows));
        expect(outcome).toMatchObject({ problem: "preview.stale", status: 409 });
        expect(host.sent).toHaveLength(sentBefore);
      }
    }),
);
