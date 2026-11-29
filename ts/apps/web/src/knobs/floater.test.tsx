// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vite-plus/test";
import KnobsFloater from "./floater";
import { bool, choice, defineKnobs, num, resetKnob, standIn } from "@pe/web-kernel/knobs/knobs";
import { webBuildStamp } from "@pe/web-kernel/host/build-stamp";
import { createRouterEntryHistory, routerEntryToken } from "../shell/router-entry-history";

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

it("replays an entry, carries edits through router navigation and restores them on reload", async () => {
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
  window.history.replaceState(null, "", `/round?target=%20desk%20&${query}#sample`);
  const history = createRouterEntryHistory();
  const readUrl = () => new URL(window.location.href);
  const root = createRootRoute({
    validateSearch: (search) => ({
      target: typeof search.target === "string" ? search.target : undefined,
    }),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/round" }),
      createRoute({ getParentRoute: () => root, path: "/other" }),
    ]),
    history,
  });
  try {
    await router.load();
    expect(knobs.read().view).toEqual({ on: true, count: 2 });
    const lazy = defineKnobs("lazy-replay", "lazy.ts", { view: { open: bool("Open", false) } });
    expect(lazy.read().view.open).toBe(true);
    expect(history.location.href).toBe("/round?target=%20desk%20#sample");
    expect(router.state.location.search).toEqual({ target: " desk " });

    const length = history.length;
    const token = routerEntryToken(history.location.state);
    knobs.set("view", "count", 3);
    expect(history.length).toBe(length);
    expect(routerEntryToken(history.location.state)).toBe(token);
    expect(readUrl().search).toMatch(/^\?target=%20desk%20&knobs=/);
    expect(readUrl().hash).toBe("#sample");

    await router.navigate({ href: "/other?target=other" });
    expect(router.state.location.search).toEqual({ target: "other" });
    expect(readUrl().pathname).toBe("/other");
    expect(JSON.parse(readUrl().searchParams.get("knobs")!)).toEqual({
      "replay-test.view.on": true,
      "lazy-replay.view.open": true,
      "replay-test.view.count": 3,
    });

    knobs.set("view", "count", 4);
    history.back();
    await waitFor(() => expect(history.location.pathname).toBe("/round"));
    expect(JSON.parse(readUrl().searchParams.get("knobs")!)["replay-test.view.count"]).toBe(4);
    history.forward();
    await waitFor(() => expect(history.location.pathname).toBe("/other"));
  } finally {
    history.destroy();
  }

  resetKnob();
  const reloaded = createRouterEntryHistory();
  try {
    expect(knobs.read().view).toEqual({ on: true, count: 4 });
    resetKnob();
    expect(readUrl().search).toBe("?target=other");
  } finally {
    reloaded.destroy();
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
