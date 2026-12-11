import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vite-plus/test";
import { size, fromRevit } from "../../../../examples/pods/hydronic/pages/sizing/size.mjs";

// Execute the shipped Page's actual module and press its Apply handler. The tiny UI stub records
// its element tree; this proves handler behavior, not a browser's layout.
// ADR 0060: a page knows its document by key; a reopen of the same document keeps its binding.
const oldFence = { incarnationId: "revit", openId: "first", keyEpoch: 0 };
test.each([
  [
    { key: "B", title: "Other" },
    { ...oldFence, openId: "other" },
  ],
  [
    { key: "A", title: "Model" },
    { ...oldFence, openId: "reopened" },
  ],
] as const)("saved reading A refuses current binding %j before pe.diff", async (target, fence) => {
  const html = await readFile(
    new URL("../../../../examples/pods/hydronic/pages/sizing/index.html", import.meta.url),
    "utf8",
  );
  const source = html
    .match(/<script type="module">([\s\S]*?)<\/script>/)![1]!
    .replace(/import .*?from .*?;/, "");
  let tree: any;
  const h = (type: any, props: any, ...children: any[]) =>
    typeof type === "function" ? type(props) : { type, props, children };
  const state = {
    limits: { maxVelocity: 1.5, maxFriction: 400 },
    chosen: { p: 32 },
    reading: {
      target: { key: "A", title: "Model" },
      act: { key: "A", fence: oldFence },
      at: "saved",
      system: "s",
      systems: [],
      rooted: true,
      pipes: [
        {
          uniqueId: "p",
          label: "p",
          flow: 0.3,
          diameter: 25,
          length: 10,
          upstream: null,
          segment: "s",
        },
      ],
      catalogs: {
        s: [
          { nominal: 25, inner: 26 },
          { nominal: 32, inner: 32.1 },
        ],
      },
    },
  };
  const pe = {
    uiReady: Promise.resolve(),
    ui: {
      h,
      createRoot: () => ({
        render: (next: any) => {
          tree = next;
        },
      }),
      Fragment: "fragment",
      Button: "button",
      Input: "input",
      Code: "code",
      ArtifactFrame: "figure",
      HintHost: "hints",
    },
    target: async () => target,
    documentAct: async () => ({ key: target.key, fence }),
    sameDocumentAct: (first: unknown, second: unknown) =>
      JSON.stringify(first) === JSON.stringify(second),
    diff: vi.fn(),
    state: async ({ render }: any) => {
      queueMicrotask(() => render(state));
      return { state, fire: vi.fn() };
    },
  };
  await new (Object.getPrototypeOf(async function () {}).constructor)(
    "pe",
    "document",
    "size",
    "fromRevit",
    source,
  )(pe, { getElementById() {} }, size, fromRevit);
  const nodes = (node: any): any[] =>
    !node || typeof node !== "object"
      ? []
      : [node, ...(node.children ?? []).flat(Infinity).flatMap(nodes)];
  const apply = nodes(tree).find(
    (node) => node.type === "button" && node.props?.label === "Apply chosen diameters",
  );
  expect(apply).toBeTruthy();
  await apply.props.onPress();
  expect(pe.diff).not.toHaveBeenCalled();
  expect(JSON.stringify(tree)).toContain("The document changed. Read again before applying.");
});
