// @vitest-environment jsdom
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { pageChoiceSchema, type PageTargetReading } from "@pe/agent-contracts";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";

vi.mock("#/host/resource-state", () => ({
  useInventory: () => ({ state: "absent" }),
  previousOf: () => undefined,
  inventoryOf: () => [],
}));

import { BindPicker } from "./bind-picker";

afterEach(cleanup);

test.each(["Chadds_detached.rvt", null])(
  "a detached inventory row (%s) can be picked by its key",
  (address) => {
    const onBind = vi.fn();
    const ref = fixtureDocumentKey("S/detached");
    const screen = render(
      <BindPicker
        slug="pdrop--tour"
        back="/bind"
        reading={null}
        documents={[{ title: "Chadds detached", address, key: ref, revit: "Revit 2025" }]}
        outcome={null}
        onBind={onBind}
      />,
    );
    fireEvent.click(screen.getByText("Chadds detached"));
    expect(onBind).toHaveBeenCalledOnce();
    expect(pageChoiceSchema.parse(onBind.mock.calls[0]![0])).toEqual({
      kind: "pinned",
      key: ref,
    });
  },
);

const MODEL = "C:\\Jobs\\Project A MEP.rvt";
const reading: PageTargetReading = {
  page: "page:@pdrop/pages/tour",
  slot: "default",
  binding: { kind: "none" },
  resolution: { kind: "choose", reason: "ambiguous" },
  document: null,
  write: {
    kind: "read",
    refusal: {
      code: "page.unbound",
      door: "/pages/pdrop--tour/act",
      reason: "Refused at /pages/pdrop--tour/act: this Page has no target.",
    },
  },
};
test("the picker shows what the host resolved and binds a document", () => {
  const onBind = vi.fn();
  const screen = render(
    <BindPicker
      back="/bind?view=true"
      slug="pdrop--tour"
      reading={reading}
      documents={[
        {
          title: "Project A MEP",
          address: MODEL,
          revit: "Revit 2025 · pid 10",
          key: fixtureDocumentKey("S/A"),
        },
        {
          title: "Project1",
          address: null,
          revit: "Revit 2025 · pid 10",
          key: fixtureDocumentKey("S/B"),
        },
      ]}
      outcome={null}
      onBind={onBind}
    />,
  );
  expect(screen.getByText("Bind page:@pdrop/pages/tour")).toBeTruthy();
  // Two Revits and no binding: the picker says choose, never a document.
  expect(screen.getByText("choose: ambiguous")).toBeTruthy();
  fireEvent.click(screen.getAllByText("Project A MEP").at(-1)!);
  expect(onBind).toHaveBeenLastCalledWith({
    kind: "pinned",
    key: fixtureDocumentKey("S/A"),
  });
  // An unsaved document still has an exact lifetime to pin.
  fireEvent.click(screen.getByText("Project1"));
  expect(onBind).toHaveBeenLastCalledWith({
    kind: "pinned",
    key: fixtureDocumentKey("S/B"),
  });
});
