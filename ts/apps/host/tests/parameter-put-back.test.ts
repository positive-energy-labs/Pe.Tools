import type { RevitApplyParameterValues, ScheduleCellsApply } from "@pe/host-contracts/generated";
import { latestWritten, putBackWords } from "@pe/host-contracts/put-back";
import { defineCommand } from "@pe/host-core";
import { openProductDocument } from "@pe/host-internal/product-command";
import { putBackParameterValues, putBackWrite, writtenCells } from "@pe/host-internal/put-back";
import { product } from "@pe/ducts-contract/product/fans";
import { Effect } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { DOC_KEY } from "./action-host.ts";
import { lossyTransport } from "./late-reply.ts";
import { settle } from "./effect-test.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";

type Edit = RevitApplyParameterValues.Req.ParameterValueEdit;
type Result = RevitApplyParameterValues.Res.ParameterValueEditResult;
type Target = RevitApplyParameterValues.Res.ParameterTarget;
interface Held {
  raw: string | null;
  readonly text?: true;
  readonly clears?: true;
  keeps?: string;
  intervening?: string;
  unread?: true;
}
const APPLY = "revit.apply.parameter-values";
const CELLS = "schedule.cells.apply";
const WRITE = "made-up.write";

function parameterWorld(held: Record<string, Held>) {
  const read = (id: string): Target => {
    const { raw, text } = held[id]!;
    return {
      elementId: 1 + Object.keys(held).indexOf(id),
      uniqueId: id,
      parameterId: 901,
      parameterName: "Made-up value",
      storageType: text ? "String" : "Double",
      isReadOnly: false,
      hasValue: raw !== null,
      rawValue: raw ?? (text ? null : "0"),
      elementLabel: id.toUpperCase(),
      scope: "instance",
      displayValue: raw ?? "unset",
    };
  };
  const write = (edit: Edit, index: number): Result => {
    const id = edit.uniqueId!;
    const cell = held[id]!;
    if (cell.intervening) cell.raw = cell.intervening;
    const current = read(id);
    const canPutBack = current.hasValue || cell.text === true || cell.clears === true;
    const no = (error: string) => ({ index, ok: false, error, current, canPutBack });
    if (edit.expected?.rawValue !== current.rawValue || edit.expected.hasValue !== current.hasValue)
      return no("Expected target evidence is stale");
    if (edit.clear && !cell.clears) return no("cannot be made blank");
    if (!edit.clear && !edit.value && !cell.text) return no("A value is required");
    cell.raw = edit.clear ? null : (cell.keeps ?? edit.value!);
    const kept = cell.unread ? {} : { kept: read(id) };
    return { index, ok: true, parsedRaw: edit.value ?? "", current, canPutBack, ...kept };
  };
  const sent: Edit[][] = [];
  const reach = [{ uniqueId: "mark", name: "Type", affectedCount: 0, placedUniqueIds: [] }];
  const native = {
    "revit.detail.parameter-values": ({
      edits,
      expectedDocumentKey,
    }: RevitApplyParameterValues.Req.Request) => ({
      applied: 0,
      dryRun: true,
      documentKey: expectedDocumentKey,
      types: reach,
      results: edits.map(({ uniqueId }, index) =>
        held[uniqueId!]
          ? { index, ok: true, current: read(uniqueId!) }
          : { index, ok: false, error: "Owner deleted" },
      ),
    }),
    [APPLY]: ({ edits }: { edits: Edit[] }): RevitApplyParameterValues.Res.Response => {
      sent.push(edits);
      const results = edits.map(write);
      return { applied: results.filter(({ ok }) => ok).length, dryRun: false, results };
    },
    [CELLS]: ({ edits }: { edits: Edit[][] }): ScheduleCellsApply.Res.Response => ({
      appliedCells: edits.length,
      appliedParameterWrites: edits.flat().length,
      dryRun: false,
      diagnostics: [],
      results: edits.map((leaves, index) => ({
        index,
        rowNumber: index,
        columnNumber: 0,
        ok: true,
        parameterResults: leaves.map(write),
      })),
    }),
  };
  const editOf = (id: string, value: string): Edit => {
    const expected = read(id);
    return { elementId: 0, uniqueId: id, parameterId: 901, value, rawInternal: true, expected };
  };
  return { native, sent, editOf, reach };
}

let host: Awaited<ReturnType<typeof bootFans>>;
afterEach(() => host.close());

const writing = defineCommand(
  { key: WRITE },
  {
    bind: (steps: readonly { key: string; edits: unknown }[], ctx) =>
      Effect.gen(function* () {
        const { target, act, sessionId } = yield* openProductDocument(ctx.target);
        const prepared = { steps, act, sessionId };
        return { prepared, target, footprint: [], claims: [], consumes: [] };
      }),
    run: ({ steps, act, sessionId }, step) =>
      Effect.gen(function* () {
        for (const { key, edits } of steps)
          yield* step.native({ key, body: { edits }, sessionId, target: act });
        return { result: null };
      }),
  },
);
const cellsOf = writtenCells({ write: WRITE, putBack: "fans.put-back" });
const puttingBack = (key: "fans.plan-put-back" | "fans.put-back") =>
  putBackWrite({
    contract: { key, ...product.tool.commands[key] },
    work: product.work,
    mark: undefined,
    cellsOf,
    ...(key === "fans.put-back" && {
      restore: {
        send: putBackParameterValues("Put back made-up values"),
        settled: () => Effect.void,
      },
    }),
  });

async function boot(held: Record<string, Held>, loss?: ReturnType<typeof lossyTransport>) {
  const world = parameterWorld(held);
  const model = fanWorld(null, {}, world.native);
  const revit = loss ? { ...model, exchange: loss.wrap(model.exchange) } : model;
  host = await bootFans(revit);
  const restart = async () => {
    await host.close();
    host = await bootFans(revit, undefined, host.root);
  };
  const written = async () => {
    const receipts = await settle(host.journal.read({ document: DOC_KEY }));
    return latestWritten(receipts, cellsOf);
  };
  const planBack = async (values: readonly { receipt: string; uniqueId: string }[]) => {
    await host.stage("Put back", [
      {
        path: ["putBack", "edit"],
        value: { value: { values: values.map((value) => ({ ...value, parameterId: 901 })) } },
      },
    ]);
    return host.run(puttingBack("fans.plan-put-back"), await host.workHandle());
  };
  const putBack = async (values: Parameters<typeof planBack>[0]) => {
    const plan = await planBack(values);
    expect(plan.state).toBe("succeeded");
    return host.run(puttingBack("fans.put-back"), {
      ...(await host.workHandle()),
      previewRef: plan.id,
    });
  };
  return { ...world, written, putBack, planBack, restart };
}

test("values written by a schedule cell and by name go back one by one, and only where nobody changed them", async () => {
  const held: Record<string, Held> = {
    mark: { raw: "M-1", text: true },
    note: { raw: null, text: true },
    hidden: { raw: null, clears: true },
    plain: { raw: null },
    drop: { raw: "0.01", keeps: "0.02" },
    lost: { raw: "5" },
  };
  const world = await boot(held);
  const { editOf } = world;
  const first = await host.run(writing, [
    { key: APPLY, edits: [editOf("lost", "6")] },
    {
      key: CELLS,
      edits: [[editOf("mark", "M-2"), editOf("note", "N-2")], [editOf("hidden", "7")]],
    },
    { key: APPLY, edits: [editOf("plain", "8"), editOf("drop", "0.019")] },
  ]);
  expect(first.state).toBe("succeeded");
  expect((await world.written()).map(({ value }) => value.wrote.uniqueId)).toContain("lost");
  held.lost!.unread = true;
  await host.run(writing, [{ key: APPLY, edits: [editOf("lost", "9")] }]);

  const listed = await world.written();
  expect(
    listed.map(({ value: { was, wrote }, stays }) => [
      wrote.uniqueId,
      was.displayValue,
      wrote.rawValue,
      stays ?? null,
    ]),
  ).toEqual([
    ["mark", "M-1", "M-2", null],
    ["note", "unset", "N-2", null],
    ["hidden", "unset", "7", null],
    ["plain", "unset", "8", "was blank; can't be put back"],
    ["drop", "0.01", "0.02", null],
  ]);

  delete held.drop!.keeps;
  held.mark!.intervening = "M-3";
  const before = world.sent.length;
  const named = (uniqueId: string) => ({ receipt: first.id, uniqueId });
  await expect(world.putBack([named("note"), named("plain")])).rejects.toThrow(
    "Made-up value on PLAIN was blank; can't be put back.",
  );
  expect(world.sent).toHaveLength(before);

  const done = await world.putBack(["mark", "note", "hidden", "drop"].map(named));
  expect(done).toMatchObject({ state: "succeeded", retirements: [] });
  expect(done.targets?.map((t) => t.state)).toEqual([
    "refused",
    "committed",
    "committed",
    "committed",
  ]);
  expect((await host.doc()).putBack.edit).toBeDefined();
  expect(world.sent.at(-1)!.map(({ value, clear }) => value ?? { clear })).toEqual([
    "M-1",
    "",
    { clear: true },
    "0.01",
  ]);
  const { values } = (done as any).result.value;
  expect(
    values.map((value: any) => [value.wrote.elementLabel, putBackWords(value, value)]),
  ).toEqual([
    ["MARK", "Not put back. Pe wrote M-2; Revit now has M-3. Nothing was written."],
    ["NOTE", "Put back to unset."],
    ["HIDDEN", "Put back to unset."],
    ["DROP", "Put back to 0.01."],
  ]);
  expect(Object.values(held).map(({ raw }) => raw)).toEqual(["M-3", "", null, "8", "0.01", "9"]);
  expect((await world.written()).map(({ value }) => value.wrote.uniqueId)).toEqual([
    "mark",
    "plain",
  ]);
  delete held.mark!.intervening;
  held.mark!.raw = "M-2";
  expect(await world.putBack([named("mark")])).toMatchObject({
    state: "succeeded",
    retirements: [{ paths: [["putBack", "edit"]] }],
  });
  expect((await host.doc()).putBack.edit).toBeUndefined();
  expect(held.mark!.raw).toBe("M-1");
}, 60_000);

test("a put-back Revit cannot take in one call is refused before anything is sent", async () => {
  const world = await boot({ drop: { raw: "0.01" } });
  const { id } = await host.run(writing, [{ key: APPLY, edits: [world.editOf("drop", "0.02")] }]);
  const many = Array.from({ length: 501 }, () => ({ receipt: id, uniqueId: "drop" }));
  const sent = world.sent.length;
  await expect(world.putBack(many)).rejects.toThrow("Revit takes at most 500 values at once");
  expect(world.sent).toHaveLength(sent);
}, 60_000);

test("put-back reads the live owner and rejects drift, deletion and duplicate selections before writing", async () => {
  const held: Record<string, Held> = { mark: { raw: "a", text: true } };
  const world = await boot(held);
  const { id } = await host.run(writing, [{ key: APPLY, edits: [world.editOf("mark", "b")] }]);
  const ask = { receipt: id, uniqueId: "mark" };
  const plan = await world.planBack([ask]);
  expect(plan).toMatchObject({
    state: "succeeded",
    result: { evidence: { types: world.reach, before: [{ rawValue: "b" }] } },
  });
  await expect(world.planBack([ask, ask])).rejects.toThrow("Choose each parameter once");
  held.mark!.raw = "changed";
  await expect(world.planBack([ask])).rejects.toThrow("The written value changed");
  delete held.mark;
  await expect(world.planBack([ask])).rejects.toThrow("Owner deleted");
  expect(world.sent).toHaveLength(1);
  expect(await world.written()).toHaveLength(1);
});

for (const unread of [false, true])
  test(`recovered parameter put-back retires only with readback, unread=${unread}`, async () => {
    const loss = lossyTransport(APPLY, undefined, 1);
    const mark: Held = { raw: "M-1", text: true };
    const world = await boot({ mark }, loss);
    const first = await host.run(writing, [{ key: APPLY, edits: [world.editOf("mark", "M-2")] }]);
    if (unread) mark.unread = true;
    const back = await world.putBack([{ receipt: first.id, uniqueId: "mark" }]);
    expect(back.state).toBe("unknown");
    await world.restart();
    loss.prove();
    await settle(host.journal.reconcile());
    const receipt = await settle(host.journal.wait(back.id));
    expect(receipt.targets?.map((t) => t.state)).toEqual([unread ? "unknown" : "committed"]);
    expect(Boolean((await host.doc()).putBack.edit)).toBe(unread);
    expect(mark.raw).toBe("M-1");
    expect(world.sent).toHaveLength(2);
    expect(await world.written()).toEqual([]);
  });
