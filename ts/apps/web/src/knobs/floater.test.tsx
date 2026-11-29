// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import KnobsFloater from "./floater";
import { bool, choice, defineKnobs, num, resetKnob, standIn } from "@pe/web-kernel/knobs/knobs";
import { webBuildStamp } from "@pe/web-kernel/host/build-stamp";
import { restoreKnobsFromUrl } from "./knob-url";

afterEach(() => {
  cleanup();
  resetKnob();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

it("copies one chat verdict with the build, module edits and a replay link, and keeps the defaults diff", async () => {
  const desk = defineKnobs("desk-r4", "rounds/desk-r4.ts", {
    look: { frame: choice("Frame", "flush", ["flush", "gutter"]) },
  });
  const feed = defineKnobs("feed-r2", "rounds/feed-r2.ts", {
    states: { connection: standIn("Connection", ["real", "offline"]) },
  });
  desk.set("look", "frame", "gutter");
  feed.set("states", "connection", "offline");
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  window.history.replaceState(null, "", "/desk?target=%20desk%20#sample");
  render(<KnobsFloater />);
  fireEvent.click(screen.getByRole("button", { name: /knobs.*changed/ }));
  fireEvent.click(screen.getByRole("button", { name: "Copy verdict" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("copied verdict"));

  const sha = webBuildStamp.commit.slice(0, 8);
  const verdict = writeText.mock.calls[0]![0];
  const [deskLine, feedLine, link] = verdict.split(" · ");
  expect(deskLine).toBe(`desk-r4@${sha} frame=gutter`);
  expect(feedLine).toBe(`feed-r2@${sha} connection=offline [stand-in]`);
  const url = new URL(link!);
  expect(url.pathname + url.hash).toBe("/desk#sample");
  expect(url.searchParams.get("target")).toBe(" desk ");
  expect(JSON.parse(url.searchParams.get("knobs")!)).toEqual({
    "desk-r4.look.frame": "gutter",
    "feed-r2.states.connection": "offline",
  });

  fireEvent.click(screen.getByRole("button", { name: "Copy defaults diff" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("copied 2 for defaults"));
  expect(writeText.mock.calls[1]![0]).toContain(
    "# rounds/desk-r4.ts\ndesk-r4.look.frame: gutter (default flush)",
  );
});

it("replays and strips the link at startup, then restores session edits without a link", async () => {
  const knobs = defineKnobs("replay-test", "replay.ts", {
    view: { on: bool("Replay flag", false), count: num("Replay count", 2, [0, 5, 1]) },
  });
  const query = new URLSearchParams({
    knobs: JSON.stringify({
      "replay-test.view.on": true,
      "replay-test.view.count": 6,
      "replay-test.view.on.extra": false,
      "replay-test.view.missing": true,
      "lazy-replay.view.open": true,
    }),
  });
  const original = "/round?target=%20desk%20#sample";
  window.sessionStorage.setItem("pe.dev.knobs", '{"replay-test.view.count":5}');
  window.history.replaceState({ marker: true }, "", `/round?target=%20desk%20&${query}#sample`);
  const length = window.history.length;
  restoreKnobsFromUrl();
  expect(knobs.read().view).toEqual({ on: true, count: 2 });
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(original);
  expect(window.history.length).toBe(length);
  expect(window.history.state).toEqual({ marker: true });
  knobs.set("view", "count", 4);
  expect(window.location.search).toBe("?target=%20desk%20");
  expect(JSON.parse(window.sessionStorage.getItem("pe.dev.knobs")!)).toEqual({
    "replay-test.view.on": true,
    "replay-test.view.count": 4,
    "lazy-replay.view.open": true,
  });
  vi.resetModules();
  const { restoreKnobsFromUrl: reload } = await import("./knob-url");
  const { defineKnobs: declare, resetKnob: reset } = await import("@pe/web-kernel/knobs/knobs");
  const reloaded = declare("replay-test", "replay.ts", {
    view: { on: bool("Replay flag", false), count: num("Replay count", 2, [0, 5, 1]) },
  });
  expect(reloaded.read().view).toEqual({ on: false, count: 2 });
  reload();
  expect(reloaded.read().view).toEqual({ on: true, count: 4 });
  const lazy = declare("lazy-replay", "lazy.ts", { view: { open: bool("Open", false) } });
  expect(lazy.read().view.open).toBe(true);
  reset();
  expect(window.sessionStorage.getItem("pe.dev.knobs")).toBeNull();
});

it("keeps replay and edits usable when session storage is unavailable", () => {
  const storage = vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("Storage blocked", "SecurityError");
  });
  try {
    const knobs = defineKnobs("blocked-storage", "blocked.ts", { view: { on: bool("On", false) } });
    restoreKnobsFromUrl();
    window.history.replaceState(
      null,
      "",
      "/?knobs=" + encodeURIComponent('{"blocked-storage.view.on":true}'),
    );
    restoreKnobsFromUrl();
    expect(window.location.search).toBe("");
    expect(knobs.read().view.on).toBe(true);
    knobs.set("view", "on", false);
    expect(knobs.read().view.on).toBe(false);
    expect(() => resetKnob()).not.toThrow();
  } finally {
    storage.mockRestore();
  }
});

it("marks the stand-in control and shows its active state with the floater closed", () => {
  const knobs = defineKnobs("stand-in-test", "rounds/stand-in.ts", {
    states: { records: standIn("Record feed", ["real", "emptyList"]) },
  });
  render(<KnobsFloater />);
  fireEvent.keyDown(window, { key: "k", ctrlKey: true, altKey: true });
  fireEvent.change(screen.getByRole("searchbox", { name: "Find knob" }), {
    target: { value: "Record feed" },
  });
  expect(screen.getByText("[stand-in]")).toBeTruthy();
  const control = screen.getByRole<HTMLSelectElement>("combobox", { name: "Record feed" });
  expect(control.options[0]?.value).toBe("real");
  fireEvent.change(control, { target: { value: "emptyList" } });
  expect(knobs.read().states.records).toBe("emptyList");
  fireEvent.click(screen.getByRole("button", { name: "Close knobs" }));
  expect(
    screen.getByRole("button", { name: /Stand-ins active.*Record feed \(empty List\)/ }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /knobs.*changed/ }));
  fireEvent.change(screen.getByRole("combobox", { name: "Record feed" }), {
    target: { value: "real" },
  });
  expect(screen.queryByText(/Stand-ins active/)).toBeNull();
});

it("finds labelled controls with units, commits captures on release, and resets a group", () => {
  const knobs = defineKnobs("capture-test", "capture.ts", {
    context: { padding: num("Capture padding", 15, [0, 60, 1], "refetch", "ft") },
  });
  render(<KnobsFloater />);
  // Clean and collapsed, the floater draws nothing; Ctrl+Alt+K opens it.
  expect(screen.queryByRole("button", { name: /knobs/ })).toBeNull();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true, altKey: true });
  fireEvent.change(screen.getByRole("searchbox", { name: "Find knob" }), {
    target: { value: "Capture padding" },
  });
  expect(screen.getByText("ft")).toBeTruthy();
  const slider = screen.getByRole("slider", { name: "Capture padding" });
  fireEvent.change(slider, { target: { value: "23" } });
  expect(knobs.read().context.padding).toBe(15);
  fireEvent.pointerUp(slider);
  expect(knobs.read().context.padding).toBe(23);
  const exact = screen.getByRole("spinbutton", { name: "Capture padding value" });
  fireEvent.change(exact, { target: { value: "31" } });
  fireEvent.keyDown(exact, { key: "Enter" });
  expect(knobs.read().context.padding).toBe(31);
  fireEvent.click(screen.getByRole("button", { name: "Reset capture-test.context" }));
  expect(knobs.read().context.padding).toBe(15);
  fireEvent.keyDown(screen.getByRole("region", { name: "Development knobs" }), { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Development knobs" })).toBeNull();
});
