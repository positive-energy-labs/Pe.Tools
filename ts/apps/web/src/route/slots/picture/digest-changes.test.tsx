// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Activity, useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { SceneMeshes, type SceneInstance } from "@pe/web-kernel/scene/types";
import { DigestChanges, digestOutlines } from "./digest-changes.tsx";

const call = vi.hoisted(() => vi.fn());
vi.mock("#/host/client", () => ({ callHostRpc: call }));
afterEach(() => {
  cleanup();
  call.mockReset();
});

const response = {
  beforeSource: "earlier model",
  afterSource: "the matching link",
  matchesView: true,
  addedCount: 1,
  removedCount: 0,
  changedCount: 0,
  truncated: false,
  added: [{ uniqueId: "element-a", elementId: 17 }],
  removed: [],
  changed: [],
};

test("outlines require the latest Source and match each placement of its linked element", () => {
  const box = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  const instance: SceneInstance = {
    key: "host",
    revitId: 17,
    sourceElementId: 17,
    sdkSource: "different host",
    documentKey: "host",
    linkInstanceId: null,
    uniqueId: "element-a",
    categoryId: null,
    category: "Ducts",
    focus: true,
    firstVertex: 0,
    vertexCount: 3,
  };
  const linked = {
    ...instance,
    key: "link:first",
    revitId: null,
    sdkSource: "the matching link",
    documentKey: "link",
    linkInstanceId: 31,
  };
  const meshes = new SceneMeshes(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 1]), box, [
    instance,
    linked,
    { ...linked, key: "link:second", linkInstanceId: 32 },
    { ...linked, key: "different-id", sourceElementId: 18 },
  ]);
  const draw = { meshes, paintOf: undefined };
  expect(
    digestOutlines(response)
      .draw(draw)
      .map((layer) => layer.key),
  ).toEqual([expect.stringContaining("link:first"), expect.stringContaining("link:second")]);
  expect(digestOutlines({ ...response, matchesView: false }).draw(draw)).toEqual([]);
});

test("a refused replacement clears the prior outline state", async () => {
  function Picture() {
    const [changes, setChanges] = useState<Parameters<typeof digestOutlines>[0] | null>(response);
    return (
      <>
        <DigestChanges documentKey="test" changes={changes} onChanges={setChanges} />
        <output>{changes ? "outline on" : "outline cleared"}</output>
      </>
    );
  }
  call.mockRejectedValueOnce(Error("The digests do not share enough UniqueIds."));
  const view = render(<Picture />);
  fireEvent.click(view.getByRole("button", { name: "Digest changes" }));
  const before = await view.findByLabelText("Before digest path");
  fireEvent.change(before, { target: { value: "before.json.gz" } });
  fireEvent.change(view.getByLabelText("After digest path"), {
    target: { value: "after.json.gz" },
  });
  fireEvent.submit(before.closest("form")!);
  await waitFor(() => expect(view.getByText("outline cleared")).toBeDefined());
  expect(view.getByText("The digests do not share enough UniqueIds.")).toBeDefined();
});

test("the pane names both inputs and reports a Source mismatch", async () => {
  function Picture() {
    const [changes, setChanges] = useState<Parameters<typeof digestOutlines>[0] | null>(null);
    return <DigestChanges documentKey="test" changes={changes} onChanges={setChanges} />;
  }

  call.mockResolvedValueOnce({
    ...response,
    matchesView: false,
    addedCount: 2001,
    truncated: true,
  });
  const view = render(<Picture />);
  fireEvent.click(view.getByRole("button", { name: "Digest changes" }));
  const before = await view.findByLabelText("Before digest path");
  fireEvent.change(before, { target: { value: "before.json.gz" } });
  fireEvent.change(view.getByLabelText("After digest path"), {
    target: { value: "after.json.gz" },
  });
  fireEvent.submit(before.closest("form")!);
  expect(
    await view.findByText("After Source does not match this document or a loaded link."),
  ).toBeDefined();
  expect(view.getByText("Before before.json.gz · earlier model")).toBeDefined();
  expect(view.getByText("After after.json.gz · the matching link")).toBeDefined();
  expect(view.getByText(/2001 added.*ID list limited/)).toBeDefined();
});

test("hiding and revealing the picture aborts the comparison and releases its controls", async () => {
  let signal: AbortSignal | undefined;
  call.mockImplementationOnce(
    (_op, _request, options: { signal: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        signal = options.signal;
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
  );
  const picture = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <DigestChanges documentKey="test" changes={null} onChanges={vi.fn()} />
    </Activity>
  );
  const view = render(picture("visible"));
  fireEvent.click(view.getByRole("button", { name: "Digest changes" }));
  const before = await view.findByLabelText("Before digest path");
  fireEvent.change(before, { target: { value: "before.json.gz" } });
  fireEvent.change(view.getByLabelText("After digest path"), {
    target: { value: "after.json.gz" },
  });
  fireEvent.submit(before.closest("form")!);
  expect(view.getByRole("button", { name: /^Compare digests/ }).getAttribute("aria-busy")).toBe(
    "true",
  );
  view.rerender(picture("hidden"));
  await waitFor(() => expect(signal?.aborted).toBe(true));
  view.rerender(picture("visible"));
  if (!view.queryByRole("button", { name: /^Compare digests/ })) {
    fireEvent.click(view.getByRole("button", { name: "Digest changes" }));
  }
  const compare = await view.findByRole("button", { name: /^Compare digests/ });
  await waitFor(() => expect(compare.getAttribute("aria-busy")).not.toBe("true"));
});
