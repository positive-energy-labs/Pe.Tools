import { useSessionAddress } from "#/chat/session-address";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { openerAt, withTestHistory } from "#/shell/route-address.test-support";
import { createMemoryEntryHistory } from "@pe/web-kernel/shell/browser-address";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { host, seedPlaces, shellTestPorts } from "#/shell/kernel-places.test-support";
import { OpenOwnerContext } from "#/machine/context";
import { inertOpenOwner } from "#/machine/open-owner.test-support";
import { route as declareRoute, scrollBody } from "@pe/web-kernel/route/typed-route";
import { module as familiesDeclaration } from "../families/route";
import { workFingerprintSchema } from "@pe/agent-contracts";
import { systemCode } from "@pe/ducts-web/identity";
import { namesOf } from "@pe/web-kernel/route/typed-route";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import type { RouteFingerprint } from "@pe/agent-contracts";
import { TypedShell } from "../shell/typed-shell";
import { createShellState } from "../../../host/src/shell-state";
import type { ComponentProps } from "react";
// @vitest-environment jsdom
import { StrictMode, useState, useContext } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { BridgeSessionsListData } from "@pe/host-contracts/operation-types";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  address,
  routeAddress,
  oneName,
  shellTransferSchema,
  type ShellBasis,
  type Place,
  type DocumentKey,
  placeSearch,
  placeLink,
  type WorkKey,
} from "@pe/agent-contracts";
import { RegistryContext } from "@effect/atom-react";
import { appAtomRegistry, routeSearch } from "#/shell/owner";
import { R4Frame } from "#/frame/r4";
import { registerBuiltinContributions } from "../shell/builtin-contributions";

// The dock leases its chat route through the contribution registry, as in __root.
registerBuiltinContributions();
import { RouteVisibility, useRouteCurrent } from "@pe/web-kernel/route/activity";
import { AdmissionScope } from "#/shell/admission-port";
import { patched } from "#/shell/typed-address";
import { captureVisit, searchCodec } from "#/route/address-transport";
import { SHOWN, urlSettled } from "#/test-journey";
import {
  ShellKernelRoot,
  ShellNavigation,
  useRouteAddress,
  useShellNavigation,
} from "#/shell/kernel-root";

const ductFields = (page: Parameters<ReturnType<typeof routeAddress<"duct-systems">>["link"]>[0]) =>
  openerAt(
    "duct-systems",
    new URL(routeAddress("duct-systems").link(page), "http://place.invalid").searchParams,
  ).fields;

// A Place holding a document's fields is on a document (ADR 0063 rule 5).
const ducts: Place = {
  id: "aaaaaaaa-0000-4000-8000-000000000001",
  route: "duct-systems",
  document: fixtureDocumentKey(address("C:/Jobs/Level D.rvt")),
  work: null,
  fields: ductFields({ system: { kind: "ids", ids: [systemCode("S1")] } }),
  at: "2026-10-24T00:00:00.000Z",
};
// Three Places on the one tool, each on its own document and its own non-default Page.
const DOC_A = address("C:/Jobs/Level A.rvt"),
  DOC_B = address("C:/Jobs/Level B.rvt");
const place = (id: string, system: string, selected: string, document: DocumentKey): Place => ({
  ...ducts,
  id,
  document,
  fields: ductFields({
    system: { kind: "ids", ids: [systemCode(system)] },
    selected: [{ kind: "focus", id: selected }],
  }),
});
const linkOf = (row: Place) => placeLink("/" + row.route, row);
const tabA = place("aaaaaaaa-0000-4000-8000-00000000000a", "SA", "101", fixtureDocumentKey(DOC_A));
const tabB = place("aaaaaaaa-0000-4000-8000-00000000000b", "SB", "202", fixtureDocumentKey(DOC_B));
const tabOpen = place(
  "aaaaaaaa-0000-4000-8000-00000000000c",
  "SO",
  "303",
  fixtureDocumentKey("s1/o1"),
);
const seeded = [ducts, tabA, tabB, tabOpen];
const places = () => host.read();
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
const surfaceHost = vi.hoisted(() => ({
  surface: "web",
  paneSession: undefined as string | undefined,
}));
vi.mock("#/navigation/surface-host", async (actual) => {
  const real = await actual<typeof import("#/navigation/surface-host")>();
  return { ...real, useSurfaceHost: () => ({ ...real.useSurfaceHost(), ...surfaceHost }) };
});
const inventory = vi.hoisted((): { sessions: BridgeSessionsListData["sessions"] } => ({
  sessions: [],
}));
const pageNeed = vi.hoisted(() => ({ value: undefined as "document" | "none" | undefined }));
vi.mock("#/host/resource-state", async (actual) => ({
  ...(await actual<typeof import("#/host/resource-state")>()),
  useReading: (request: { kind: string; doc?: string } | null) =>
    request?.kind === "capabilities" && request.doc === tabA.document && pageNeed.value
      ? {
          state: "ready",
          observation: {
            capabilities: [
              {
                kind: "page",
                key: "page:@pages/report",
                projection: { pageNeeds: pageNeed.value },
              },
            ],
          },
        }
      : { state: "pending" },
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
  const nav = useShellNavigation()!;
  const port = useRouteAddress("duct-systems", nav.address(useContext(AdmissionScope)!.place()!));
  const system = routeAddress("duct-systems").read(Object.fromEntries(port.address.read())).page
    .system;
  return (
    <output data-ducts-probe="">
      {system.kind === "all" ? "all" : (namesOf(system) as string[]).join(" + ")}
    </output>
  );
}

beforeEach(async () => {
  mounts = 0;
  pageNeed.value = undefined;
  surfaceHost.surface = "web";
  surfaceHost.paneSession = undefined;
  inventory.sessions = [];
  host.seedDocuments(
    [
      DOC_A,
      DOC_B,
      "C:/Jobs/Level C.rvt",
      "s1/o1",
      "same/same",
      "Level One",
      "Level Two",
      "project:file:c:/models/office.rvt",
    ].map(fixtureDocumentKey),
  );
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

// Real Fans admission and remounts can exceed the web suite's 15-second limit on a cold worker.
const fansIntegration = (name: string, run: () => Promise<void>) =>
  test(name, { timeout: 45_000 }, run);

let fansRoute: { typed: TypedRoute; workFingerprint: RouteFingerprint } | null = null;
function FansProbe() {
  const route = fansRoute;
  if (!route) throw Error("Fans must be admitted before the router mounts");
  return <TypedShell module={route.typed} fingerprint={route.workFingerprint} />;
}
let commands: ReturnType<typeof useShellNavigation>;
let fixtureHistory: ReturnType<typeof createMemoryEntryHistory>;
const visit = () => captureVisit(fixtureHistory);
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
async function mount(
  entry = "/pea?thread=T",
  strict = false,
  validate = false,
  ports?: Pick<ComponentProps<typeof ShellKernelRoot>, "sendPlace" | "placeTicket">,
) {
  if (entry.startsWith("/fans")) {
    const { admit } =
      await import("../../../../tests/journey-fixtures/fans-witness.test-support.ts");
    fansRoute = (await admit()).presenter;
  }
  const root = createRootRoute({
    // The app root's search reader (routes/__root.tsx), so router-built hrefs match the app's.
    ...(validate ? { validateSearch: routeSearch } : {}),
    component: () => (
      <ShellKernelRoot {...shellTestPorts} {...ports}>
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
    createRoute({ getParentRoute: () => root, path: "/page" }),
    createRoute({ getParentRoute: () => root, path: "/duct-systems", component: DuctsProbe }),
    createRoute({ getParentRoute: () => root, path: "/families", component: FamiliesProbe }),
    createRoute({ getParentRoute: () => root, path: "/fans", component: FansProbe }),
  ];
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryEntryHistory({ initialEntries: [entry] }),
    ...searchCodec,
  });
  fixtureHistory = router.history;
  await router.load();
  const tree = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  await waitFor(() => expect(document.querySelector('[data-pane-id="end"]')).toBeTruthy());
  if (!entry.startsWith("/pea")) await waitFor(() => expect(search(router).place).toBeTruthy());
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
  const router = await mount("/duct-systems", false, true);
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
  await waitFor(() => expect(shown(router).target).toBe(entries[1]?.key));
  expect(screen.queryByRole("listbox", { name: /Open documents/ })).toBeNull();
});

fansIntegration(
  "the dock puts each route control block at the foot of its sheet and draws no Pea context row",
  async () => {
    await mount("/fans?fixture=layout");
    const pea = document.querySelector('[data-pane-id="start"]')!;
    const band = pea.querySelector('[data-slot="situation-band"]')!;
    expect(band).not.toBeNull();
    expect(band.closest("[data-r4-block]")).not.toBeNull();
    await waitFor(() =>
      expect(tools().querySelector('[data-slot="situation-band"]')).not.toBeNull(),
    );
    expect(
      tools().querySelector('[data-slot="situation-band"]')!.closest("[data-r4-block]"),
    ).not.toBeNull();
    expect(screen.queryByLabelText("Pea context")).toBeNull();
  },
);

test("a Place pick puts the tool up off the whole desk; a Work press restores its Page without a remount", async () => {
  await seedPlaces([
    {
      ...ducts,
      work: "w1",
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
    shellCommands().work(visit(), "T", "duct-systems", {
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
const shown = (router: Awaited<ReturnType<typeof mount>>) => {
  const tab = search(router).place ?? null;
  const row = shellCommands().tabs.find(({ id }) => id === tab);
  const page = routeAddress("duct-systems").read(
    Object.fromEntries(row ? placeSearch(row) : []),
  ).page;
  return {
    path: router.state.location.pathname,
    system: page.system.kind === "all" ? "all" : (namesOf(page.system) as string[]).join(" + "),
    selected: page.selected.map((item) => item.id).join(","),
    target: row?.document ?? undefined,
    tab,
  };
};
const press = (resumed: ReturnType<typeof resume>) =>
  act(() => shellCommands().work(visit(), "T", "duct-systems", resumed));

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
      routeAddress("duct-systems").link(
        { system: { kind: "ids", ids: [systemCode("SC")] } },
        { target: key.target },
      ),
    ),
  );
  await waitFor(() => expect(shown(router)).toMatchObject({ path: "/duct-systems", system: "SC" }));
  expect(seeded.map((tab) => tab.id)).not.toContain(shown(router).tab);
});

const search = (router: Awaited<ReturnType<typeof mount>>) =>
  router.state.location.search as Record<string, string | undefined>;
const hostCalls = (name: string) => call.mock.calls.filter(([door]) => door === name);
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

fansIntegration(
  "an actual admitted standalone Fans Place enrolls without a chat or native host call",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    // A string field's link spelling is its plain text, a numeric-looking one too; it survives the
    // history tag's state write and is stored as that string.
    const strings = { inputSort: "name", calcPath: "8081605" };
    const router = await mount(
      `/fans?fixture=layout&contextRadiusFt=15&${new URLSearchParams(strings)}`,
      true,
    );
    const body = await waitFor(() => {
      const element = document.querySelector<HTMLElement>("[data-route-tab]");
      expect(element).toBeTruthy();
      return element!;
    });
    await waitFor(() => expect(shown(router).tab).not.toBeNull());
    expect(document.querySelector("[data-route-tab]")).toBe(body);
    expect(body.dataset.routeTab).toBe(shown(router).tab);
    expect(router.state.location.pathname).toBe("/fans");
    expect(search(router).thread).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
    expect(places()).toEqual([expect.objectContaining({ route: "fans" })]);
    expect(search(router)).toMatchObject({ fixture: "layout", place: places()[0]!.id });
    expect(places()[0]!.fields).toMatchObject(strings);
    expect(hostEvents.listeners.size).toBe(0);
    const placeId = places()[0]!.id;
    await act(() => router.navigate({ to: "/pea", search: { thread: "T" } } as never));
    expect(deskReach()).toBe("whole");
    pressPlace("Fans");
    await waitFor(() => expect(router.state.location.pathname).toBe("/fans"));
    expect(search(router)).toMatchObject({ thread: "T", place: placeId });
    expect(places()[0]!.fields).toMatchObject({ ...strings, contextRadiusFt: 15 });
  },
);

fansIntegration(
  "a bare entry after this window enrolled a Place is restored from it, never retargets it",
  async () => {
    await seedPlaces([]);
    const router = await mount("/fans?fixture=layout&contextRadiusFt=15");
    await waitFor(() => expect(shown(router).tab).not.toBeNull());
    const [enrolled] = places();
    expect(enrolled!.fields.contextRadiusFt).toBe(15);
    await act(() => router.history.push("/fans?fixture=layout"));
    await waitFor(() => expect(shown(router).tab).toBe(enrolled!.id));
    expect(places()).toEqual([enrolled]);
    expect(search(router)).toEqual({ fixture: "layout", place: enrolled!.id });
  },
);

fansIntegration(
  "an admitted Place keeps its values through open, switch, bare URL restore, Back, Forward and reload",
  async () => {
    // Object, list, numeric, numeric-looking string, plain string and literal-percent values: each one
    // the legacy codec or TanStack's parse/stringify once re-encoded (`%257B`, `"{..}"`) or unquoted
    // before the admitted owner could read it. The row holds values; the page reads their link text.
    const fans: Place = {
      id: "aaaaaaaa-0000-4000-8000-0000000000f0",
      route: "fans",
      // On no document: it holds none of a document's fields (its `fan`).
      document: null,
      work: null,
      fields: {
        rosterSearch: { keywords: "100%25 off", pills: [], v: 1 },
        contextRadiusFt: 15,
        stage: "calc",
        calcPath: "8081605",
      },
      at: ducts.at,
    };
    const page = Object.fromEntries(placeSearch(fans));
    await seedPlaces([ducts, fans]);
    let router = await mount("/fans?fixture=layout");
    const held = async () => {
      await waitFor(() => expect(shown(router).tab).toBe(fans.id));
      expect(
        Object.keys(search(router)).filter((key) => key !== "fixture" && key !== "thread"),
      ).toEqual(["place"]);
      expect(Object.fromEntries(shellCommands().address(fans.id).read())).toMatchObject(page);
      expect(places().find((tab) => tab.id === fans.id)).toEqual(fans);
      expect(document.body.textContent).not.toMatch(/malformed/i);
    };
    await held();
    // Reusing the existing Place (the app's tool entry) keeps its bytes; no legacy re-canonicalization.
    await act(() =>
      router.navigate({ to: "/pea", search: { thread: "T", fixture: "layout" } } as never),
    );
    // The open promise settles when React draws the landing. Let act flush that render.
    await act(async () => {
      void shellCommands().open(visit(), "fans");
    });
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
    router = await mount(href);
    await held();
  },
);

test("(b)(c) switching conversation lands on /pea on the whole desk, opens no tool, and leaves Places and their ?target unchanged", async () => {
  const router = await mount(`/duct-systems?thread=T&place=${tabA.id}`);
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
  const router = await mount("/duct-systems");
  await settle();
  const mounted = mounts;
  const placeId = shown(router).tab;
  act(() => host.seedThreads(["T", "U", "NEW"]));
  try {
    await act(() => openSession(SessionRef.make("NEW"), true));
    await settle();
    expect(router.state.location.pathname).toBe("/duct-systems");
    expect(search(router)).toMatchObject({ thread: "NEW", place: placeId });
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
  const router = await mount(linkOf(tabB));
  await settle();
  expect(shown(router).tab).toBe("aaaaaaaa-0000-4000-8000-00000000000b");
  expect(places().find((tab) => tab.id === "aaaaaaaa-0000-4000-8000-00000000000a")).toEqual(tabA);
});

test("a live Place id wins over opener fields on the same entry", async () => {
  const opener = linkOf(tabB);
  const router = await mount(`${opener}&place=${tabA.id}`);
  await waitFor(() =>
    expect(shown(router)).toMatchObject({ tab: tabA.id, system: "SA", selected: "101" }),
  );
  expect(places()).toEqual(seeded);
});

const peaOpen = (row: Place, thread = "T", facing?: "tutorial") =>
  hostEvents.emit({ type: "route-view-open", route: row.route, thread, place: row.id, facing });

test("route-view-open selects the host Place only for the displayed conversation", async () => {
  const router = await mount("/pea?thread=T");
  await settle();
  act(() => peaOpen(tabA, "U"));
  await settle();
  expect(router.state.location.pathname).toBe("/pea");
  act(() => peaOpen(tabA));
  await waitFor(() =>
    expect(shown(router)).toMatchObject({ tab: tabA.id, system: "SA", selected: "101" }),
  );
  expect(places()).toEqual(seeded);
});

test("Back retires a Pea open still waiting for its Place in the same conversation", async () => {
  await seedPlaces([tabA, tabB]);
  const router = await mount(`/duct-systems?thread=T&place=${tabA.id}`);
  pressPlaceId(tabB.id);
  await waitFor(() => expect(shown(router).tab).toBe(tabB.id));
  act(() => peaOpen(ducts));
  await settle();
  await act(() => router.history.back());
  await waitFor(() => expect(shown(router).tab).toBe(tabA.id));
  await act(() => host.seed([tabA, tabB, ducts]));
  await settle();
  expect(search(router).thread).toBe("T");
  expect(shown(router).tab).toBe(tabA.id);
});

test("Back retires a document pick queued behind a Pea open", async () => {
  await seedPlaces([tabA]);
  const router = await mount("/pea?thread=U");
  await act(() => router.history.push("/pea?thread=T"));
  await waitFor(() => expect(search(router).thread).toBe("T"));
  act(() => peaOpen(ducts));
  await settle();

  const target = fixtureDocumentKey(DOC_A);
  const pick = shellCommands().retarget(visit(), null, target);
  expect(search(router)).toEqual({ thread: "T" });
  await act(() => router.history.back());
  await waitFor(() => expect(search(router).thread).toBe("U"));
  await act(async () => {
    await host.seed([tabA, ducts]);
  });
  await waitFor(() => expect(search(router)).toEqual({ thread: "U" }));
  expect(await pick).toEqual({ kind: "stayed", reason: "superseded" });
  expect(router.history.location.href).toBe("/pea?thread=U");

  await act(async () => {
    void shellCommands().retarget(visit(), null, target);
  });
  await waitFor(() => expect(search(router)).toEqual({ thread: "U", target }));
});

test.each(["restart", "stale ticket"])(
  "Duplicate offers Open again after %s without minting a new ID",
  async (caseOf) => {
    await seedPlaces([tabA]);
    const start = () =>
      createShellState({
        incarnation: 1,
        initial: {
          places: { places: [tabA] },
          seen: {},
          replies: {},
          since: 0,
          selected: null,
          lineage: {},
        },
        persist() {},
      });
    let shell = start();
    const sent: string[] = [];
    const router = await mount(`/duct-systems?thread=T&place=${tabA.id}`, false, false, {
      placeTicket: async () => {
        const ticket = shell.issuePlaceTicket();
        if (caseOf === "stale ticket" && sent.length === 0) {
          for (let i = 0; i < 512; i++) shell.issuePlaceTicket();
        }
        return ticket;
      },
      sendPlace: async (request) => {
        const result = await shell.answer(request);
        if (request.kind !== "open-place") return result;
        sent.push(request.requestId);
        if (caseOf === "restart" && sent.length === 1) {
          expect(result.kind).toBe("place-saved");
          shell.act({ kind: "close-place", reads: {}, id: request.requestId });
          shell = start();
          throw Error("Lost reply before the host restarted");
        }
        if (result.kind === "place-saved") host.seed([tabA, result.place]);
        return result;
      },
    });
    await act(async () => {
      void shellCommands().duplicate(visit());
    });
    if (caseOf === "restart")
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Open again" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Couldn't confirm this opened.");
    expect(sent).toHaveLength(caseOf === "restart" ? 2 : 1);
    expect(new Set(sent).size).toBe(1);
    expect(shell.read().Places.outcome).toMatchObject({ value: { places: [tabA] } });
    expect(shown(router).tab).toBe(tabA.id);
    fireEvent.click(screen.getByRole("button", { name: "Open again" }));
    await waitFor(() => expect(shown(router).tab).toBe(sent.at(-1)));
    expect(new Set(sent).size).toBe(2);
    expect(shell.read().Places.outcome).toMatchObject({
      value: { places: [tabA, { id: sent.at(-1) }] },
    });
  },
);

test("route-view-open shows the explicit subject already saved by the host", async () => {
  const router = await mount("/pea?thread=T");
  const fields = ductFields({ system: { kind: "ids", ids: [systemCode("SB")] } });
  await act(() => host.seed(seeded.map((row) => (row.id === tabA.id ? { ...row, fields } : row))));
  act(() => peaOpen(tabA));
  await waitFor(() => expect(shown(router)).toMatchObject({ tab: tabA.id, system: "SB" }));
  expect(places().find(({ id }) => id === tabA.id)?.fields).toEqual(fields);
});

test("route-view-open on a face unfolds the tools, shows the Tutorial in front, and the Place's link keeps no face", async () => {
  const router = await mount("/pea?thread=T");
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Fold tools" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Expand tools" })).toBeTruthy());
  act(() => peaOpen(tabA, "T", "tutorial"));
  await waitFor(() => expect(shown(router).tab).toBe("aaaaaaaa-0000-4000-8000-00000000000a"));
  expect(new URLSearchParams(router.state.location.searchStr).get("facing")).toBe("tutorial");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Expand tools" })).toBeNull());
  expect(screen.getByRole("button", { name: /^Back to .*\(Alt\+\/\)$/ })).toBeTruthy();
  expect(places().some(({ fields }) => Object.hasOwn(fields, "facing"))).toBe(false);
  act(() => peaOpen(tabA));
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
  const router = await mount(`/duct-systems?place=${tabA.id}&thread=T`);
  const opened = { ...ducts, fields: {} };
  await act(() => host.seed([tabA, opened]));
  act(() => peaOpen(opened));
  await waitFor(() => expect(shown(router).tab).toBe(opened.id));
  expect(search(router).target).toBeUndefined();
  expect(search(router).system).toBeUndefined();
  expect(shown(router).tab).not.toBe(tabA.id);
});

test("the closed-Work band follows the Place a press opened, with no chat selected, and not another Place", async () => {
  const router = await mount("/pea");
  await act(() =>
    shellCommands().work(
      visit(),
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
  await seedPlaces([
    { ...ducts, ...openerAt("duct-systems", new URL(link, "http://x").searchParams) },
  ]);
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
      visit(),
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
  const router = await mount(linkOf(tabB));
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

test("a Pea open keeps its first lease when a host field patch redraws the Place", async () => {
  const router = await mount("/pea?thread=T", true);
  const row = { ...ducts, id: crypto.randomUUID(), route: "families", fields: {} };
  await act(() => host.seed([...seeded, row]));
  act(() => peaOpen(row));
  await waitFor(() => expect(shown(router).tab).toBe(row.id));
  await waitFor(() => expect(hostCalls("view.mount").length).toBeGreaterThan(0));
  const before = router.history.location.href;
  const index = router.history.location.state.__TSR_index;
  const focus = 'name:["Family","Type"]#field:Name';
  await act(async () => {
    const receipt = await host.sendPlace({
      kind: "patch-place",
      reads: {},
      id: row.id,
      on: row.document,
      basis: 0,
      at: row.at,
      patch: { focus },
    });
    expect(receipt.kind).toBe("place-saved");
  });
  await waitFor(() =>
    expect(document.querySelector("[data-families-probe]")?.textContent).toBe(focus),
  );
  expect(router.history.location.href).toBe(before);
  expect(router.history.location.state.__TSR_index).toBe(index);
  expect(hostCalls("view.remove")).toEqual([]);
  const leases = new Set(
    hostCalls("view.mount").map(
      ([, input]) => (input as { body: { instance: string } }).body.instance,
    ),
  );
  expect(leases.size).toBe(1);
});

test("after first-Send promotion and a chat pick, a Pea open keeps one lease and one Place", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  const router = await mount("/duct-systems");
  await settle();
  act(() => host.seedThreads(["T", "U", "NEW"]));
  try {
    await act(() => openSession(SessionRef.make("NEW"), true));
    await settle();
    await act(() => router.navigate({ to: "/pea", search: { thread: "NEW" } } as never));
    await settle();
    const row = { ...ducts, id: crypto.randomUUID(), route: "families", fields: {} };
    await act(() => host.seed([...places(), row]));
    act(() => peaOpen(row, "NEW"));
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
  await mount(
    routeAddress("duct-systems").link(
      { system: { kind: "ids", ids: [systemCode("S1")] }, picture: "model" },
      { target: tabA.document! },
    ),
  );
  await waitFor(() => expect(tools().closest(".hidden")).toBeNull());
  expect(screen.queryByRole("button", { name: "Expand tools" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Expand pea" })).toBeNull();
  expect(bodyCurrent?.()).toBe(true);
});

fansIntegration(
  "subject availability does not fold an expanded Pea pane in the same Place",
  async () => {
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
  },
);

fansIntegration("fan selection with picture pose preserves Pea open state and width", async () => {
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

fansIntegration(
  "N-03 typed Fans retains a newly explicit pin when its resolved target is unchanged",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    const router = await mount("/fans?fixture=layout");
    await waitFor(() => expect(places().some((tab) => tab.route === "fans")).toBe(true));
    const pin = fixtureDocumentKey("same/same");
    await act(async () => {
      const href = `/fans?fixture=layout&target=${encodeURIComponent(pin)}`;
      router.history.push(href);
    });
    await waitFor(() => expect(shown(router).target).toBe(pin));
    expect(search(router).target).toBeUndefined();
    expect(shellCommands().address(shown(router).tab!).read().get("target")).toBe(pin);
  },
);

fansIntegration(
  "6.1 a reopened Place keeps an exact ?target, and its URL mark witnesses it",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    const pin = fixtureDocumentKey("s1/o1");
    // The app root's search reader and the app router's codec (router.tsx).
    const router = await mount(
      `/fans?fixture=layout&target=${encodeURIComponent(pin)}`,
      false,
      true,
    );
    await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1));
    openPlaces();
    fireEvent.click(
      await screen.findByRole("button", { name: "Open another Place on this route" }),
    );
    await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(2));
    openPlaces();
    fireEvent.click(screen.getAllByRole("button", { name: /^Close Fans/ })[0]!);
    await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1));
    await urlSettled();
    expect(search(router)).toMatchObject({ place: places()[0]!.id });
    expect(search(router).target).toBeUndefined();
    expect(places().map((tab) => tab.document)).toEqual([pin]);
  },
);

test("6.1 the URL mark appears only after the Place's URL write", async () => {
  sessionStorage.clear();
  vi.stubGlobal("localStorage", window.localStorage);
  await seedPlaces([]);
  let search = new URLSearchParams(),
    held: URLSearchParams | null = null;
  const listeners = new Set<() => void>();
  const port = withTestHistory({
    read: () => new URLSearchParams(search),
    patch: (fields) => {
      held = patched(search, fields);
    },
    view() {},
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

fansIntegration(
  "6.1 two Places, one hidden: the shown copy is the only one that answers its name",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    await mount("/fans?fixture=layout");
    await waitFor(() => expect(places().filter((tab) => tab.route === "fans")).toHaveLength(1), {
      timeout: 10_000,
    });
    openPlaces();
    fireEvent.click(
      await screen.findByRole("button", { name: "Open another Place on this route" }),
    );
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
  },
);

fansIntegration(
  "a targetless Fans Place asks for a document while inventory is pending",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    const router = await mount("/fans");
    await screen.findByText("Choose an open document.");
    expect(screen.queryByText("Finding the open document")).toBeNull();
    expect(search(router).target).toBeUndefined();
  },
);

fansIntegration(
  "6.1b a hidden Place's section carries no aria-busy while the document bind is pending",
  async () => {
    sessionStorage.clear();
    vi.stubGlobal("localStorage", window.localStorage);
    await seedPlaces([]);
    const { admit } =
      await import("../../../../tests/journey-fixtures/fans-witness.test-support.ts");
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
  },
);

// D10 (implementor ruling 2026-11-13): a collapsed Pea pane stays collapsed across loads.
fansIntegration(
  "D10 a folded Pea pane is still folded after a remount, and an expanded one still expanded",
  async () => {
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
    // Cross the fold threshold in one drag so the probe spends its time on the remounts.
    vi.stubGlobal("PointerEvent", MouseEvent);
    seam.setPointerCapture = vi.fn();
    seam.hasPointerCapture = () => false;
    fireEvent.pointerDown(seam, { clientX: 0 });
    fireEvent.pointerMove(seam, { clientX: 4096 });
    fireEvent.pointerUp(seam);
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
  },
);

function nextPlacesRevision(): ShellBasis {
  let revision: ShellBasis | undefined;
  const stop = host.stream.subscribe({ kind: "shell" }, (update) => {
    if (update.kind !== "snapshot") return;
    revision = shellTransferSchema
      .parse(update.value)
      .frames.find((frame) => frame.domain === "Places")?.basis;
  });
  stop();
  if (!revision) throw Error("The fixture did not publish its Places revision.");
  return { ...revision, rev: revision.rev + 1 };
}

test.each([false, true])(
  "a Page Open draws after the Places revision arrives (delayed: %s)",
  async (delayed) => {
    const router = await mount(`/duct-systems?place=${tabA.id}`);
    const opened = { ...tabB, id: "aaaaaaaa-0000-4000-8000-0000000000ff" };
    const basis = nextPlacesRevision();
    if (!delayed) await act(async () => seedPlaces([...seeded, opened]));
    await act(async () => {
      void shellCommands().showPlace(visit(), opened.id, basis, () => true);
    });
    if (delayed) {
      expect(search(router).place).toBe(tabA.id);
      await act(async () => seedPlaces([...seeded, opened]));
    }
    await waitFor(() => expect(search(router).place).toBe(opened.id));
  },
);

const paneRoster = (active: DocumentKey): BridgeSessionsListData["sessions"] => [
  {
    sessionId: "S",
    connected: true,
    openDocumentCount: 2,
    openDocuments: [tabA.document!, tabB.document!].map((key) => ({
      key,
      openId: key,
      title: key,
      isFamilyDocument: false,
      isActive: key === active,
      projectHome: null,
    })),
  },
];
test.each(["revit-pane", "web"])(
  "only the Revit pane follows its own session's active document (%s)",
  async (surface) => {
    surfaceHost.surface = surface;
    surfaceHost.paneSession = "S";
    const source = { ...tabA, fields: { ...tabA.fields, contextRadiusFt: 15 } };
    inventory.sessions = paneRoster(tabA.document!);
    await seedPlaces([source]);
    const router = await mount(`/duct-systems?place=${tabA.id}`);
    inventory.sessions = paneRoster(tabB.document!);
    await act(async () => seedPlaces([source]));
    if (surface === "revit-pane") {
      await waitFor(() => expect(search(router).place).not.toBe(source.id));
      expect(places().find((row) => row.id === search(router).place)).toMatchObject({
        route: source.route,
        document: tabB.document,
        fields: { contextRadiusFt: 15 },
      });
      expect(places().find((row) => row.id === search(router).place)?.fields).not.toHaveProperty(
        "system",
      );
    } else {
      expect(search(router).place).toBe(source.id);
      expect(places()).toHaveLength(1);
    }
    expect(places().find((row) => row.id === source.id)).toEqual(source);
  },
);

test("show-place ignores an unknown id or a frame retired before the revision", async () => {
  const router = await mount(`/duct-systems?place=${tabA.id}`);
  const revision = nextPlacesRevision();
  await act(async () => {
    const unknown = shellCommands().showPlace(visit(), "unknown", revision, () => true);
    const retired = shellCommands().showPlace(visit(), tabB.id, revision, () => false);
    await seedPlaces([...seeded]);
    await Promise.all([unknown, retired]);
  });
  expect(search(router).place).toBe(tabA.id);
});

test("the pane follows an active document observed before its Place row arrives", async () => {
  surfaceHost.surface = "revit-pane";
  surfaceHost.paneSession = "S";
  inventory.sessions = paneRoster(tabA.document!);
  await seedPlaces([]);
  const router = await mount(`/duct-systems?place=${tabA.id}`);
  inventory.sessions = paneRoster(tabB.document!);
  await act(async () => seedPlaces([]));
  expect(places()).toHaveLength(0);

  await act(async () => seedPlaces([tabA]));
  await waitFor(() => {
    expect(places().find((row) => row.id === search(router).place)?.document).toBe(tabB.document);
  });
  expect(places().find((row) => row.id === tabA.id)).toEqual(tabA);
});

test.each(["document", "none"] as const)(
  "the pane waits for a Page need of %s before deciding whether to follow",
  async (need) => {
    surfaceHost.surface = "revit-pane";
    surfaceHost.paneSession = "S";
    const source: Place = {
      ...tabA,
      route: "page",
      fields: openerAt(
        "page",
        new URL(routeAddress("page").link({ page: oneName("report") }), "http://place.invalid")
          .searchParams,
      ).fields,
    };
    inventory.sessions = paneRoster(tabA.document!);
    await seedPlaces([source]);
    const router = await mount(`/page?place=${source.id}`);

    inventory.sessions = paneRoster(tabB.document!);
    await act(async () => seedPlaces([source]));
    expect(search(router).place).toBe(source.id);
    expect(places()).toEqual([source]);

    pageNeed.value = need;
    await act(async () => seedPlaces([source]));
    if (need === "document") {
      await waitFor(() =>
        expect(places().find((row) => row.id === search(router).place)).toMatchObject({
          route: "page",
          document: tabB.document,
          fields: source.fields,
        }),
      );
    } else {
      expect(search(router).place).toBe(source.id);
      expect(places()).toEqual([source]);
    }
    expect(places().find((row) => row.id === source.id)).toEqual(source);
  },
);

test.each(["place-limit", "ambiguous", "closed"] as const)(
  "a %s pane follow refuses once per active-document visit",
  async (reason) => {
    surfaceHost.surface = "revit-pane";
    surfaceHost.paneSession = "S";
    inventory.sessions = paneRoster(tabA.document!);
    const full = Array.from({ length: 11 }, (_, i) => ({
      ...tabA,
      id: `cccccccc-0000-4000-8000-${String(i).padStart(12, "0")}`,
    }));
    await seedPlaces(reason === "place-limit" ? [tabA, ...full] : [tabA]);
    host.seedDocuments(
      reason === "ambiguous"
        ? [tabA.document!, tabB.document!, tabB.document!]
        : reason === "closed"
          ? [tabA.document!]
          : [tabA.document!, tabB.document!],
    );
    const acts = vi.spyOn(shellTestPorts, "sendPlace");
    try {
      const router = await mount(`/duct-systems?place=${tabA.id}`);
      inventory.sessions = paneRoster(tabB.document!);
      await act(async () => host.seedThreads(["T", "U", "switch"]));
      await expect(acts.mock.results[0]!.value).resolves.toMatchObject({ kind: "refused", reason });
      expect(acts).toHaveBeenCalledTimes(1);
      for (const thread of ["one", "two", "three"]) {
        await act(async () => host.seedThreads(["T", "U", thread]));
      }

      expect(search(router).place).toBe(tabA.id);
      expect(acts).toHaveBeenCalledTimes(1);

      inventory.sessions = paneRoster(tabA.document!);
      await act(async () => host.seedThreads(["T", "U", "switched away"]));
      expect(acts).toHaveBeenCalledTimes(1);
      inventory.sessions = paneRoster(tabB.document!);
      await act(async () => host.seedThreads(["T", "U", "switched back"]));
      expect(acts).toHaveBeenCalledTimes(2);
      await expect(acts.mock.results[1]!.value).resolves.toMatchObject({ kind: "refused", reason });
      expect(search(router).place).toBe(tabA.id);
    } finally {
      acts.mockRestore();
      host.seedThreads(["T", "U"]);
    }
  },
);

test("the pane declines a retargeted reopen and follows when the Place returns to the active document", async () => {
  surfaceHost.surface = "revit-pane";
  surfaceHost.paneSession = "S";
  pageNeed.value = "document";
  const third = fixtureDocumentKey("C:/Jobs/Level C.rvt");
  const source: Place = {
    ...tabA,
    route: "page",
    fields: openerAt(
      "page",
      new URL(routeAddress("page").link({ page: oneName("report") }), "http://place.invalid")
        .searchParams,
    ).fields,
  };
  inventory.sessions = paneRoster(tabA.document!);
  await seedPlaces([source]);
  let redirected: Place | undefined;
  const acts = vi.spyOn(shellTestPorts, "sendPlace").mockImplementationOnce(async (act) => {
    const receipt = await host.sendPlace(act);
    if (receipt.kind !== "place-saved") throw Error("Expected a successful open");
    expect(receipt.place.document).toBe(tabB.document);
    const moved = await host.sendPlace({
      kind: "retarget-place",
      id: receipt.place.id,
      document: third,
      at: new Date().toISOString(),
      reads: {},
    });
    if (moved.kind !== "place-saved") throw Error("Expected the concurrent retarget");
    redirected = moved.place;
    return receipt;
  });
  try {
    const router = await mount(`/page?place=${source.id}`);
    inventory.sessions = paneRoster(tabB.document!);
    await act(async () => host.seedThreads(["T", "U", "switch"]));
    expect(redirected).toMatchObject({ document: third });
    expect(acts).toHaveBeenCalledTimes(1);
    expect(search(router).place).toBe(source.id);
    expect(places()).toContainEqual(redirected);

    const candidate = places().find((row) => row.document === third)!;
    await act(async () => {
      expect(
        await host.sendPlace({
          kind: "retarget-place",
          id: candidate.id,
          document: tabB.document!,
          at: new Date().toISOString(),
          reads: {},
        }),
      ).toMatchObject({
        kind: "place-saved",
        place: { id: candidate.id, document: tabB.document },
      });
    });
    await waitFor(() => expect(search(router).place).toBe(candidate.id));
    expect(places().find((row) => row.id === search(router).place)?.document).toBe(tabB.document);
    expect(acts).toHaveBeenCalledTimes(2);
  } finally {
    acts.mockRestore();
    host.seedThreads(["T", "U"]);
  }
});
