import { useSessionAddress } from "#/chat/session-address";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { withTestHistory } from "#/shell/route-address.test-support";
import { createMemoryEntryHistory } from "#/shell/router-entry-history";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { host, seedPlaces, shellTestPorts } from "#/shell/kernel-places.test-support";
import { OpenOwnerContext } from "#/machine/context";
import { inertOpenOwner } from "#/machine/open-owner.test-support";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { route as declareRoute, scrollBody } from "@pe/web-kernel/route/typed-route";
import { module as familiesDeclaration } from "../families/route";
import { routeRegistry } from "#/route/registry";
import { peReadings } from "#/host/resource-stream";
import * as catalogClient from "#/host/catalog-client";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { systemCode } from "@pe/ducts-web/identity";
import { namesOf } from "@pe/web-kernel/route/typed-route";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import type { RouteFingerprint } from "@pe/agent-contracts";
import { TypedShell } from "../shell/typed-shell";
// @vitest-environment jsdom
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { BridgeSessionsListData } from "@pe/host-contracts/operation-types";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import {
  address,
  readingKey,
  routeAddress,
  type ThreadTab,
  type WorkKey,
} from "@pe/agent-contracts";
import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry, routeSearch } from "#/shell/owner";
import { R4Frame } from "#/frame/r4";
import { registerBuiltinContributions } from "../shell/builtin-contributions";

// The dock leases its chat route through the contribution registry, as in __root.
registerBuiltinContributions();
import { RouteVisibility, useRouteCurrent } from "@pe/web-kernel/route/activity";
import { admittedRouterAddress } from "#/shell/typed-address";
import { searchCodec } from "#/route/address-transport";
import { SHOWN, urlSettled } from "#/test-journey";
import {
  ShellKernelRoot,
  ShellNavigation,
  RestoreShellPage,
  useShellNavigation,
} from "#/shell/kernel-root";

const ducts: ThreadTab = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  route: "duct-systems",
  link: routeAddress("duct-systems").link({ system: { kind: "ids", ids: [systemCode("S1")] } }),
  at: "2026-10-24T00:00:00.000Z",
};
// Three Places on the one tool, each on its own document and its own non-default Page.
const DOC_A = address("C:/Jobs/Level A.rvt"),
  DOC_B = address("C:/Jobs/Level B.rvt");
const place = (id: string, system: string, selected: string, target: string): ThreadTab => ({
  id,
  route: "duct-systems",
  link: routeAddress("duct-systems").link(
    {
      system: { kind: "ids", ids: [systemCode(system)] },
      selected: [{ kind: "focus", id: selected }],
    } as never,
    {
      target,
    },
  ),
  at: "2026-10-24T00:00:00.000Z",
});
const tabA = place("aaaaaaaa-0000-4000-8000-00000000000a", "SA", "101", fixtureDocumentKey(DOC_A));
const tabB = place("aaaaaaaa-0000-4000-8000-00000000000b", "SB", "202", fixtureDocumentKey(DOC_B));
const tabOpen = place(
  "aaaaaaaa-0000-4000-8000-00000000000c",
  "SO",
  "303",
  fixtureDocumentKey("s1/o1"),
);
const seeded = [ducts, tabA, tabB, tabOpen];
const places = () => host.read() as ThreadTab[];
const hostEvents = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>();
  return { listeners, emit: (event: unknown) => [...listeners].forEach((each) => each(event)) };
});
vi.mock("../shell/typed-shell", async (actual) => {
  const real = await actual<typeof import("../shell/typed-shell")>();
  const { RouteBand } = await import("../navigation/route-controls");
  return {
    ...real,
    TypedShell: (props: Parameters<typeof real.TypedShell>[0]) =>
      props.module.spec.key === "chat" ? (
        <>
          <RouteBand route="chat">
            <span data-slot="situation-band">Pea controls</span>
          </RouteBand>
          <div data-chat-probe="" />
        </>
      ) : (
        <real.TypedShell {...props} />
      ),
  };
});
vi.mock("#/host/resource-stream", async (actual) => {
  const { useEffect } = await import("react");
  const real = await actual<typeof import("#/host/resource-stream")>();
  // Readings are quiet here: no stream subscription leaves the test.
  real.peReadings.subscribe = () => () => {};
  return {
    ...real,
    useHostEvents: (enabled: boolean, onEvent: (event: unknown) => void) =>
      useEffect(() => {
        if (!enabled) return;
        hostEvents.listeners.add(onEvent);
        return () => void hostEvents.listeners.delete(onEvent);
      }, [enabled, onEvent]),
  };
});
const inventory = vi.hoisted((): { sessions: BridgeSessionsListData["sessions"] } => ({
  sessions: [],
}));
vi.mock("#/host/resource-state", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-state")>()),
  useReading: () => ({ state: "pending" }),
  useInventory: () => ({ state: "ready", observation: inventory }),
}));

const viewReceipt = { revision: 1, mountEpoch: "77777777-7777-4777-8777-777777777777" };
const call = vi.hoisted(() =>
  vi.fn(async (door: unknown, ..._: unknown[]) =>
    door === "view.mount" || door === "view.publish" ? viewReceipt : {},
  ),
);
vi.mock("#/host/pe-client", () => ({ peClient: { call } }));

// The retention/lease witness uses the typed Page contract without acquiring native evidence or Work.
const familiesProbe = declareRoute({
  ...familiesDeclaration.spec,
  needs: "browser",
  core: undefined,
  edits: undefined,
  verbs: {},
  band: [],
  panes: {
    probe: {
      title: "Probe",
      purpose: "Retention proof",
      body: "scroll",
      draw: (ctx) => scrollBody(<output data-families-probe="">{ctx.page.read().focus}</output>),
    },
  },
});
function FamiliesProbe() {
  return (
    <TypedShell
      module={familiesProbe}
      fingerprint={workFingerprintSchema.parse(`builtin-closure:${"0".repeat(64)}`)}
    />
  );
}

let mounts = 0;
let bodyCurrent: (() => boolean) | null = null;
function DuctsProbe() {
  useState(() => ++mounts);
  bodyCurrent = useRouteCurrent();
  const system = useRouterState({
    select: (state) => routeAddress("duct-systems").read(state.location.search).page.system,
  });
  return (
    <output data-ducts-probe="">
      {system.kind === "all" ? "all" : (namesOf(system) as string[]).join(" + ")}
    </output>
  );
}

beforeEach(async () => {
  mounts = 0;
  inventory.sessions = [];
  call.mockReset();
  call.mockImplementation(async (door) =>
    door === "view.mount" || door === "view.publish" ? viewReceipt : {},
  );
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  await seedPlaces(seeded);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let fansRoute: { typed: TypedRoute; workFingerprint: RouteFingerprint } | null = null;
function FansProbe() {
  const route = fansRoute;
  if (!route) throw Error("Fans must be admitted before the router mounts");
  return <TypedShell module={route.typed} fingerprint={route.workFingerprint} />;
}
let commands: ReturnType<typeof useShellNavigation>;
let openSession: ReturnType<typeof useSessionAddress>["open"];
function CommandsProbe() {
  commands = useShellNavigation();
  openSession = useSessionAddress().open;
  return null;
}
function shellCommands() {
  if (!commands) throw Error("Shell navigation has not mounted");
  return commands;
}
async function mount(entry = "/pea?thread=T", strict = false, restore = false, validate = false) {
  if (entry.startsWith("/fans")) {
    const { admit } =
      await import("../../../../tests/journey-fixtures/fans-witness.test-support.ts");
    fansRoute = (await admit()).presenter;
  }
  const root = createRootRoute({
    // The app root's search reader (routes/__root.tsx), so router-built hrefs match the app's.
    ...(validate ? { validateSearch: routeSearch } : {}),
    component: () => (
      <ShellKernelRoot {...shellTestPorts}>
        {restore && <RestoreShellPage />}
        <ShellNavigation>
          <CommandsProbe />
          <OpenOwnerContext value={inertOpenOwner}>
            <R4Frame renderRoute={(body) => body}>{null}</R4Frame>
          </OpenOwnerContext>
        </ShellNavigation>
      </ShellKernelRoot>
    ),
  });
  const routes = [
    createRoute({ getParentRoute: () => root, path: "/pea" }),
    createRoute({ getParentRoute: () => root, path: "/duct-systems", component: DuctsProbe }),
    createRoute({ getParentRoute: () => root, path: "/families", component: FamiliesProbe }),
    createRoute({ getParentRoute: () => root, path: "/fans", component: FansProbe }),
    createRoute({
      getParentRoute: () => root,
      path: "/bind",
      component: () => {
        const { module, fingerprint } = routeRegistry.bind!;
        return <TypedShell module={module} fingerprint={fingerprint} />;
      },
    }),
  ];
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryEntryHistory({ initialEntries: [entry] }),
    ...(validate ? searchCodec : {}),
  });
  await router.load();
  const tree = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await waitFor(() => expect(document.querySelector('[data-pane-id="end"]')).toBeTruthy());
  return router;
}
function openPlaces() {
  fireEvent.click(screen.getByRole("button", { name: /^Tool: / }));
  return screen.getByRole("listbox", { name: "Places and tools" });
}
function pressPlace(name: string) {
  fireEvent.click(within(openPlaces()).getByRole("option", { name: new RegExp("^" + name) }));
}
function pressPlaceId(id: string) {
  const row = openPlaces().querySelector<HTMLElement>('[data-key="' + id + '"]');
  if (!row) throw Error("Place picker did not draw " + id);
  fireEvent.click(row);
}

const tools = () => document.querySelector<HTMLElement>('[data-pane-id="end"]')!;
/** With no tool up the tools pane is the whole desk, never a folded rail (frame/desk). */
const deskReach = () => tools().querySelector<HTMLElement>("[data-desk]")?.dataset.reach;

test("the sentence opens the document list, walks to the tool and back, and retargets the Place", async () => {
  const session = "fixture-session";
  const entries = ["Level One", "Level Two"].map((title, index) => {
    const openId = "model-" + index;
    return {
      title,
      openId,
      key: fixtureDocumentKey(title),
      fence: fixtureFence({ openId }),
      isActive: index === 0,
      isFamilyDocument: false,
      address: null,
      projectHome: null,
    };
  });
  inventory.sessions = [
    {
      sessionId: session,
      connected: true,
      openDocumentCount: entries.length,
      processId: null,
      custody: null,
      openDocuments: entries,
    },
  ];
  const router = await mount("/duct-systems", false, false, true);
  const person = userEvent.setup();
  const documentDoor = screen.getByRole("button", { name: "Choose a document" });
  expect(documentDoor.closest("[data-sentence]")).not.toBeNull();
  await person.click(documentDoor);
  const documents = () => screen.getByRole("listbox", { name: /Open documents/ });
  expect(within(documents()).getByRole("option", { name: /^Level One/ })).toBeTruthy();
  await person.tab();
  expect(screen.getByRole("listbox", { name: "Places and tools" })).toBeTruthy();
  await person.tab({ shift: true });
  await person.click(within(documents()).getByRole("option", { name: /^Level Two/ }));
  await waitFor(() => expect(search(router).target).toBe(entries[1]?.key));
  expect(screen.queryByRole("listbox", { name: /Open documents/ })).toBeNull();
});

test("the dock puts each route control block at the foot of its sheet and draws no Pea context row", async () => {
  await mount("/fans?fixture=layout");
  const pea = document.querySelector('[data-pane-id="start"]')!;
  const band = pea.querySelector('[data-slot="situation-band"]')!;
  expect(band).not.toBeNull();
  expect(band.closest("[data-r4-block]")).not.toBeNull();
  await waitFor(() => expect(tools().querySelector('[data-slot="situation-band"]')).not.toBeNull());
  expect(
    tools().querySelector('[data-slot="situation-band"]')!.closest("[data-r4-block]"),
  ).not.toBeNull();
  expect(screen.queryByLabelText("Pea context")).toBeNull();
});

test("a Place pick puts the tool up off the whole desk; a Work press restores its Page without a remount", async () => {
  await seedPlaces([
    {
      ...ducts,
      link: routeAddress("duct-systems").link(
        { system: { kind: "ids", ids: [systemCode("S1")] } },
        { work: "w1" },
      ),
    },
  ]);
  const router = await mount();
  expect(deskReach()).toBe("whole");
  pressPlaceId(ducts.id);
  await waitFor(() => expect(router.state.location.pathname).toBe("/duct-systems"));
  await waitFor(() => expect(screen.getByText("S1")).toBeTruthy());
  expect(deskReach()).not.toBe("whole");
  expect(screen.getByRole("button", { name: /^Tool: / })).toBeTruthy();
  expect(mounts).toBe(1);

  await act(() => router.navigate({ to: "/pea", search: { thread: "T" } } as never));
  expect(deskReach()).toBe("whole");
  await act(() =>
    shellCommands().work("T", "duct-systems", {
      key: { binding: "workspace", route: "duct-systems", target: null, work: "w1" },
      url: "/duct-systems?work=w1",
      reason: null,
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/duct-systems"));
  expect(shown(router).system).toBe("S1");
  // A Work press is outside the tools bar: focus lands on the tool's pane.
  expect(document.activeElement).toBe(tools());
  expect(document.querySelector("[data-chat-probe]")).toBeTruthy();
  expect(mounts).toBe(1);
});

// Host-shaped `work.resume` answers: the browser matches its own Places by the Work key.
const resume = (key: WorkKey, url = "/duct-systems") => ({ key, url, reason: null });
const shown = (router: Awaited<ReturnType<typeof mount>>) => ({
  path: router.state.location.pathname,
  system: (() => {
    const subject = routeAddress("duct-systems").read(router.state.location.search).page.system;
    return subject.kind === "all" ? "all" : (namesOf(subject) as string[]).join(" + ");
  })(),
  selected: routeAddress("duct-systems")
    .read(router.state.location.search)
    .page.selected.map((item) => item.id)
    .join(","),
  target: (router.state.location.search as { target?: string }).target,
  tab: (router.state.location.state as { __peRouteTab?: { id: string } }).__peRouteTab?.id ?? null,
});
const press = (resumed: ReturnType<typeof resume>) =>
  act(() => shellCommands().work("T", "duct-systems", resumed));

test("two documents on one tool: each Work's match restores its own tab's Page and id", async () => {
  const router = await mount();
  // The host's base url never wins over the Place it matched.
  await press(
    resume(
      { binding: "document", route: "duct-systems", target: fixtureDocumentKey(DOC_B) },
      "/duct-systems?system=base",
    ),
  );
  await waitFor(() =>
    expect(shown(router)).toMatchObject({
      system: "SB",
      tab: "aaaaaaaa-0000-4000-8000-00000000000b",
    }),
  );
  expect(shown(router).selected).toBe("202");
  await press(
    resume(
      { binding: "document", route: "duct-systems", target: fixtureDocumentKey(DOC_A) },
      "/duct-systems?system=base",
    ),
  );
  await waitFor(() =>
    expect(shown(router)).toMatchObject({
      system: "SA",
      tab: "aaaaaaaa-0000-4000-8000-00000000000a",
    }),
  );
  expect(shown(router).selected).toBe("101");
});

test("no Work-key match opens a new Place; Places are never guessed by route", async () => {
  const router = await mount();
  const key = {
    binding: "document",
    route: "duct-systems",
    target: fixtureDocumentKey(address("C:/Jobs/Level C.rvt")),
  } as const;
  await press(
    resume(
      key,
      routeAddress("duct-systems").link({ system: { kind: "ids", ids: [systemCode("SC")] } }),
    ),
  );
  await waitFor(() => expect(shown(router)).toMatchObject({ path: "/duct-systems", system: "SC" }));
  expect(seeded.map((tab) => tab.id)).not.toContain(shown(router).tab);
});

const search = (router: Awaited<ReturnType<typeof mount>>) =>
  router.state.location.search as Record<string, string | undefined>;
const hostCalls = (name: string) => call.mock.calls.filter(([door]) => door === name);
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

test("an actual admitted standalone Fans Place enrolls without a chat or native host call", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  // JSON string codec text (plain, empty, numeric-looking) survives the history tag's state write.
  const strings = {
    stage: JSON.stringify("calc"),
    context: JSON.stringify("glass"),
    inputSort: JSON.stringify(""),
    calcPath: JSON.stringify("8081605"),
  };
  const router = await mount(
    `/fans?fixture=layout&contextRadiusFt=15&${new URLSearchParams(strings)}`,
    true,
  );
  const body = document.querySelector<HTMLElement>("[data-route-tab]")!;
  await waitFor(() => expect(shown(router).tab).not.toBeNull());
  expect(document.querySelector("[data-route-tab]")).toBe(body);
  expect(body.dataset.routeTab).toBe(shown(router).tab);
  expect(router.state.location.pathname).toBe("/fans");
  expect(search(router).thread).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
  expect(places()).toEqual([expect.objectContaining({ route: "fans" })]);
  expect(places()[0]!.link).toContain("fixture=layout");
  // New enrollment must preserve the actual admitted object codec, never the old comma list.
  await waitFor(() =>
    expect(
      JSON.parse(new URL(places()[0]!.link, "http://place.invalid").searchParams.get("fan")!),
    ).toEqual({ kind: "ids", ids: [] }),
  );
  const kept = (href: string) =>
    Object.fromEntries(
      Object.keys(strings).map((key) => [
        key,
        new URL(href, "http://place.invalid").searchParams.get(key),
      ]),
    );
  expect((router.history.location.state as { __peRouteTab?: unknown }).__peRouteTab).toBeTruthy();
  expect(kept(router.history.location.href)).toEqual(strings);
  expect(kept(places()[0]!.link)).toEqual(strings);
  expect(hostEvents.listeners.size).toBe(0);
  const placeId = places()[0]!.id;
  await act(() => router.navigate({ to: "/pea", search: { thread: "T" } } as never));
  expect(deskReach()).toBe("whole");
  pressPlace("Fans");
  await waitFor(() => expect(router.state.location.pathname).toBe("/fans"));
  expect(router.state.location.search).toMatchObject({ thread: "T", contextRadiusFt: 15 });
  expect(
    new URL(router.history.location.href, "http://place.invalid").searchParams.get(
      "contextRadiusFt",
    ),
  ).toBe("15");
  expect(shown(router).tab).toBe(placeId);
  expect(kept(router.history.location.href)).toEqual(strings);
});

test("a bare entry after this window enrolled a Place is restored from it, never retargets it", async () => {
  await seedPlaces([]);
  const router = await mount("/fans?fixture=layout&contextRadiusFt=15", false, true);
  await waitFor(() => expect(shown(router).tab).not.toBeNull());
  const [enrolled] = places();
  const radius = (link: string) =>
    new URL(link, "http://place.invalid").searchParams.get("contextRadiusFt");
  expect(radius(enrolled!.link)).toBe("15");
  // A new, untagged entry on the same path, as a link or a typed address reaches it.
  await act(() => router.history.push("/fans?fixture=layout"));
  await settle();
  await waitFor(() => expect(shown(router).tab).toBe(enrolled!.id));
  expect(places().map(({ id, link }) => [id, radius(link)])).toEqual([[enrolled!.id, "15"]]);
  expect(
    new URL(router.history.location.href, "http://place.invalid").searchParams.get(
      "contextRadiusFt",
    ),
  ).toBe("15");
});

test("an admitted Place keeps its codec bytes through open, switch, bare URL restore, Back and reload", async () => {
  // Object, list, numeric, numeric-looking string, empty string, plain string and literal-percent
  // values: each one the legacy codec or TanStack's parse/stringify re-encoded (`%257B`, `"{..}"`)
  // or unquoted (`"glass"` -> `glass`) before the admitted owner could read it.
  const fan = JSON.stringify({
    kind: "ids",
    ids: [
      stableFanKey({ uniqueId: "MUAS-1 50%", portIndex: 2 }),
      stableFanKey({ uniqueId: "8081605-uid", portIndex: 0 }),
    ],
  });
  const rosterSearch = JSON.stringify({ keywords: "100%25 off", pills: [], v: 1 });
  const page = {
    fixture: "layout",
    fan,
    rosterSearch,
    contextRadiusFt: "15",
    stage: JSON.stringify("calc"),
    context: JSON.stringify("glass"),
    inputSort: JSON.stringify(""),
    calcPath: JSON.stringify("8081605"),
  };
  const link = `/fans?${new URLSearchParams(page)}`;
  const fans: ThreadTab = {
    id: "aaaaaaaa-0000-4000-8000-0000000000f0",
    route: "fans",
    link,
    at: ducts.at,
  };
  await seedPlaces([ducts, fans]);
  // Raw `key=value` pairs, never decoded: byte equality, order-free, the shell's own keys aside.
  const pairs = (query: string) =>
    query
      .replace(/^\?/, "")
      .split("&")
      .filter((pair) => pair && !/^(thread|shell)=/.test(pair))
      .sort();
  let router = await mount("/fans?fixture=layout", false, true);
  const held = async () => {
    await waitFor(() => expect(router.state.location.pathname).toBe("/fans"));
    await settle();
    const raw = new URL(router.history.location.href, "http://place.invalid").searchParams;
    expect(Object.fromEntries(Object.keys(page).map((key) => [key, raw.get(key)]))).toEqual(page);
    expect(pairs(router.history.location.search)).toEqual(
      pairs(new URL(link, "http://p.invalid").search),
    );
    expect(places().find((tab) => tab.route === "fans")!.link).toBe(link);
    expect(document.body.textContent).not.toMatch(/malformed/i);
  };
  // A bare URL with no history tag restores the Place from memory; its history tag keeps the bytes.
  await held();
  // Reusing the existing Place (the app's tool entry) keeps its bytes; no legacy re-canonicalization.
  await act(() => router.navigate({ to: "/pea", search: { thread: "T" } } as never));
  await act(() => shellCommands().open("fans"));
  await held();
  // Tab switch away and back, then Back and Forward through history.
  pressPlaceId(ducts.id);
  await waitFor(() => expect(router.state.location.pathname).toBe("/duct-systems"));
  pressPlace("Fans");
  await held();
  await act(() => router.history.back());
  await waitFor(() => expect(router.state.location.pathname).toBe("/duct-systems"));
  await act(() => router.history.forward());
  await held();
  // Reload: a fresh router mounts on the same address and must not canonicalize its bytes.
  const href = router.history.location.href;
  cleanup();
  router = await mount(href, false, true);
  await held();
});

test("(b)(c) switching conversation lands on /pea on the whole desk, opens no tool, and leaves Places and their ?target unchanged", async () => {
  const router = await mount("/duct-systems?thread=T&target=C%3A%2FModels%2FOffice.rvt");
  await settle();
  const before = places();
  await act(() => router.navigate({ to: "/pea", search: { thread: "U" } } as never));
  await settle();
  expect(router.state.location.pathname).toBe("/pea");
  expect(search(router).target).toBeUndefined();
  expect(deskReach()).toBe("whole");
  expect(places()).toEqual(before);
});

test("(d) first Send preserves the current Place and its Work link", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const router = await mount("/duct-systems?target=C%3A%2FModels%2FOffice.rvt");
  await settle();
  const mounted = mounts;
  const placeId = shown(router).tab;
  act(() => host.seedThreads(["T", "U", "NEW"]));
  try {
    await act(() => openSession(SessionRef.make("NEW"), true));
    await settle();
    expect(router.state.location.pathname).toBe("/duct-systems");
    expect(search(router)).toMatchObject({ thread: "NEW", target: "C:/Models/Office.rvt" });
    expect(mounts).toBe(mounted);
    expect(shown(router).tab).toBe(placeId);
    expect(shellCommands().workLink()).toContain("/duct-systems");
  } finally {
    act(() => host.seedThreads(["T", "U"]));
  }
});

test("(e) a Work press from another thread's row keeps the selected ?thread", async () => {
  const router = await mount("/pea?thread=T");
  await press(
    resume(
      { binding: "document", route: "duct-systems", target: fixtureDocumentKey(DOC_B) },
      "/duct-systems?system=base",
    ),
  );
  await waitFor(() =>
    expect(shown(router)).toMatchObject({
      system: "SB",
      tab: "aaaaaaaa-0000-4000-8000-00000000000b",
    }),
  );
  expect(search(router).thread).toBe("T");
});

test("a pasted URL for Work B activates B and never overwrites Work A's Place", async () => {
  const router = await mount(tabB.link);
  await settle();
  expect(shown(router).tab).toBe("aaaaaaaa-0000-4000-8000-00000000000b");
  expect(places().find((tab) => tab.id === "aaaaaaaa-0000-4000-8000-00000000000a")).toEqual(tabA);
});

test("route-view-open: same binding keeps the Page and tags the command; another thread is ignored", async () => {
  const router = await mount("/pea?thread=T");
  await settle();
  const commandId = "11111111-1111-4111-8111-111111111111";
  const base = routeAddress("duct-systems").link(undefined, {
    target: routeAddress("duct-systems").read(
      Object.fromEntries(new URL(tabA.link, "http://x").searchParams),
    ).carry.target,
  });
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "U",
      link: base,
      commandId,
    }),
  );
  await settle();
  expect(router.state.location.pathname).toBe("/pea");
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "T",
      link: base,
      commandId,
    }),
  );
  await waitFor(() =>
    expect(shown(router)).toMatchObject({
      tab: "aaaaaaaa-0000-4000-8000-00000000000a",
      system: "SA",
      selected: "101",
    }),
  );
  expect(
    (router.state.location.state as { __peViewOpenCommandId?: string }).__peViewOpenCommandId,
  ).toBe(commandId);
  // An ordinary human move clears it.
  pressPlaceId(tabB.id);
  await waitFor(() => expect(shown(router).tab).toBe("aaaaaaaa-0000-4000-8000-00000000000b"));
  expect(
    (router.state.location.state as { __peViewOpenCommandId?: string }).__peViewOpenCommandId,
  ).toBeUndefined();
});

test.each(["", "#circuits"])("a Bind iframe needs the requested scope (hash %j)", async (hash) => {
  const reading = vi.spyOn(peReadings, "subscribe").mockImplementation((request, deliver) => {
    if (request.kind === "publication")
      deliver({
        kind: "snapshot",
        key: readingKey(request),
        value: { generation: request.generation, version: 0, state: "absent" },
      });
    return () => {};
  });
  const compose = vi.spyOn(catalogClient, "callCompose").mockResolvedValue({
    key: "bind.picker",
    generation: 0,
    version: 1,
    state: "current",
    value: {
      data: { inventory: { sessions: [] }, pages: [] },
      evaluation: "bind-fixture",
      inputs: "bind-fixture",
      works: [],
      trace: [],
      coverage: { requested: [], covered: [], unknown: [], refused: [] },
      origin: null,
      freshness: "current",
    },
  });
  onTestFinished(() => {
    reading.mockRestore();
    compose.mockRestore();
  });
  const router = await mount("/pea?thread=T", false, false, true);
  await settle();
  const route = "page:@project-pod/pages/report";
  const path = "/pages/project-pod--report/";
  const link =
    path + "?" + new URLSearchParams({ target: fixtureDocumentKey(DOC_A), session: "S1" });
  const commandId = "11111111-1111-4111-8111-111111111111";
  const event = { type: "route-view-open", route, link, commandId, acknowledge: true };
  const opened = () => call.mock.calls.filter(([door]) => door === "capabilities.opened");
  act(() => hostEvents.emit({ ...event, thread: "U" }));
  act(() => hostEvents.emit({ ...event, thread: "T", link: link + "&other=1" }));
  await settle();
  expect(router.state.location.pathname).toBe("/pea");

  act(() => hostEvents.emit({ ...event, thread: "T" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/bind"));
  const frame = await screen.findByTitle<HTMLIFrameElement>("Page project-pod--report");
  const src = new URL(frame.src);
  expect(src.pathname).toBe(path);
  expect(Object.fromEntries(src.searchParams)).toEqual({
    target: fixtureDocumentKey(DOC_A),
    session: "S1",
  });
  const loaded = new DOMParser().parseFromString(
    `<meta name="pe-page" content="${route}">`,
    "text/html",
  );
  Object.defineProperty(frame, "contentDocument", { value: loaded });
  Object.defineProperty(loaded, "readyState", { value: "complete" });
  const wrongSessionUrl = vi.fn(
    () => new URL(link.replace("session=S1", "session=S2") + hash, window.location.href).href,
  );
  Object.defineProperty(loaded, "URL", {
    configurable: true,
    get: wrongSessionUrl,
  });
  await waitFor(() => expect(wrongSessionUrl).toHaveBeenCalled());
  expect(opened()).toEqual([]);
  Object.defineProperty(loaded, "URL", { value: new URL(link + hash, window.location.href).href });
  await waitFor(() =>
    expect(opened()).toEqual([["capabilities.opened", { body: { commandId, thread: "T" } }]]),
  );
});

test("route-view-open on a face unfolds the tools, shows the Tutorial in front, and the Place's link keeps no face", async () => {
  const router = await mount("/pea?thread=T");
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Fold tools" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Expand tools" })).toBeTruthy());
  const base = routeAddress("duct-systems").link(undefined, {
    target: routeAddress("duct-systems").read(
      Object.fromEntries(new URL(tabA.link, "http://x").searchParams),
    ).carry.target,
  });
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "T",
      link: base,
      commandId: "22222222-2222-4222-8222-222222222222",
      facing: "tutorial",
    }),
  );
  await waitFor(() => expect(shown(router).tab).toBe("aaaaaaaa-0000-4000-8000-00000000000a"));
  expect(new URLSearchParams(router.state.location.searchStr).get("facing")).toBe("tutorial");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Expand tools" })).toBeNull());
  expect(screen.getByRole("button", { name: /^Back to .*\(Alt\+\/\)$/ })).toBeTruthy();
  expect(places().some((tab) => new URL(tab.link, "http://x").searchParams.has("facing"))).toBe(
    false,
  );
  // A second open of the same Place, then the person folds the tools: Back replays the first
  // command, which never undoes that fold.
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "T",
      link: base,
      commandId: "33333333-3333-4333-8333-333333333333",
    }),
  );
  await waitFor(() =>
    expect(new URLSearchParams(router.state.location.searchStr).get("facing")).toBeNull(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Fold tools" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Expand tools" })).toBeTruthy());
  await act(() => router.history.back());
  await waitFor(() =>
    expect(new URLSearchParams(router.state.location.searchStr).get("facing")).toBe("tutorial"),
  );
  expect(screen.getByRole("button", { name: "Expand tools" })).toBeTruthy();
});

test("route-view-open with a new binding opens a default Page and borrows no visible target", async () => {
  await seedPlaces([tabA]);
  const router = await mount(`${tabA.link}&thread=T`);
  await settle();
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "T",
      link: "/duct-systems",
      commandId: "22222222-2222-4222-8222-222222222222",
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/duct-systems"));
  expect(search(router).target).toBeUndefined();
  expect(search(router).system).toBeUndefined();
  expect(shown(router).tab).not.toBe(tabA.id);
});

test("the closed-Work band follows the Place a press opened, with no chat selected, and not another Place", async () => {
  const router = await mount("/pea");
  await act(() =>
    shellCommands().work(
      "OTHER",
      "duct-systems",
      resume({ binding: "document", route: "duct-systems", target: fixtureDocumentKey(DOC_A) }),
      { documentId: "doc-a", document: "Level A.rvt", intent: "Size A", unfinished: 1 },
    ),
  );
  await waitFor(() => expect(document.querySelector("[data-closed-work]")).toBeTruthy());
  expect(search(router).thread).toBeUndefined();
  pressPlaceId(tabB.id);
  await waitFor(() => expect(shown(router).tab).toBe(tabB.id));
  expect(document.querySelector("[data-closed-work]")).toBeNull();
});

test("an explicit open's command id clears when the thread association changes", async () => {
  await seedPlaces([]);
  const router = await mount("/pea?thread=T");
  await settle();
  const commandId = "33333333-3333-4333-8333-333333333333";
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "duct-systems",
      thread: "T",
      link: "/duct-systems",
      commandId,
    }),
  );
  const command = () =>
    (router.state.location.state as { __peViewOpenCommandId?: string }).__peViewOpenCommandId;
  await waitFor(() => expect(command()).toBe(commandId));
  await act(() =>
    router.navigate({
      to: "/duct-systems",
      search: { ...search(router), thread: "U" },
      state: router.state.location.state,
      replace: true,
    } as never),
  );
  await waitFor(() => expect(command()).toBeUndefined());
  expect(router.state.location.pathname).toBe("/duct-systems");
});

test("a saved DocumentKey Place keeps its id under StrictMode, /pea and a cross-row Work press", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  // The bytes a writer saves (host navigation.ts resume link); a restore matches saved bytes exactly.
  const key = fixtureDocumentKey("project:file:c:/models/office.rvt");
  const link = routeAddress("duct-systems").link(
    { system: { kind: "ids", ids: [systemCode("Office retained page")] } },
    {
      target: key,
    },
  );
  // New enrollment is exercised above through actual Fans admission. This tests saved-Place rebinding.
  await seedPlaces([{ ...ducts, link }]);
  const router = await mount(link, true);
  await waitFor(() => expect(shown(router).tab).not.toBeNull());
  await settle();
  const id = shown(router).tab;
  expect(places()).toHaveLength(1);
  expect(places()[0]!.id).toBe(id);
  await act(() => router.navigate({ to: "/pea", search: { thread: "U" } } as never));
  await settle();
  await act(() =>
    shellCommands().work(
      "OTHER",
      "duct-systems",
      resume(
        {
          binding: "document",
          route: "duct-systems",
          target: key,
        },
        `/duct-systems?target=${encodeURIComponent(key)}`,
      ),
    ),
  );
  await waitFor(() => expect(shown(router).path).toBe("/duct-systems"));
  await settle();
  expect(shown(router)).toMatchObject({ tab: id, system: "Office retained page" });
  expect(search(router).thread).toBe("U");
  expect(places()).toHaveLength(1);
});

test("after a cross-row Work press the retained body is current again under the {id, route} tag", async () => {
  const router = await mount(tabB.link);
  await waitFor(() => expect(shown(router).tab).toBe(tabB.id));
  await act(() => router.navigate({ to: "/pea", search: { thread: "U" } } as never));
  await settle();
  expect(bodyCurrent!()).toBe(false);
  await press(
    resume(
      { binding: "document", route: "duct-systems", target: fixtureDocumentKey(DOC_B) },
      "/duct-systems?system=base",
    ),
  );
  await waitFor(() => expect(shown(router)).toMatchObject({ tab: tabB.id, system: "SB" }));
  expect(mounts).toBe(1);
  expect(bodyCurrent!()).toBe(true);
});

test("a Pea open of a new tool keeps its first lease instance, and a set against it is acknowledged", async () => {
  let finishPublish: ((value: typeof viewReceipt) => void) | undefined;
  call.mockImplementation(async (door) => {
    if (door === "view.mount" && !finishPublish)
      return await new Promise<typeof viewReceipt>((resolve) => {
        finishPublish = resolve;
      });
    return door === "view.mount" || door === "view.publish" ? viewReceipt : {};
  });
  const router = await mount("/pea?thread=T", true);
  await settle();
  act(() =>
    hostEvents.emit({
      type: "route-view-open",
      route: "families",
      thread: "T",
      link: "/families",
      commandId: "44444444-4444-4444-8444-444444444444",
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/families"));
  await waitFor(() => expect(hostCalls("view.mount").length).toBeGreaterThan(0));
  await settle();
  const leases = () =>
    new Set(
      [...hostCalls("view.mount"), ...hostCalls("view.publish")].map(
        ([, input]) => (input as { body: { instance: string } }).body.instance,
      ),
    );
  const [instance] = [...leases()];
  act(() =>
    hostEvents.emit({
      type: "route-view-intent",
      route: "families",
      thread: "T",
      instance,
      mountEpoch: viewReceipt.mountEpoch,
      commandId: "55555555-5555-4555-8555-555555555555",
      revision: 1,
      patch: {
        focus: routeAddress("families").agent.write({ focus: 'name:["Family","Type"]#field:Name' })
          .focus!,
      },
    }),
  );
  expect(hostCalls("view.ack")).toEqual([]);
  await act(async () => finishPublish!(viewReceipt));
  await waitFor(() => expect(hostCalls("view.ack").length).toBe(1));
  await settle();
  expect((hostCalls("view.ack")[0]![1] as { body: unknown }).body).not.toHaveProperty("refusal");
  expect(hostCalls("view.remove")).toEqual([]);
  expect(leases()).toEqual(new Set([instance]));
  expect(places().some((tab) => tab.route === "families")).toBe(true);
  expect(document.querySelector("[data-families-probe]")?.textContent).toBe(
    'name:["Family","Type"]#field:Name',
  );
});

test("after first-Send promotion and a chat pick, a Pea open keeps one lease and one Place", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const router = await mount("/duct-systems?target=C%3A%2FModels%2FOffice.rvt");
  await settle();
  act(() => host.seedThreads(["T", "U", "NEW"]));
  try {
    await act(() => openSession(SessionRef.make("NEW"), true));
    await settle();
    await act(() => router.navigate({ to: "/pea", search: { thread: "NEW" } } as never));
    await settle();
    act(() =>
      hostEvents.emit({
        type: "route-view-open",
        route: "families",
        thread: "NEW",
        link: "/families",
        commandId: "66666666-6666-4666-8666-666666666666",
      }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/families"));
    await waitFor(() => expect(hostCalls("view.mount").length).toBeGreaterThan(0));
    await settle();
    await settle();
    expect(hostCalls("view.remove")).toEqual([]);
    expect(places().filter((tab) => tab.route === "families")).toHaveLength(1);
    expect(document.querySelector("[data-families-probe]")).not.toBeNull();
    expect(screen.getByRole("button", { name: /^Tool: Families/ })).toBeTruthy();
  } finally {
    act(() => host.seedThreads(["T", "U"]));
  }
});

test("a route picture link leaves the conversation pane open", async () => {
  await mount("/duct-systems?system=S1&picture=model");
  await waitFor(() => expect(tools().closest(".hidden")).toBeNull());
  expect(screen.queryByRole("button", { name: "Expand tools" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
  expect(bodyCurrent?.()).toBe(true);
});

test("subject availability does not fold an expanded Pea pane in the same Place", async () => {
  const { observeSubject } = await import("@pe/web-kernel/shell/subject");
  await mount("/fans?picture=%22model%22&fixture=layout");
  await settle();
  expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
  let withdraw = () => {};
  try {
    act(() => {
      withdraw = observeSubject("fans", {
        current: () => true,
        read: () => ({ ready: false, refusal: "Subject is rereading", label: "", link: null }),
        subscribe: () => () => {},
      });
    });
    await settle();
    expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
  } finally {
    act(() => withdraw());
  }
  expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
});

test("fan selection with picture pose preserves Pea open state and width", async () => {
  const router = await mount("/fans?fixture=layout");
  await settle();
  const dock = () =>
    [...document.querySelectorAll<HTMLElement>("[data-layout-split]")].find(
      (el) => el.dataset.layoutSplit === JSON.stringify(["route-dock", "start"]),
    )!;
  const size = dock().style.getPropertyValue("--pane-size");
  await act(() =>
    router.navigate({
      to: "/fans",
      search: {
        fixture: "layout",
        fan: JSON.stringify({ kind: "all" }),
        picture: JSON.stringify("model"),
      },
    } as never),
  );
  await settle();
  expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
  expect(dock().style.getPropertyValue("--pane-size")).toBe(size);
});

test("N-03 typed Fans retains a newly explicit pin when its resolved target is unchanged", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const router = await mount("/fans?fixture=layout");
  await waitFor(() => expect(places().some((tab) => tab.route === "fans")).toBe(true));
  const pin = fixtureDocumentKey("same/same");
  await act(async () => {
    const port = admittedRouterAddress(router.history),
      query = port.read();
    query.set("target", pin);
    port.write(query, "push");
  });
  await settle();
  expect(
    new URL(
      places().find((tab) => tab.route === "fans")!.link,
      "http://place.invalid",
    ).searchParams.get("target"),
  ).toBe(pin);
  await act(() => router.navigate({ to: "/$route", params: { route: "pea" } }));
  expect(deskReach()).toBe("whole");
  pressPlace("Fans");
  await waitFor(() => expect(router.state.location.pathname).toBe("/fans"));
  expect(
    new URL(router.history.location.href, "http://place.invalid").searchParams.get("target"),
  ).toBe(pin);
});

test("6.1 a reopened Place keeps an exact ?target, and its URL mark witnesses it", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const pin = fixtureDocumentKey("s1/o1");
  // The app root's search reader and the app router's codec (router.tsx).
  const router = await mount(
    `/fans?fixture=layout&target=${encodeURIComponent(pin)}`,
    false,
    false,
    true,
  );
  await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1));
  openPlaces();
  fireEvent.click(await screen.findByRole("button", { name: "Open another Place on this route" }));
  await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(2));
  openPlaces();
  fireEvent.click(screen.getAllByRole("button", { name: /^Close Fans/ })[0]!);
  await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1));
  await urlSettled();
  expect(new URLSearchParams(router.history.location.search).get("target")).toBe(pin);
  expect(
    places().map((tab) => new URL(tab.link, "http://tab.invalid").searchParams.get("target")),
  ).toEqual([pin]);
});

test("6.1 the URL mark appears only after the Place's URL write", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  let search = new URLSearchParams(),
    held: URLSearchParams | null = null;
  const listeners = new Set<() => void>();
  const port = withTestHistory({
    read: () => new URLSearchParams(search),
    write: (next: URLSearchParams) => {
      held = new URLSearchParams(next);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  });
  const flush = () => {
    search = held!;
    held = null;
    listeners.forEach((listener) => listener());
  };
  let pose: ((patch: { readId: string }) => unknown) | null = null;
  const probe = declareRoute({
    ...familiesProbe.spec,
    panes: {
      probe: {
        title: "Probe",
        purpose: "URL flush",
        body: "scroll",
        draw: (ctx) => {
          pose = ctx.page.pose;
          return scrollBody(<output>{ctx.page.read().readId}</output>);
        },
      },
    },
  });
  const root = createRootRoute({
    component: () => (
      <TypedShell
        module={probe}
        fingerprint={workFingerprintSchema.parse(`builtin-closure:${"0".repeat(64)}`)}
        address={port}
      />
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryEntryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
  );
  await urlSettled();
  act(() => void pose!({ readId: "r2" }));
  expect(held).not.toBeNull();
  expect(document.querySelector("[data-url-settled]")).toBeNull();
  act(flush);
  expect((await urlSettled()).textContent).toContain("r2");
});

test("6.1 two Places, one hidden: the shown copy is the only one that answers its name", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  await mount("/fans?fixture=layout");
  await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1), {
    timeout: 10_000,
  });
  openPlaces();
  fireEvent.click(await screen.findByRole("button", { name: "Open another Place on this route" }));
  await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(2), {
    timeout: 10_000,
  });
  // Count Place copies by the kernel pane's identity: a body may reuse the name (the roster's own
  // list section is "fans", which a CSS attribute match in jsdom takes for "Fans").
  const roster = '[data-slot="pane"][data-pane-id="calc-roster"]';
  await waitFor(() => expect(document.querySelectorAll(roster)).toHaveLength(2), {
    timeout: 10_000,
  });
  expect(screen.getAllByRole("region", { name: "Fans" })).toHaveLength(1);
  expect(document.querySelectorAll(`${roster}${SHOWN}`)).toHaveLength(1);
});

test("a targetless Fans Place asks for a document while inventory is pending", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const router = await mount("/fans");
  await screen.findByText("Choose an open document.");
  expect(screen.queryByText("Finding the open document")).toBeNull();
  expect(search(router).target).toBeUndefined();
});

test("6.1b a hidden Place's section carries no aria-busy while the document bind is pending", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const { admit } = await import("../../../../tests/journey-fixtures/fans-witness.test-support.ts");
  fansRoute = (await admit()).presenter;
  // The same pending bind as above (`useReading` is mocked pending), on a Place the dock hides.
  const root = createRootRoute({
    component: () => (
      <RouteVisibility.Provider value={false}>
        <FansProbe />
      </RouteVisibility.Provider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryEntryHistory({ initialEntries: ["/fans"] }),
  });
  await router.load();
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
  );
  await screen.findByText("Finding the open document");
  await settle();
  expect(document.querySelectorAll("[aria-busy]")).toHaveLength(0);
});

// D10 (implementor ruling 2026-11-13): a collapsed Pea pane stays collapsed across loads.
test("D10 a folded Pea pane is still folded after a remount, and an expanded one still expanded", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  const folded = () => screen.queryByRole("button", { name: "Expand pea" });
  await mount("/fans?fixture=layout");
  await settle();
  expect(folded()).toBeNull();
  const seam = [...document.querySelectorAll<HTMLElement>("[data-layout-split]")]
    .find((node) => node.dataset.layoutSplit === JSON.stringify(["route-dock", "start"]))
    ?.querySelector<HTMLElement>(':scope > div > [role="separator"]');
  if (!seam) throw Error("The outer sheet needs a resize seam");
  for (let step = 0; step < 24 && !folded(); step++) fireEvent.keyDown(seam, { key: "ArrowRight" });
  await waitFor(() => expect(folded()).not.toBeNull());
  cleanup();
  await mount("/fans?fixture=layout");
  await settle();
  expect(folded(), "a page load keeps Pea folded").not.toBeNull();
  fireEvent.click(folded()!);
  await waitFor(() => expect(folded()).toBeNull());
  cleanup();
  await mount("/fans?fixture=layout");
  await settle();
  expect(folded(), "a page load keeps Pea expanded").toBeNull();
}, 60_000);
