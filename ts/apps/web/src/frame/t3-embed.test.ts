import { describe, expect, test } from "vite-plus/test";
import { documentKeyOf, type ActionAdmission, type ActionReceipt } from "@pe/host-contracts/agent";
import { showInRevit } from "@pe/web-kernel/revit/element-menu";
import { observationOf } from "@pe/web-kernel/revit/observation";
import { fromEmbed, resolveSelectAct } from "./t3-embed";

const DOC_A = documentKeyOf("project:file:c:/models/a.rvt");
const DOC_B = documentKeyOf("project:file:c:/models/b.rvt");
const FENCE_A = { incarnationId: "inc-a", openId: "open-a", keyEpoch: 1 };
const FENCE_B = { incarnationId: "inc-b", openId: "open-b", keyEpoch: 2 };

describe("pe:select-element embed contract and live showInRevit flow", () => {
  test("fromEmbed accepts pe:select-element with optional target and uniqueId and rejects invalid payloads", () => {
    expect(fromEmbed.safeParse({ type: "pe:select-element", elementId: 42 }).success).toBe(true);
    expect(
      fromEmbed.safeParse({
        type: "pe:select-element",
        elementId: 42,
        target: DOC_A,
        uniqueId: "uid-42",
      }).success,
    ).toBe(true);
    expect(fromEmbed.safeParse({ type: "pe:select-element", elementId: 0 }).success).toBe(false);
    expect(fromEmbed.safeParse({ type: "pe:select-element", elementId: 1.5 }).success).toBe(false);
    expect(
      fromEmbed.safeParse({ type: "pe:select-element", elementId: 42, extra: true }).success,
    ).toBe(false);
  });

  test("resolveSelectAct honors explicit target, then active context act, then single front document", () => {
    const docs = [
      { key: DOC_A, fence: FENCE_A, title: "A", family: false, front: false, session: "s1" },
      { key: DOC_B, fence: FENCE_B, title: "B", family: false, front: true, session: "s1" },
    ];
    const documents = {
      all: docs,
      opening: (key: string | null) => {
        const found = docs.find((d) => d.key === key);
        return found
          ? { kind: "bound" as const, document: found, act: { key: found.key, fence: found.fence } }
          : { kind: "closed" as const };
      },
    } as Parameters<typeof resolveSelectAct>[0];

    expect(resolveSelectAct(documents, { key: DOC_A, fence: FENCE_A }, DOC_B)).toEqual({
      key: DOC_B,
      fence: FENCE_B,
    });
    expect(resolveSelectAct(documents, { key: DOC_A, fence: FENCE_A }, undefined)).toEqual({
      key: DOC_A,
      fence: FENCE_A,
    });
    expect(resolveSelectAct(documents, null, undefined)).toEqual({
      key: DOC_B,
      fence: FENCE_B,
    });
  });

  test("observationOf with live ranOn.document enables Select and Section Box via showInRevit", async () => {
    const scope = observationOf({
      document: DOC_A,
      ranOn: { kind: "live", capturing: false, document: { key: DOC_A, fence: FENCE_A } },
      stale: false,
    });
    expect(scope).toEqual({
      document: DOC_A,
      source: "native",
      act: { key: DOC_A, fence: FENCE_A },
    });

    const submitted: ActionAdmission[] = [];
    const submit = async (admission: ActionAdmission): Promise<ActionReceipt> => {
      submitted.push(admission);
      return {
        id: admission.id,
        key: admission.key,
        target: admission.target,
        input: admission.input,
        state: "succeeded",
        result: {
          shown: [101],
          missing: [],
          viewId: 10,
          viewName: "{3D}",
          note: "Selected 1.",
          boxed: [],
          hiddenElementIds: [],
          identityVerified: [101],
          issues: [],
          lens: { basis: "UserView", viewId: 10 },
          hidden: [],
        },
      } as unknown as ActionReceipt;
    };

    const selectResult = await showInRevit(
      { ids: [], refs: [{ kind: "Element", elementId: 101, uniqueId: "uid-101" }], scope },
      true,
      submit,
    );
    const boxResult = await showInRevit(
      { ids: [], refs: [{ kind: "Element", elementId: 101, uniqueId: "uid-101" }], scope },
      false,
      submit,
    );

    expect(selectResult.kind).toBe("action");
    expect(boxResult.kind).toBe("action");
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).toMatchObject({
      key: "revit.context.show-elements",
      target: { kind: "document", key: DOC_A, fence: FENCE_A },
      input: { elementIds: [101], selectOnly: true, expectedUniqueIds: { "101": "uid-101" } },
    });
    expect(submitted[1]).toMatchObject({
      key: "revit.context.show-elements",
      target: { kind: "document", key: DOC_A, fence: FENCE_A },
      input: { elementIds: [101], selectOnly: false, expectedUniqueIds: { "101": "uid-101" } },
    });
  });
});
