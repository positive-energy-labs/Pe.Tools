import { expect, test, vi } from "vite-plus/test";
import { Effect } from "effect";
import { stateTree } from "@pe/host-contracts/service-identity";
import { PictureCaptures } from "../src/captures-route.ts";
import { projectNativeOutput } from "../src/native-output.ts";
import { effectTest } from "./effect-test.ts";
import { nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { nativeOutputAssets, nativeOutputSchema } from "@pe/agent-contracts/native-output-read";
import { callPolicies } from "../../../packages/agent-contracts/src/call-policy.ts";
import { nativeRead } from "@pe/host-internal/read-graph";

const keys = ["revit.context.view-image"] as const;
// Deliberately synthetic: this proves the wire boundary, never model visibility.
const image = {
  view: { kind: "View", documentKey: "doc", elementId: 1, uniqueId: "view", label: "Plan" },
  filePath: "C:/test.png",
  byteSize: 1,
  width: 100,
  height: 100,
  lens: { basis: "UserView", viewId: 1 },
  hidden: [{ what: "Links", count: 2, why: "NotEvaluated" }],
  marks: [],
  refused: false,
  notDrawn: [],
};
const capture = {
  id: "test",
  sha: "a".repeat(64),
  at: "2026-11-13T00:00:00.000Z",
  origin: "human",
  document: {},
  view: {},
  focus: null,
  registration: null,
  marks: [],
  byteSize: 1,
  url: `/captures/${"a".repeat(64)}.png`,
};

// Mutant: restore the SessionWrite focus twin and the catalog names it, so the read door has a write beside it.
test("the read door admits view capture, focused or not, and no focus twin exists", () => {
  expect(() => nativeRead(keys[0])).not.toThrow();
  expect(() => nativeRead("revit.context.view-image.focus" as never)).toThrow();
});

test.each(keys)("%s keeps category disclosure at raw and projected output boundaries", (key) => {
  expect(callPolicies[key]?.capture).toBe(true);
  expect(nativeResponseSchema(key).parse(image)).toMatchObject({
    lens: image.lens,
    hidden: image.hidden,
  });
  const { filePath: _, ...body } = image;
  const projected = { ...body, capture, imageUrl: capture.url };
  expect(nativeOutputSchema(key).parse(projected)).toMatchObject({
    lens: image.lens,
    hidden: image.hidden,
  });
  for (const field of ["lens", "hidden", "marks"] as const) {
    const missing = { ...image };
    delete (missing as Partial<typeof image>)[field];
    expect(nativeResponseSchema(key).safeParse(missing).success, field).toBe(false);
    const dropped = { ...projected };
    delete (dropped as Partial<typeof projected>)[field];
    expect(nativeOutputSchema(key).safeParse(dropped).success, field).toBe(false);
  }
});

effectTest("a typed view refusal survives both real asset projections", () =>
  Effect.gen(function* () {
    const key = keys[0];
    const notDrawn = [{ elementId: 7, reasons: ["PhaseHidden", "OutsideSectionBox"] }];
    const raw = {
      ...image,
      refused: true,
      notDrawn,
      filePath: null,
      byteSize: 0,
      width: 0,
      height: 0,
    };
    const pictures = new PictureCaptures(
      stateTree(process.env.PE_TEST_HOME_ROOT!).directory("unused"),
      1024,
      () => 1,
    );
    const keep = vi.spyOn(pictures, "keep");
    const project = (value: unknown) =>
      projectNativeOutput(pictures, key, value, {}, {}, { kind: "human", via: "local" });

    const first = yield* project(raw);
    expect(first).toMatchObject({ refused: true, notDrawn, capture: null, imageUrl: null });
    expect(first).not.toHaveProperty("filePath");
    const second = yield* project(JSON.parse(JSON.stringify(first)));
    expect(second).toEqual(first);
    expect(nativeOutputAssets(key, second)).toEqual([]);

    const refusal = nativeOutputSchema(key).parse(second);
    for (const malformed of [
      { ...refusal, refused: false },
      { ...refusal, imageUrl: capture.url },
    ]) {
      const failure = yield* Effect.flip(project(malformed));
      expect(failure).toMatchObject({ status: 502, problem: "native.asset" });
    }
    expect(keep).not.toHaveBeenCalled();
  }),
);
