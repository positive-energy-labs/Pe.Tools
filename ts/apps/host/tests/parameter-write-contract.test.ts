import {
  bindFile,
  canonicalTargetKey,
  parameterValuesDocSchema,
  parameterValuesWork,
} from "@pe/host-contracts/agent";
import type { RevitApplyParameterValues } from "@pe/host-contracts/generated";
import {
  consumedWorkSubset,
  defineCommand,
  Refused,
  workAuthor,
  WorkRead,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { Context, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vite-plus/test";
import { bootHost, DOC_FENCE, DOC_KEY, jsonReply, SESSION_ID } from "./action-host.ts";
import { sheetExecutors } from "../src/slots/sheet.ts";
import { settle } from "./effect-test.ts";

import { lossyTransport } from "./late-reply.ts";
import { latestWritten } from "@pe/host-contracts/put-back";
import { writtenCells } from "@pe/host-internal/put-back";

type Request = RevitApplyParameterValues.Req.Request;
const targetOf = (stableTargetId: string) =>
  ({
    ownerKind: "element-type",
    stableTargetId,
    parameterId: 901,
    scope: "type",
  }) as const;
const targetKey = (id: string) => canonicalTargetKey(targetOf(id));
const key = parameterValuesWork(DOC_KEY);
const identity = {
  requestId: randomUUID(),
  caller: { kind: "human", via: "local" },
  readOnly: false,
} as const;

async function open(loss?: ReturnType<typeof lossyTransport>, isolatedRoot?: string) {
  const calls: Request[] = [];
  const wet: Request[] = [];
  const model = {
    documentKey: String(DOC_KEY),
    raw: "500",
    placed: ["fan-1", "fan-2"],
    onWrite: async () => {},
  };
  const host = await bootHost({
    isolatedRoot,
    exchange: (loss?.wrap ?? ((base) => base))((_, req) => {
      const { requestId, key, body, target } = JSON.parse(req.body || "{}");
      const dryRun = key === "revit.detail.parameter-values";
      const request: Request = body;
      calls.push(request);
      if (!dryRun) wet.push(request);
      const results = request.edits.map(({ uniqueId, value, clear }, index) => {
        const current = {
          documentKey: model.documentKey,
          elementId: 101 + index,
          uniqueId,
          parameterId: 901,
          scope: "type",
          parameterName: "Flow",
          storageType: "Double",
          isReadOnly: false,
          hasValue: true,
          rawValue: model.raw,
        };
        if (dryRun || uniqueId === "unread") return { index, ok: true, current };
        if (uniqueId === "locked") return { index, ok: false, error: "Locked", current };
        return {
          index,
          ok: true,
          current,
          kept: { ...current, hasValue: !clear, rawValue: value ?? null },
        };
      });
      const reply = jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        result: {
          documentKey: model.documentKey,
          dryRun,
          applied: dryRun ? 0 : results.filter((r) => r.ok).length,
          results,
          types: [
            {
              uniqueId: "a",
              name: "EF-1",
              affectedCount: model.placed.length,
              placedUniqueIds: model.placed,
            },
          ],
        },
      });
      return dryRun ? reply : Effect.promise(model.onWrite).pipe(Effect.as(reply));
    }),
  });
  if (!loss) onTestFinished(() => host.close());
  const by = await settle(writer(identity).pipe(Effect.provideContext(host.services)));
  const read = () =>
    settle(Context.get(host.services, WorkRead).get(key).pipe(Effect.provide(FeedDepsNoopLayer)));
  const staged = async () => parameterValuesDocSchema.parse((await read()).doc).targets;
  async function stage(values: Record<string, string | null>) {
    const { revision } = await read();
    const { revision: next } = await settle(
      Context.get(host.services, WorkWrite).put(
        key,
        {
          expectedRevision: revision,
          patches: Object.entries(values).map(([id, value]) => ({
            path: ["targets", targetKey(id)],
            value: {
              target: targetOf(id),
              name: "Flow",
              edit: {
                by: "human",
                ...(value === null ? { delete: true } : { value: { value, unit: "CFM" } }),
              },
            },
          })),
        },
        by,
      ),
    );
    return next;
  }
  async function run(
    command: "sheet.plan" | "sheet.apply",
    revision: number,
    ids?: string[],
    previewRef?: string,
  ) {
    const id = randomUUID();
    const res = await host.inProc.fetch({ ...identity, requestId: id })("/actions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        key: command,
        target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
        input: { work: { key, revision }, targets: ids?.map(targetKey), previewRef },
      }),
    });
    if (res.status !== 202) throw Error(await res.text());
    return settle(host.journal.wait(id));
  }
  return { stage, staged, run, calls, wet, model, host, by };
}

test("a reviewed subset survives an unrelated edit in the same Work and writes only the resolved type", async () => {
  const h = await open();
  const revision = await h.stage({ a: "450", b: "600" });
  const plan = await h.run("sheet.plan", revision, ["a"]);
  expect(plan).toMatchObject({
    state: "succeeded",
    result: { types: [{ affectedCount: 2 }], evidence: { types: [{ affectedCount: 2 }] } },
  });
  expect(plan.consumes.find((item) => item.kind === "work")?.expected).toEqual({
    targets: {
      [targetKey("a")]: {
        target: targetOf("a"),
        name: "Flow",
        edit: { by: "human", value: { value: "450", unit: "CFM" } },
      },
    },
  });
  await expect(h.run("sheet.apply", revision, ["b"], plan.id)).rejects.toThrow(
    "input.targets must name each staged target of route:parameter-values once",
  );
  await h.stage({ b: "750" });
  const applied = await h.run("sheet.apply", revision, ["a"], plan.id);
  expect(applied).toMatchObject({
    state: "succeeded",
    retirements: [{ paths: [["targets", targetKey("a"), "edit"]] }],
  });
  expect(h.calls).toHaveLength(3);
  for (const request of h.calls) {
    expect(request.expectedDocumentKey).toBe(DOC_KEY);
    expect(request.edits).toHaveLength(1);
    expect(request.edits[0]).toMatchObject({
      uniqueId: "a",
      parameterId: 901,
      value: "450",
      unit: "CFM",
    });
  }
  expect(h.wet[0]?.edits[0]).toMatchObject({ elementId: 101, expected: { rawValue: "500" } });
  const after = await h.staged();
  expect(after[targetKey("a")]?.edit).toBeUndefined();
  expect(after[targetKey("b")]?.edit?.value).toEqual({ value: "750", unit: "CFM" });
});

test("changed value, reach, wrong document or document mark each prevent dispatch", async () => {
  const h = await open();
  const rev = await h.stage({ a: "450" });
  const ids = ["a"];
  const plan = await h.run("sheet.plan", rev, ids);
  h.model.raw = "501";
  await expect(h.run("sheet.apply", rev, ids, plan.id)).rejects.toThrow("Plan changed");
  h.model.raw = "500";
  h.model.placed.push("fan-3");
  await expect(h.run("sheet.apply", rev, ids, plan.id)).rejects.toThrow("Plan changed");
  h.model.placed.pop();
  h.model.documentKey = "other-project";
  await expect(h.run("sheet.apply", rev, ids, plan.id)).rejects.toThrow("selected document");
  h.model.documentKey = DOC_KEY;
  await h.host.emitDocumentChanged(2);
  await expect(h.run("sheet.apply", rev, ids, plan.id)).rejects.toThrow("changed from revision");
  expect(h.wet).toHaveLength(0);
});

test("a changed draft invalidates its plan even when restored to the same value", async () => {
  const h = await open();
  const rev = await h.stage({ a: "450" });
  const ids = ["a"];
  const plan = await h.run("sheet.plan", rev, ids);
  const changed = await h.stage({ a: "475" });
  await expect(h.run("sheet.apply", changed, ids, plan.id)).rejects.toThrow(
    "reviewed cell changed",
  );
  const restored = await h.stage({ a: "450" });
  await expect(h.run("sheet.apply", restored, ids, plan.id)).rejects.toThrow(
    "reviewed cell changed",
  );
  expect(h.wet).toHaveLength(0);
});

test("only confirmed cells retire, leaving failed, unread and concurrently replaced drafts staged", async () => {
  const h = await open();
  const rev = await h.stage({ a: null, locked: "440", unread: "430", newer: "420" });
  const ids = ["a", "locked", "unread", "newer"];
  const plan = await h.run("sheet.plan", rev, ids);
  h.model.onWrite = async () => {
    await h.stage({ newer: "410" });
  };
  const applied = await h.run("sheet.apply", rev, ids, plan.id);
  expect(applied).toMatchObject({
    state: "succeeded",
    retirements: [{ paths: [["targets", targetKey("a"), "edit"]] }],
  });
  expect(applied.targets?.map((t) => t.state)).toEqual([
    "committed",
    "refused",
    "unknown",
    "committed",
  ]);
  expect(applied.retirements).toMatchObject([
    { changed: [["targets", targetKey("newer"), "edit"]] },
  ]);
  expect(h.wet[0]?.edits[0]).toMatchObject({ clear: true });
  expect(h.wet[0]?.edits[0]).not.toHaveProperty("value");
  const after = await h.staged();
  expect(after[targetKey("a")]?.edit).toBeUndefined();
  for (const [id, value] of Object.entries({ locked: "440", unread: "430", newer: "410" }))
    expect(after[targetKey(id)]?.edit?.value).toMatchObject({ value });
});

test("late sheet.apply proof after restart distinguishes refusals, unread values and a newer draft", async () => {
  const loss = lossyTransport("revit.apply.parameter-values");
  let h = await open(loss);
  try {
    const revision = await h.stage({ a: "450", locked: "440", unread: "430", newer: "420" });
    const ids = ["a", "locked", "unread", "newer"];
    const plan = await h.run("sheet.plan", revision, ids);
    const apply = await h.run("sheet.apply", revision, ids, plan.id);
    expect(apply.state).toBe("unknown");
    expect(apply.targets?.map((t) => t.state)).toEqual(ids.map(() => "unknown"));
    await h.stage({ newer: "410" });
    const root = h.host.isolatedRoot;
    await h.host.close();
    h = await open(loss, root);
    loss.prove();
    await settle(h.host.journal.reconcile());
    const rows = await settle(h.host.journal.read({ id: apply.id }));
    expect(rows[0]).toMatchObject({
      state: "succeeded",
      steps: [{ state: "succeeded" }],
      retirements: [
        {
          paths: [["targets", targetKey("a"), "edit"]],
          changed: [["targets", targetKey("newer"), "edit"]],
        },
      ],
    });
    expect(rows[0]?.targets?.map((t) => t.state)).toEqual([
      "committed",
      "refused",
      "unknown",
      "committed",
    ]);
    const staged = await h.staged();
    expect(staged[targetKey("a")]?.edit).toBeUndefined();
    for (const [id, value] of Object.entries({ locked: "440", unread: "430", newer: "410" }))
      expect(staged[targetKey(id)]?.edit?.value).toMatchObject({ value });
    expect(
      latestWritten(rows, writtenCells({ write: "sheet.apply", putBack: "sheet.put-back" })).map(
        (r) => r.value.wrote.uniqueId,
      ),
    ).toEqual(["a", "newer"]);
    expect(h.wet).toHaveLength(0);
  } finally {
    await h.host.close();
  }
});

test.each([false, true])(
  "an incomplete two-Work receipt leaves only the pending setting to undo in SQLite, late=%s",
  async (late) => {
    const loss = late ? lossyTransport("revit.apply.parameter-values") : undefined;
    const { host, by, run, staged } = await open(loss);
    if (loss) onTestFinished(() => host.close());
    const settings = bindFile({ home: "firm", path: "Settings/ducts.json" });
    const reader = Context.get(host.services, WorkRead);
    const writer = Context.get(host.services, WorkWrite);
    const press = "paste";
    const path = ["fields", "/designFriction", "edit"];
    const update = { expectedRevision: 0, press, label: "Paste airflow and friction" };
    const [, file] = await settle(
      writer.putAll(
        [
          {
            key,
            update: {
              ...update,
              doc: {
                targets: {
                  [targetKey("a")]: {
                    target: targetOf("a"),
                    name: "Flow",
                    edit: { value: { value: "450", unit: "CFM" }, by: "human" },
                  },
                },
              },
            },
          },
          {
            key: settings,
            update: { ...update, patches: [{ path, value: { value: 0.12, by: "human" } }] },
          },
        ],
        by,
      ),
    );
    const plan = await run("sheet.plan", 1, ["a"]);
    const sheet = sheetExecutors(host.fleet, {})["sheet.apply"]!;
    const composite = defineCommand(
      { key: sheet.key },
      {
        bind: (input, ctx) =>
          Effect.gen(function* () {
            const bound = yield* sheet.bind(input, ctx);
            const subset = yield* consumedWorkSubset(
              { key: settings, revision: file!.revision },
              file!.doc,
              [path],
              file!.revision,
            );
            return {
              ...bound,
              consumes: [...bound.consumes, subset.consumed],
              retirementCells: [...bound.retirementCells!, ...subset.cells],
            };
          }),
        run: (prepared, step) =>
          Effect.gen(function* () {
            yield* sheet.run(prepared, step);
            return yield* new Refused({
              next: { kind: "again" },
              problem: "settings.write",
              message: "File locked",
              status: 409,
            });
          }),
      },
    );
    let receipt = await settle(
      host.journal
        .execute(composite, { work: { key, revision: 1 }, targets: [targetKey("a")] }, by, {
          target: { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID },
          previewRef: plan.id,
        })
        .pipe(Effect.provide(FeedDepsNoopLayer), Effect.provideContext(host.services)),
    );
    if (loss) {
      expect(receipt.state).toBe("unknown");
      loss.prove();
      await settle(host.journal.reconcile());
      receipt = await settle(host.journal.wait(receipt.id));
    }
    expect(receipt).toMatchObject({
      state: "incomplete",
      retirements: [{ work: key, paths: [["targets", targetKey("a"), "edit"]] }],
    });
    const { undo } = await settle(reader.timeline([key, settings], workAuthor(by.caller)!.key));
    expect(undo).toMatchObject({
      refusal: null,
      plan: [{ key: settings, head: 1, revisions: [1] }],
    });
    await settle(
      writer.undoAll(
        undo!.plan!.map(({ key, head, revisions }) => ({ key, expectedRevision: head, revisions })),
        by,
      ),
    );
    expect((await staged())[targetKey("a")]?.edit).toBeUndefined();
    expect(
      (await settle(reader.get(settings).pipe(Effect.provide(FeedDepsNoopLayer)))).doc,
    ).toMatchObject({ fields: {} });
  },
);

test("sheet writes require explicit targets on both plan and apply", async () => {
  const h = await open();
  const revision = await h.stage({ a: "450", b: "600" });
  const plan = await h.run("sheet.plan", revision, ["a"]);
  for (const ids of [undefined, []]) {
    await expect(h.run("sheet.plan", revision, ids)).rejects.toThrow("sheet.empty");
    await expect(h.run("sheet.plan", revision, ids)).rejects.toThrow(
      "This write names no parameters. Read route:parameter-values and pass the staged ones to write as input.targets.",
    );
    await expect(h.run("sheet.apply", revision, ids, plan.id)).rejects.toThrow("sheet.empty");
  }
  expect(h.wet).toHaveLength(0);
  expect(Object.keys(await h.staged())).toHaveLength(2);
});
