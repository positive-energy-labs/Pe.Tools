// @vitest-environment jsdom
import { RevitTarget, revitTarget } from "@pe/kit/lang/revit-target";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture";
import {
  ElementActionSubmission,
  ElementMenu,
  SelectionBoxButton,
  showInRevit,
} from "@pe/web-kernel/revit/element-menu";
import {
  elementTargetOf,
  prepareElements,
  revitReferences,
  showElementsMessage,
} from "@pe/web-kernel/revit/element-target";

const submit = vi.fn();
const documentRef = fixtureDocumentKey("original-session/original-lifetime");
const act = { key: documentRef, fence: fixtureFence({ openId: "original-lifetime" }) };
const scope = { document: documentRef, source: "native", act } as const;
afterEach(() => {
  cleanup();
  submit.mockReset();
});

test.each([
  null,
  documentRef,
  { document: null, source: "native" },
  ...["fixture", "saved", "dry-run"].map((source) => ({ document: documentRef, source })),
])("missing or non-native observation refuses without admission: %j", async (badScope) => {
  const result = await showInRevit({ ids: [42], scope: badScope as typeof scope }, false, submit);
  expect(result.kind).toBe("refused");
  expect(submit).not.toHaveBeenCalled();
});

test.each(
  [[], [0], [-1], [1.5], [NaN], [Infinity], [Number.MAX_SAFE_INTEGER + 1]].map((ids) => ({ ids })),
)("invalid IDs refuse before admission: %j", async ({ ids }) => {
  expect((await showInRevit({ ids, scope }, true, submit)).kind).toBe("refused");
  expect(submit).not.toHaveBeenCalled();
});

test.each([2, 0])(
  "paired IDs retain exact destination, identity and partial failures with %i hidden categories",
  async (hiddenCategories) => {
    const data = {
      shown: [42],
      missing: [43],
      viewId: 9,
      viewName: "3D",
      note: "Selected 1.",
      boxed: [42],
      hiddenElementIds: [42],
      lens: { basis: "UserView", viewId: 9 },
      hidden: [
        { what: "Links", count: 7, why: "NotEvaluated" },
        { what: "Levels", count: 3, why: "NotEvaluated" },
      ].slice(0, hiddenCategories),
      identityVerified: [42],
      issues: [{ elementId: 44, code: "IdentityMismatch", message: "Captured identity changed." }],
    };
    submit.mockResolvedValue({ id: "action-1", state: "succeeded", result: data });
    const result = await showInRevit(
      {
        ids: [43],
        refs: [
          { kind: "Element", elementId: 42, uniqueId: "captured-42" },
          { elementId: 44, uniqueId: "old-44" },
        ],
        scope,
      },
      false,
      submit,
    );
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      key: "revit.context.show-elements",
      target: { kind: "document", ...act },
      input: {
        elementIds: [43, 42, 44],
        expectedUniqueIds: { 42: "captured-42", 44: "old-44" },
        selectOnly: false,
      },
    });
    expect(result).toMatchObject({ kind: "action", data });
    expect(showElementsMessage(result)).toContain("Captured identity changed.");
    expect(showElementsMessage(result)).toContain("Still hidden in the view: 1 element.");
  },
);

test("kind, linked path and conflicting expected identities refuse", () => {
  for (const refs of [
    [{ kind: "Category", elementId: 1 }],
    [{ kind: "Document", elementId: 1 }],
    [{ kind: "Family", elementId: 1 }],
    [{ elementId: 1, documentKey: "linked-document" }],
    [{ elementId: 1, linkInstanceIds: [2] }],
    [
      { elementId: 1, uniqueId: "a" },
      { elementId: 1, uniqueId: "b" },
    ],
    [{ elementId: null }],
  ])
    expect(prepareElements({ ids: [], refs, scope }, false).kind).toBe("refused");
});

test("native handle document keys must match the displayed observation", () => {
  const refs = [
    { elementId: 42, uniqueId: "captured", documentKey: "project:file:c:/original.rvt" },
  ];
  expect(
    prepareElements(
      {
        ids: [],
        refs,
        scope: { ...scope, document: fixtureDocumentKey("project:file:c:/other.rvt") },
      },
      true,
    ).kind,
  ).toBe("refused");
  expect(
    prepareElements(
      {
        ids: [],
        refs,
        scope: { ...scope, document: fixtureDocumentKey("project:file:c:/original.rvt") },
      },
      true,
    ).kind,
  ).toBe("ready");
});

test("nearest observation boundary prevents parent inheritance, malformed IDs are never filtered away", () => {
  const rendered = render(
    <RevitTarget scope={scope}>
      <RevitTarget scope={null}>
        <button {...revitTarget([42])}>nested</button>
      </RevitTarget>
      <button
        ref={(el) => {
          el?.setAttribute("data-revit-ids", "42,,43");
        }}
      >
        malformed
      </button>
      <button {...revitReferences([{ elementId: 7, uniqueId: "seven" }])}>reference</button>
    </RevitTarget>,
  );
  const nested = elementTargetOf(rendered.getByText("nested"))!;
  expect(nested.scope).toBeNull();
  expect(prepareElements(nested, false).kind).toBe("refused");
  expect(prepareElements(elementTargetOf(rendered.getByText("malformed"))!, false).kind).toBe(
    "refused",
  );
  expect(prepareElements(elementTargetOf(rendered.getByText("reference"))!, true)).toMatchObject({
    kind: "ready",
    request: { expectedUniqueIds: { 7: "seven" } },
  });
});

test("BX needs both keys, targets pointer or focus, leaves double-click and typing free", async () => {
  submit.mockResolvedValue({ id: "action-1", state: "running" });
  const view = render(
    <RevitTarget scope={scope}>
      <ElementActionSubmission value={submit}>
        <ElementMenu />
      </ElementActionSubmission>
      <button {...revitTarget([42])}>target</button>
      <input aria-label="edit" />
    </RevitTarget>,
  );
  const target = view.getByText("target");
  target.focus();
  fireEvent.keyDown(document, { key: "x" });
  fireEvent.doubleClick(target);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: "b" });
  fireEvent.keyDown(document, { key: "x" });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  view.getByLabelText("edit").focus();
  fireEvent.keyDown(document, { key: "b" });
  fireEvent.keyDown(document, { key: "x" });
  expect(submit).toHaveBeenCalledTimes(1);
  target.focus();
  fireEvent.pointerOver(target);
  fireEvent.keyDown(document, { key: "b" });
  fireEvent.keyDown(document, { key: "x" });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
});

test("right-click Select uses the same exact observation and never invokes a box", async () => {
  submit.mockResolvedValue({ id: "action-select", state: "running" });
  const view = render(
    <RevitTarget scope={scope}>
      <ElementActionSubmission value={submit}>
        <ElementMenu />
      </ElementActionSubmission>
      <button {...revitTarget([42])}>target</button>
    </RevitTarget>,
  );
  fireEvent.contextMenu(view.getByText("target"), { clientX: 20, clientY: 30 });
  const select = await view.findByRole("option", { name: "Select" });
  expect(select.querySelector("svg.lucide-crosshair")).not.toBeNull();
  expect(select.querySelector("kbd")).toBeNull();
  const box = view.getByRole("option", { name: "Section Box" });
  expect(box.querySelector("kbd")?.textContent).toBe("BX");
  expect(box.getAttribute("aria-description")).toBe("Section Box");
  fireEvent.click(select);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    target: { kind: "document", ...act },
    input: { elementIds: [42], selectOnly: true },
  });
});

test("the visible Selection Box door is only the kit BX key and still boxes the captured target", async () => {
  submit.mockResolvedValue({ id: "action-box", state: "running" });
  const view = render(
    <ElementActionSubmission value={submit}>
      <SelectionBoxButton target={{ ids: [42], scope }} />
    </ElementActionSubmission>,
  );
  const box = view.getByRole("button", { name: "Selection Box in Revit" });
  expect(box.textContent).toBe("BX");
  expect(box.querySelector("kbd")).not.toBeNull();
  expect(box.getAttribute("data-kind")).toBe("quiet");
  fireEvent.click(box);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    target: { kind: "document", ...act },
    input: { elementIds: [42], selectOnly: false },
  });
});
