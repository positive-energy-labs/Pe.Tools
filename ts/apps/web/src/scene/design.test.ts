/**
 * The one design owner: a proposed design replaces every observed selector with the alternative
 * alone (an alternative names its own evidence), and a design the address cannot name asks nothing.
 */
import { describe, expect, test } from "vite-plus/test";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { elementIndex } from "@pe/web-kernel/element-index";
import { designAsk, OBSERVED, parseDesign } from "#/scene/design";
import { sceneQuestion } from "#/scene/picture/read";
import { sceneElementKey } from "#/scene/proposed";
import { sceneFocusRequest } from "#/scene/scene-source";

const ID = "c2669046-8208-4158-8702-a6227c1e66b1";
const basis = {
  key: "doc",
  source: "doc",
  fence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
  revision: 9,
};
const question = { kind: "clearance" as const, clearance: { polyline: [] } };

describe("design selection", () => {
  test("only <uuid>:<revision> names a design", () => {
    expect(parseDesign(`${ID}:1`)).toEqual({ kind: "proposed", id: ID, revision: 1 });
    for (const text of [null, "", ID, `${ID}:`, `${ID}:-1`, `${ID}:1:2`, "b:1"])
      expect(parseDesign(text)).toBeNull();
  });

  test("a proposed ask drops observed selectors and keeps its document", () => {
    const observed = { basis, observationId: "a".repeat(64), question };
    expect(designAsk(OBSERVED, observed)).toBe(observed);
    expect(designAsk({ kind: "proposed", id: ID, revision: 1 }, observed)).toEqual({
      alternative: { id: ID, revision: 1 },
      documentKey: "doc",
      question,
    });
    expect(designAsk({ kind: "refused", reason: "both" }, observed)).toBeNull();
  });

  test("the picture's scene question is the alternative's under a proposed design", () => {
    const ask = sceneQuestion(
      "doc" as DocumentKey,
      5,
      sceneFocusRequest([101], false, 10, "meshes"),
      elementIndex([{ elementId: 101, uniqueId: "uid-101" }]),
      null,
      { kind: "proposed", id: ID, revision: 1 },
    );
    expect(ask).toMatchObject({
      kind: "query",
      revision: `${ID}:1`,
      request: { alternative: { id: ID, revision: 1 }, documentKey: "doc" },
    });
  });

  test("an added shape is keyed by its edit, never as an observed element", () => {
    expect(sceneElementKey({ uniqueId: "", proposal: "new-pipe" }, "doc")).toBe(
      "proposal:new-pipe",
    );
    expect(
      sceneElementKey({ uniqueId: "fan", linkInstanceUniqueId: "east", proposal: "m" }, "doc"),
    ).toBe(sceneElementKey({ uniqueId: "fan", linkInstanceUniqueId: "east" }, "doc"));
  });
});
