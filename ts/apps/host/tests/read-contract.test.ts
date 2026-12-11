import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { expect, expectTypeOf, test } from "vite-plus/test";
import { z } from "zod";
import { ductLossData } from "@pe/ducts-contract/duct-loss-read";
import { contract, native, type ReadHandle } from "@pe/host-contracts/agent/handle";
import { result as ductLoss } from "@pe/ducts-contract/duct-loss-read";
import {
  body,
  bodyOf,
  evaluate,
  nativeRead,
  type InputPort,
  type ReadContext,
} from "@pe/host-internal/reads/evaluator";
import { registeredReads, graphRoute } from "../src/reads/routes.ts";
import { hostDoor, readRegistry } from "../src/command-registry.ts";
import { hostRead } from "@pe/host-contracts/agent/route";
import * as fanContracts from "@pe/fans-contract/contract";
import { product as ducts } from "@pe/ducts-contract/product";
import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { product as fans } from "@pe/fans-contract/product";
import { GUIDE_CALC_READS } from "@pe/fans-contract/calc-read";
import { peRoutes } from "@pe/mcps/product-catalog";
import { roster } from "../../web/src/page/contract.ts";
import { product as roomsProduct } from "@pe/rooms-contract/product";

test("host boot rejects undeclared routes and a reading mounted over an Act", () => {
  expect(() => hostDoor("work.undeclared", "Act")).toThrow("Undeclared host route");
  expect(() => hostDoor("work.apply", "Reading")).toThrow("declares SessionWrite for a Reading");
});

const contracts = [
  ...Object.values(
    import.meta.glob<Record<string, ReadHandle>>("../../web/src/*/contract.ts", { eager: true }),
  ).flatMap((module) => Object.values(module)),
  ...[ducts, ductSystems, fans, roomsProduct].flatMap(({ readings }) =>
    Object.values(readings).map(({ handle }) => handle),
  ),
];
const shape = (schema: z.ZodType) => z.toJSONSchema(schema, { unrepresentable: "any" });
test("every guide calc read resolves through pe-api and the registered host read", () => {
  const apiInput = z.fromJSONSchema(peRoutes["reads.value"].catalog.discovery!.input!);
  for (const read of Object.values(GUIDE_CALC_READS)) {
    const args =
      read === GUIDE_CALC_READS.calc
        ? { target: "C:/guide.rvt", fan: [], calcPath: "" }
        : { target: "C:/guide.rvt", mode: "fan", unitId: 1, portIndex: 0 };
    const raw = { read, args };
    const request = peRoutes["reads.value"].body.parse(apiInput.parse(raw));
    expect(apiInput.safeParse({ ...raw, args: {} }).success, read).toBe(false);
    const definition = registeredReads.reads.get(read);
    expect(definition, read).toBeDefined();
    const bound = graphRoute("reads.value", request);
    expect(bound.name).toBe(read);
    expect(bound.args).toEqual(definition!.input.parse(args));
  }
});
test.each(["ducts.sheet", "fans.sheet", "fans.worksheet"])(
  "retired read %s is refused without an alias",
  (read) => {
    expect(() => graphRoute("reads.value", { read, args: {} })).toThrow(
      `Host read is not registered: ${read}`,
    );
  },
);
const port = (take: InputPort["take"]): InputPort => ({
  evaluation: "test",
  origin: { kind: "fixture", name: "test" },
  take,
  revision: () => 0,
});

test("the browser door binds the target in the host contract's shape", () => {
  // Mutant: always forward ExecutionTarget, including to a contract that takes a DocumentKey.
  const ref = fixtureDocumentKey("s/d");
  const fans = hostRead(fanContracts.calc);
  expect(fans.input.parse({ fan: [], calcPath: "" })).not.toHaveProperty("target");
  expect(fans.request?.({ fan: [], calcPath: "" }, { kind: "document", key: ref })).toMatchObject({
    args: { target: ref },
  });
  const pages = hostRead(roster);
  expect(pages.request?.(pages.input.parse({}), { kind: "document", key: ref })).toMatchObject({
    args: { target: { kind: "document", key: ref } },
  });
});

test("declared reads are served by the host with their original schemas", () => {
  const handles = [...new Set(contracts)];
  for (const { readings } of [ductSystems, fans, roomsProduct])
    for (const { handle } of Object.values(readings))
      expect(registeredReads.reads.get(handle.key)?.contract, handle.key).toBe(handle);
  // Mutant: register read(name, ...) with copied schemas instead of body(handle, ...).
  for (const h of handles) {
    const served = registeredReads.reads.get(h.key) ?? bodyOf(h);
    expect(served.contract, `${h.key} declaration`).toBe(h);
    expect(shape(h.input), `${h.key} input`).toEqual(shape(served.input));
    expect(shape(h.data), `${h.key} data`).toEqual(shape(served.output));
  }
  const axes = Object.fromEntries(handles.map((h) => [h.key, h.axes]));
  // Joined, not the one hand constant: a read that walks the model no longer says Cheap Metadata.
  expect(axes["fans.calc"]!.cost).toBe(native("ducts.snapshot.walk").axes.cost);
  expect(axes["fans.calc"]!.touches).toEqual(
    expect.arrayContaining([...native("ducts.snapshot.walk").axes.touches]),
  );
});

test("a composition whose uses cannot join throws at host registration", () => {
  const input = z.null(),
    data = z.number();
  const orphan = contract("probe.join.orphan", { input, data, uses: [] });
  const composed = body(
    contract("probe.join.composed", { input, data, uses: [orphan, "ducts.tables"] }),
    (ctx) => ctx.read(orphan, null),
  );
  expect(() => readRegistry([{ reads: { composed } }])).toThrow(
    "Host read probe.join.composed uses 'probe.join.orphan', which has no body on this host",
  );
  body(orphan, () => 1);
  expect(readRegistry([{ reads: { composed } }]).reads.has("probe.join.composed")).toBe(true);
});

test("a keyedBy path that names no row collection refuses when the contract is minted", () => {
  const data = z
    .object({ rows: z.array(z.string()), name: z.string() })
    .and(z.object({ more: z.record(z.string(), z.number()) }));
  expect(
    contract("probe.keyed", {
      input: z.null(),
      data,
      uses: [],
      keyedBy: { rows: { kind: "name" }, more: { kind: "name" } },
    }).keyedBy,
  ).toHaveProperty("more");
  expect(() =>
    contract("probe.keyed.bad", {
      input: z.null(),
      data,
      uses: [],
      keyedBy: { name: { kind: "name" } },
    }),
  ).toThrow("Read 'probe.keyed.bad' keys 'name', which is no row collection in its data");
});

test("ctx.read(native(key)) is the native door: same body, same input, same value", async () => {
  const tables = native("ducts.tables");
  expect(bodyOf(tables)).toBe(nativeRead("ducts.tables"));
  const target = { kind: "host" as const };
  const taken: unknown[] = [];
  const probe = body(
    contract("probe.native", { input: z.null(), data: tables.data, uses: [tables] }),
    (ctx) =>
      ctx.read(tables, { request: { ids: ["CD3-2"] }, target, version: "v0", role: "acquire" }),
  );
  const value = await evaluate(
    probe,
    null,
    port(async (name, args) => {
      taken.push([name, args]);
      return {
        body: { folder: "x", tables: {}, missing: ["CD3-2"], unsupported: {} },
        version: "v1",
      };
    }),
  );
  expect(value.data.version).toBe("v1");
  expect(taken).toEqual([
    [
      "native",
      { key: "ducts.tables", request: { ids: ["CD3-2"] }, target, version: "v0", role: "acquire" },
    ],
  ]);
  // @ts-expect-error the handle's input is the native read's whole input: a bare request has no target
  void ((ctx: ReadContext) => ctx.read(tables, { ids: [] }));
});

// The falsifier: change `data` in `duct-loss/contract.ts` only and both lines below stop compiling.
test("one declaration types the host body and the pane", () => {
  type Data = z.output<typeof ductLossData>;
  // The host body's side: `body()` takes a run that returns the contract's data.
  const hostBody = () => body(ductLoss, (): Data => ({ error: null, result: null }));
  // The pane's side: what it draws is the contract's publication.
  expectTypeOf<z.output<typeof ductLoss.output>["value"]>().toEqualTypeOf<Data>();
  expect(hostBody).toBeTypeOf("function");
  // @ts-expect-error a body that returns another shape does not compile
  void (() => body(ductLoss, () => ({ error: 1, result: null })));
});
