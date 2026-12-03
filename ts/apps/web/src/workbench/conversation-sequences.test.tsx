// @vitest-environment jsdom
import { ItemRef } from "@pe/agent-contracts/pea-session";
import { createContext, runInContext } from "node:vm";
import { CHAT_SEEDS } from "#/design-system/chat-examples";
import { sessionMessages, toolCaption, toolLabel, type ChatMessage } from "./transcript";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { type CallPart } from "./conversation-sequences";
import { Moments } from "./moments";

const wire = vi.hoisted(() => ({
  pin: null as string | null,
  renders: [] as string[],
  setPin: vi.fn(),
  feedback: vi.fn(),
  copy: vi.fn(),
}));
vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: Parameters<typeof actual.useAtomValue>[0]) =>
      atom === null ? wire.pin : actual.useAtomValue(atom),
  };
});
vi.mock("./thread-view", () => ({
  useCurrentThreadView: () => ({
    atoms: { openCallKey: null },
    actions: { setOpenCallKey: wire.setPin },
  }),
}));
vi.mock("#/components/feedback-picker", () => ({ startFeedback: wire.feedback }));
vi.mock("@pe/kit/lib/use-copy", () => ({
  useCopy: () => ({ copied: false, copy: wire.copy }),
}));
// The record classifier and route are separate owners; this checks that folding retains their outputs.
vi.mock("./chat-plugins", () => ({
  proposedRecord: (title: string) =>
    title === "propose" ? { route: "schedules", changes: 2, subject: "Model" } : null,
  actionCall: (title: string) =>
    title === "apply" ? { id: "receipt-1", key: "schedule.apply" } : null,
}));
vi.mock("./record-lines", () => ({
  ProposedLine: () => <div data-proposed="schedules">2 changes · open suggestion</div>,
  ActionLine: () => <div data-action="receipt-1">action receipt · inspect</div>,
}));
vi.mock("./prose", async (original) => ({
  ...(await original<typeof import("./prose")>()),
  Markdown: ({ text }: { text: string }) => {
    wire.renders.push("text");
    return <p>{text}</p>;
  },
}));
vi.mock("#/components/lang/conversation", async (original) => {
  const actual = await original<typeof import("#/components/lang/conversation")>();
  return {
    ...actual,
    ToolStatus: (props: Parameters<typeof actual.ToolStatus>[0]) => {
      wire.renders.push("tool");
      return <actual.ToolStatus {...props} />;
    },
  };
});
vi.mock("./thumbnail", () => ({
  Thumbnail: ({ src }: { src: string }) => <img src={src} alt="capture" />,
}));
vi.mock("@pe/kit/lang/code", () => ({
  Code: ({ code, title }: { code: string; title?: string }) => <pre aria-label={title}>{code}</pre>,
  stringify: (value: unknown) => JSON.stringify(value),
}));

const call = (
  id: string,
  title = "read",
  status: "completed" | "in_progress" = "completed",
): CallPart => ({
  type: "tool-call",
  call: {
    id,
    server: "pea",
    name: title,
    label: toolLabel(title),
    status,
    args: {},
    images: [],
    caption: toolCaption(`Latest ${id}`),
  },
});
const message = (
  id: string,
  parts: ChatMessage["parts"],
  role: ChatMessage["role"] = "assistant",
): ChatMessage => ({
  id,
  role,
  parts,
  running: false,
  createdAt: new Date("2026-10-12T12:00:00Z"),
});
const show = (messages: ChatMessage[]) =>
  render(<Moments messages={messages} register={() => {}} harness="claude" />);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  wire.pin = null;
  vi.clearAllMocks();
});

test("a session notice appears as a status line outside the assistant transcript", () => {
  const messages = sessionMessages({
    ...CHAT_SEEDS.new.work,
    items: [{ kind: "notice", ref: ItemRef.make("notice"), text: "Provider connection closed" }],
  });
  show(messages);
  expect(screen.getByRole("status").textContent).toBe("Provider connection closed");
});

test("an inline picture is sandboxed and draws a Revit dialog with the bundled kit", () => {
  const session = CHAT_SEEDS.new.work;
  const run = { thread: session.ref, turn: "picture-turn" };
  const html = `<!doctype html><html><body><div id="drawing"></div><script>
    document.getElementById("drawing").innerHTML = rv.render({
      t: "dialog", title: "Airflow check", body: []
    });
  </script></body></html>`;
  const picture = {
    kind: "picture",
    ref: ItemRef.make("picture"),
    run,
    title: "Revit dialog",
    picture: { status: "ready", height: 160, html },
  } as const;
  show(
    sessionMessages({
      ...session,
      items: [
        picture,
        {
          ...picture,
          ref: ItemRef.make("large-picture"),
          picture: { status: "too-large" },
        },
      ],
    }),
  );
  const wrapper = screen.getByTitle("Revit dialog");
  expect(wrapper.closest("details")).toBeNull();
  expect(wrapper.getAttribute("sandbox")).toBe("allow-scripts");
  expect(wrapper.getAttribute("height")).toBe("160");
  expect(screen.getByRole("status").textContent).toBe("This picture is too large to show in chat.");

  const trusted = new DOMParser().parseFromString(wrapper.getAttribute("srcdoc")!, "text/html");
  const frame = trusted.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(
    trusted.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content"),
  ).toContain("frame-src 'none'");
  // jsdom doesn't load iframe srcdoc. Run the known scripts against the parsed fixture.
  const drawing = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const context = createContext({ document: drawing, addEventListener() {} });
  for (const script of drawing.scripts) runInContext(script.text, context);
  expect(drawing.querySelector(".rv")?.textContent).toContain("Airflow check");
  expect(drawing.querySelector("style")?.textContent).toMatch(/\.rv\s*\{[^}]*display: inline-flex/);
});

test("folding leaves images, diagrams, proposals and receipts visible outside details", () => {
  const image = call("image");
  image.call.images = [{ kind: "bytes", mime: "image/png", base64: "AA==" }];
  const diagram = call("diagram", "diagram");
  diagram.call.args = { title: "Inspect diagram", nodes: [{ id: "A", label: "A" }], edges: [] };
  diagram.call.result = { ok: true };
  const screen = show([
    message("a", [image, diagram]),
    message("b", [call("suggestion", "propose"), call("receipt", "apply")]),
  ]);
  const details = screen.container.querySelector("details")!;
  expect(screen.container.querySelectorAll("details")).toHaveLength(1);
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toContain("4 tools");
  for (const node of [
    screen.getByAltText("capture"),
    screen.getByLabelText("Inspect diagram"),
    screen.getByText("2 changes · open suggestion"),
    ...screen.getAllByText("action receipt · inspect"),
  ]) {
    expect(node.closest("details")).toBeNull();
  }
  // The image sits at the group's foot, below the later calls' records.
  const records = screen.container.querySelector("[data-tool-records]")!;
  expect(records.lastElementChild?.contains(screen.getByAltText("capture"))).toBe(true);
  expect(screen.container.querySelector(".dl-message-controls")).toBeNull();
});

test("a settled run voices its failure once: the glyph alone is toned, the count says it, the label names it", () => {
  const broken = call("two", "pe_do");
  Object.assign(broken.call, { status: "failed", error: "no session", caption: "restart session" });
  const summary = show([
    message("a", [call("one"), broken, call("three")]),
  ]).container.querySelector("summary")!;
  expect(summary.textContent).toContain("3 tools · 1 failed");
  expect(summary.textContent!.match(/restart session/g)).toHaveLength(1);
  expect([...summary.querySelectorAll("[data-tone]")].map((node) => node.tagName)).toEqual(["svg"]);
});

test("one streamed entry renders once at N=10 and N=200, including equal-length text changes", () => {
  const counts: number[] = [];
  const register = () => {};
  for (const n of [10, 200]) {
    const messages = Array.from({ length: n }, (_, index) =>
      message(`settled-${index}`, [{ type: "text", text: `settled ${index}` }], "user"),
    );
    const moving = message("streaming", [
      ...Array.from({ length: n }, (_, index) => call(`call-${index}`)),
      { type: "text", text: "alpha" },
    ]);
    moving.running = true;
    messages.push(moving);
    const view = render(<Moments messages={messages} register={register} harness="claude" />);
    wire.renders.length = 0;
    // Refolding recreates every entry; ids and settled content stay the same.
    const next = messages.map((message) => ({
      ...structuredClone(message),
      createdAt: message.createdAt ? new Date(message.createdAt.getTime()) : undefined,
    }));
    expect(next[0].createdAt).not.toBe(messages[0].createdAt);
    next.at(-1)!.parts[n] = { type: "text", text: "bravo" };
    view.rerender(<Moments messages={next} register={register} harness="claude" />);
    expect(view.getByText("bravo")).toBeTruthy();
    expect(wire.renders).toEqual(["text"]);
    counts.push(wire.renders.length);
    fireEvent.click(view.getAllByRole("button", { name: "Copy message" }).at(-1)!);
    expect(wire.copy).toHaveBeenLastCalledWith("bravo");
    view.unmount();
  }
  expect(counts).toEqual([1, 1]);
});
