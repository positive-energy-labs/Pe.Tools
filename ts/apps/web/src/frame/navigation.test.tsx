// @vitest-environment jsdom
/**
 * ADR 0063 in the window: the host's Place record is the only store. Every change is one host act
 * that names a Place by id, and a link's fields are a one-shot opener the address never keeps.
 */
import {
  applyPlaceIntent,
  documentKeySchema,
  placeQuery,
  type Place,
  type PlaceAct,
  type ShellActResult,
} from "@pe/host-contracts/agent";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { captureVisit } from "#/route/url";

/** The shell stream and the host's two Place doors, as the window's provider reads them. */
const shell = vi.hoisted(() => {
  let cut: unknown = null;
  const listeners = new Set<() => void>();
  return {
    read: () => cut,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    publish: (next: unknown) => {
      cut = next;
      for (const listener of listeners) listener();
    },
    call: (_door: string, _request: { body?: PlaceAct }): Promise<unknown> =>
      Promise.reject(Error("no host")),
    documents: { opening: () => ({ kind: "none" }), titleOf: () => null },
  };
});
vi.mock("#/navigation/notice-feed", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useShellCut: () => useSyncExternalStore(shell.subscribe, shell.read) };
});
vi.mock("#/host/pe-client", () => ({
  peClient: { call: (door: string, request: { body?: PlaceAct }) => shell.call(door, request) },
}));
vi.mock("./documents", () => ({ useDocuments: () => shell.documents }));

const { placeActs, ShellNavigationProvider, useShellNavigation } = await import("./navigation");
type Acted = import("./navigation").Acted;
type ShellNavigationValue = import("./navigation").ShellNavigationValue;

const modelA = documentKeySchema.parse("model-a");
const modelB = documentKeySchema.parse("model-b");
const bases = { incarnation: 1, epoch: 1, rev: 1 };

/** A host that applies each act to its own rows with the real `applyPlaceIntent`. */
function host(options: { open?: readonly string[]; expireFirstTicket?: boolean } = {}) {
  let rows: readonly Place[] = [];
  let hostStart = options.expireFirstTicket ? "00000000-0000-4000-8000-000000000001" : STARTED;
  let ticket = 0;
  const sent: PlaceAct[] = [];
  const acts = placeActs({
    rows: () => rows,
    seenSaveAs: () => 3,
    now: () => "2026-12-11T12:00:00.000Z",
    ticket: async () => {
      const issued = { hostStart, ticket: ++ticket };
      hostStart = STARTED;
      return issued;
    },
    send: async (act): Promise<ShellActResult> => {
      sent.push(act);
      if (act.kind === "open-place" && act.hostStart !== STARTED)
        return { kind: "refused", reason: "open-expired" };
      const applied = applyPlaceIntent(rows, act, [], options.open ?? [modelA, modelB]);
      if (applied.kind === "refused") return applied;
      rows = applied.places;
      return applied.kind === "place-saved"
        ? { kind: "place-saved", place: applied.place, bases }
        : { kind: "place-closed", bases };
    },
  });
  return { acts, sent, rows: () => rows };
}
const STARTED = "00000000-0000-4000-8000-0000000000aa";
const saved = (acted: Acted) => {
  if (acted.kind !== "saved") throw Error(`expected a saved Place, got ${JSON.stringify(acted)}`);
  return acted.place;
};

test("a link's fields are a one-shot opener: the host stores them and the address names the Place", async () => {
  const { acts, sent, rows } = host();
  const link = new URLSearchParams(`rosterSort=name&thread=t1&desk=open&target=${modelA}`);
  const place = saved(await acts.follow("fans", link));

  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    kind: "open-place",
    hostStart: STARTED,
    ticket: 1,
    destination: { route: "fans", document: modelA, work: null, fields: { rosterSort: "name" } },
  });
  expect(rows()).toEqual([place]);
  expect(place).toMatchObject({ route: "fans", document: modelA, fields: { rosterSort: "name" } });

  // The opener is consumed: the address keeps the Place's id and the window's keys, no field.
  const address = placeQuery(link, place.id);
  expect([...address.keys()].sort()).toEqual(["desk", "place", "thread"]);
  expect(address.get("place")).toBe(place.id);
});

test("following the same link again shows the Place that already holds its fields", async () => {
  const { acts, rows } = host();
  const link = new URLSearchParams(`rosterSort=name&target=${modelA}`);
  const first = saved(await acts.follow("fans", link));
  const again = saved(await acts.follow("fans", link));
  expect(again.id).toBe(first.id);
  expect(rows()).toHaveLength(1);
});

test("a link that names no document opens on the document it was followed from", async () => {
  const { acts } = host();
  const place = saved(await acts.follow("fans", new URLSearchParams("rosterSort=name"), modelB));
  expect(place.document).toBe(modelB);
});

test("a link naming a field the route does not declare is refused before any act is sent", async () => {
  const { acts, sent } = host();
  const acted = await acts.follow("fans", new URLSearchParams("nonsense=1"));
  expect(acted).toMatchObject({ kind: "refused", reason: "invalid-place-link" });
  expect(sent).toEqual([]);
});

test("open names a destination by value and is refused for a document that is not open", async () => {
  const { acts, sent } = host({ open: [modelA] });
  const place = saved(
    await acts.open("fans", { document: modelA, fields: { rosterSort: "name" } }),
  );
  expect(place.fields).toEqual({ rosterSort: "name" });
  expect(await acts.open("fans", { document: modelB })).toMatchObject({
    kind: "refused",
    reason: "closed",
  });
  expect(sent.map((act) => act.kind)).toEqual(["open-place", "open-place"]);
});

test("an open the host restarted under is sent once more on a renewed ticket, the same request", async () => {
  const { acts, sent } = host({ expireFirstTicket: true });
  saved(await acts.open("fans", { document: modelA }));
  expect(sent).toHaveLength(2);
  const [first, second] = sent;
  if (first?.kind !== "open-place" || second?.kind !== "open-place") throw Error("two opens");
  expect(second.requestId).toBe(first.requestId);
  expect(second.hostStart).toBe(STARTED);
});

test("patch names the Place, the document it was seen on and the Save As basis; null resets", async () => {
  const { acts, sent, rows } = host();
  const place = saved(await acts.open("fans", { document: modelA }));
  const patched = saved(await acts.patch(place.id, { rosterSort: "name", calcPath: "a/b" }));
  expect(sent.at(-1)).toEqual({
    kind: "patch-place",
    reads: {},
    id: place.id,
    on: modelA,
    basis: 3,
    patch: { rosterSort: "name", calcPath: "a/b" },
    at: "2026-12-11T12:00:00.000Z",
  });
  expect(patched.fields).toEqual({ rosterSort: "name", calcPath: "a/b" });
  const reset = saved(await acts.patch(place.id, { rosterSort: null }));
  expect(reset.fields).toEqual({ calcPath: "a/b" });
  expect(rows()).toEqual([reset]);
});

test("patches land in the order they were made", async () => {
  const { acts, rows } = host();
  const place = saved(await acts.open("fans", { document: modelA }));
  await Promise.all([
    acts.patch(place.id, { calcPath: "first" }),
    acts.patch(place.id, { calcPath: "second" }),
  ]);
  expect(rows()[0]?.fields).toEqual({ calcPath: "second" });
});

test("a patch on a Place this window no longer sees is refused without an act", async () => {
  const { acts, sent } = host();
  const acted = await acts.patch("00000000-0000-4000-8000-0000000000ff", { calcPath: "x" });
  expect(acted).toMatchObject({ kind: "refused", reason: "missing" });
  expect(sent).toEqual([]);
});

test("retarget moves the Place and resets the fields its old document owned", async () => {
  const { acts, sent } = host();
  const place = saved(await acts.open("fans", { document: modelA }));
  await acts.patch(place.id, { rosterSort: "name", fan: { kind: "all" } });
  const moved = saved(await acts.retarget(place.id, modelB));
  expect(sent.at(-1)).toMatchObject({ kind: "retarget-place", id: place.id, document: modelB });
  expect(moved.document).toBe(modelB);
  // `fan` is the document's; `rosterSort` is the Place's own.
  expect(moved.fields).toEqual({ rosterSort: "name" });
});

test("duplicate copies a Place under a new id; close removes one", async () => {
  const { acts, sent, rows } = host();
  const place = saved(
    await acts.open("fans", { document: modelA, fields: { rosterSort: "name" } }),
  );
  const copy = saved(await acts.duplicate(place.id));
  expect(sent.at(-1)).toMatchObject({ kind: "open-place", destination: { copyOf: place.id } });
  expect(copy.id).not.toBe(place.id);
  expect(copy).toMatchObject({ route: "fans", document: modelA, fields: { rosterSort: "name" } });

  expect(await acts.close(place.id)).toEqual({ kind: "closed" });
  expect(sent.at(-1)).toEqual({ kind: "close-place", reads: {}, id: place.id });
  expect(rows().map((row) => row.id)).toEqual([copy.id]);
});

test("a singleton tool refuses a second Place", async () => {
  const { acts } = host();
  const settings = saved(await acts.open("settings"));
  expect(await acts.duplicate(settings.id)).toMatchObject({ kind: "refused", reason: "singleton" });
});

const leaving =
  "place=old&fan=x&target=model-a&work=w&thread=t1&fixture=web&facing=settings&shell=card&at=p1&atInstance=i1&compare=now";
const framed = { thread: "t1", fixture: "web", facing: "settings", shell: "card" };

test("the address of another Place keeps the window's keys and leaves the recorded point behind", () => {
  expect(Object.fromEntries(placeQuery(new URLSearchParams(leaving), "new"))).toEqual({
    place: "new",
    ...framed,
  });
});

test("an opener landing on its own Place keeps the recorded point it named", () => {
  expect(Object.fromEntries(placeQuery(new URLSearchParams(leaving), "new", true))).toEqual({
    place: "new",
    ...framed,
    at: "p1",
    atInstance: "i1",
    compare: "now",
  });
});

/* ── The window's provider over a host that answers the two Place doors ─────────────────────── */

afterEach(() => {
  cleanup();
  shell.publish(null);
});

/** The host: it applies each act with the real `applyPlaceIntent` and publishes the Places stream. */
function liveHost() {
  let rows: readonly Place[] = [];
  let rev = 0;
  let ticket = 0;
  const sent: PlaceAct[] = [];
  /** Patches wait here when `hold` is on; each is answered by hand, in the order sent. */
  const waiting: ((answer: "apply" | "refuse") => void)[] = [];
  const state = { hold: false };
  const publish = (outcome: unknown = { kind: "success", value: { places: rows } }) =>
    shell.publish({
      seq: rev,
      Places: { outcome, basis: { ...bases, rev } },
      Inventory: { outcome: { kind: "success", value: { saveAs: [] } } },
      Work: { outcome: { kind: "failure", error: "not read" } },
    });
  shell.call = async (door, request): Promise<ShellActResult | object> => {
    const sending = request.body;
    if (door !== "places.put" || !sending) return { hostStart: STARTED, ticket: ++ticket };
    sent.push(sending);
    if (state.hold && sending.kind === "patch-place") {
      const answer = await new Promise<"apply" | "refuse">((resolve) => waiting.push(resolve));
      if (answer === "refuse") return { kind: "refused", reason: "missing" };
    }
    const applied = applyPlaceIntent(rows, sending, [], [modelA, modelB]);
    if (applied.kind === "refused") return applied;
    rows = applied.places;
    rev++;
    publish();
    return applied.kind === "place-saved"
      ? { kind: "place-saved", place: applied.place, bases: { ...bases, rev } }
      : { kind: "place-closed", bases: { ...bases, rev } };
  };
  publish();
  return { sent, state, waiting, publish, rows: () => rows };
}

/** The window: the provider under a router that holds the address. */
function mountWindow(initial: string) {
  let value: ShellNavigationValue | null = null;
  const Probe = () => {
    value = useShellNavigation();
    return null;
  };
  const root = createRootRoute({
    component: () => (
      <ShellNavigationProvider>
        <Probe />
        <Outlet />
      </ShellNavigationProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren(
      ["/", "/fans", "/settings"].map((path) => createRoute({ getParentRoute: () => root, path })),
    ),
    history: createMemoryHistory({ initialEntries: [initial] }),
  });
  render(<RouterProvider<typeof router> router={router} />);
  const nav = () => {
    if (!value) throw Error("the provider has not rendered");
    return value;
  };
  return {
    nav,
    address: () => router.history.location.href,
    visit: () => captureVisit(router.history),
    follow: (href: string) => act(async () => router.history.push(href)),
    shows: (href: string | RegExp) =>
      waitFor(() =>
        typeof href === "string"
          ? expect(router.history.location.href).toBe(href)
          : expect(router.history.location.href).toMatch(href),
      ),
  };
}
const opens = (sent: readonly PlaceAct[]) =>
  sent.filter((sending) => sending.kind === "open-place");

test("the same field link followed a second time lands on its Place again", async () => {
  const host = liveHost();
  const link = `/fans?rosterSort=name&target=${modelA}`;
  const window = mountWindow("/settings");
  await window.shows(/^\/settings\?place=/);
  await window.follow(link);
  await window.shows(/^\/fans\?place=/);
  const landed = window.address();
  const settings = window.nav().tabs.find((tab) => tab.route === "settings")!;
  // Switching tabs follows no opener, so the window still remembers the link it followed last.
  await act(async () => void (await window.nav().select(window.visit(), settings)));
  await window.shows(/^\/settings\?place=/);
  await window.follow(link);
  // Mutant: remember the followed address, never the entry → the link stays in the address.
  await window.shows(landed);
  expect(host.rows()).toHaveLength(2);
});

test("an opener the host refused is not followed again while its entry stands (M39)", async () => {
  const host = liveHost();
  const window = mountWindow("/fans?target=model-closed");
  await waitFor(() => expect(window.nav().failure).not.toBeNull());
  expect(opens(host.sent)).toHaveLength(1);
  // The Places reading fails and comes back: the same entry is read again, and stays followed.
  await act(async () => host.publish({ kind: "failure", error: "host away" }));
  await act(async () => host.publish());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  // Mutant M39: drop the followed-entry guard → the refused opener is sent a second time.
  expect(opens(host.sent)).toHaveLength(1);
  expect(window.address()).toBe("/fans?target=model-closed");
});

test("closing the shown tab moves the address to the tab beside it, then to the bare route", async () => {
  const host = liveHost();
  const window = mountWindow("/settings?desk=open");
  await window.shows(/^\/settings\?place=/);
  await window.follow(`/fans?target=${modelA}&desk=open`);
  await window.shows(/^\/fans\?place=/);
  const [settings, fans] = window.nav().tabs;
  expect(window.nav().active?.id).toBe(fans!.id);
  const before = opens(host.sent).length;

  const beside = await act(() => window.nav().close(fans!));
  expect(beside).toEqual({ kind: "landed", href: `/settings?place=${settings!.id}&desk=open` });
  await window.shows(`/settings?place=${settings!.id}&desk=open`);
  expect(window.nav().tabs.map((tab) => tab.id)).toEqual([settings!.id]);
  // Mutant: leave `?place=` on the closed Place → it reads as an opener and seeds a new Place.
  expect(opens(host.sent)).toHaveLength(before);

  // No tab is left: the address is the bare route, which never names the closed Place.
  const bare = await act(() => window.nav().close(settings!));
  expect(bare).toEqual({ kind: "landed", href: "/settings?desk=open" });
  expect(window.address()).not.toContain(settings!.id);
});

test("closing a tab that is not shown leaves the address where it is", async () => {
  liveHost();
  const window = mountWindow("/settings");
  await window.shows(/^\/settings\?place=/);
  await window.follow(`/fans?target=${modelA}`);
  await window.shows(/^\/fans\?place=/);
  const shown = window.address();
  const settings = window.nav().tabs.find((tab) => tab.route === "settings")!;
  expect(await act(() => window.nav().close(settings))).toEqual({ kind: "landed", href: shown });
  expect(window.address()).toBe(shown);
});

test("overlapping field changes each show until their own answer: neither takes the other's", async () => {
  const host = liveHost();
  const window = mountWindow(`/fans?target=${modelA}`);
  await window.shows(/^\/fans\?place=/);
  const fields = () => window.nav().active?.fields;
  host.state.hold = true;
  let first!: ReturnType<ShellNavigationValue["patch"]>;
  let second!: ReturnType<ShellNavigationValue["patch"]>;
  await act(async () => {
    first = window.nav().patch({ rosterSort: "name" });
    second = window.nav().patch({ calcPath: "a/b" });
  });
  expect(fields()).toEqual({ rosterSort: "name", calcPath: "a/b" });
  await waitFor(() => expect(host.waiting).toHaveLength(1));

  // The first is saved: the host's row holds it alone, and the second still shows over that row.
  await act(async () => {
    host.waiting[0]!("apply");
    await first;
  });
  expect(host.rows()[0]?.fields).toEqual({ rosterSort: "name" });
  // Mutant: one shared optimistic row → the saved answer overwrites the second change.
  expect(fields()).toEqual({ rosterSort: "name", calcPath: "a/b" });

  await waitFor(() => expect(host.waiting).toHaveLength(2));
  await act(async () => {
    host.waiting[1]!("apply");
    await second;
  });
  expect(fields()).toEqual({ rosterSort: "name", calcPath: "a/b" });
});

test("a refused field change draws only itself back while another is still unanswered", async () => {
  const host = liveHost();
  const window = mountWindow(`/fans?target=${modelA}`);
  await window.shows(/^\/fans\?place=/);
  const fields = () => window.nav().active?.fields;
  host.state.hold = true;
  let first!: ReturnType<ShellNavigationValue["patch"]>;
  let second!: ReturnType<ShellNavigationValue["patch"]>;
  await act(async () => {
    first = window.nav().patch({ rosterSort: "name" });
    second = window.nav().patch({ calcPath: "a/b" });
  });
  await waitFor(() => expect(host.waiting).toHaveLength(1));
  await act(async () => {
    host.waiting[0]!("refuse");
    expect(await first).toMatchObject({ kind: "stayed", reason: "refused" });
  });
  // Mutant: a refusal clears the Place's whole optimistic row → the second change vanishes too.
  expect(fields()).toEqual({ calcPath: "a/b" });
  await waitFor(() => expect(host.waiting).toHaveLength(2));
  await act(async () => {
    host.waiting[1]!("apply");
    expect(await second).toMatchObject({ kind: "landed" });
  });
  expect(fields()).toEqual({ calcPath: "a/b" });
});
