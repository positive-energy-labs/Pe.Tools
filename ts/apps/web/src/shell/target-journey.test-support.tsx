import { openerAt } from "./route-address.test-support";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
/**
 * Mounted journeys of a change of target. The shell is production: the Place, the route target,
 * the document picker and the typed mount, over one fixture host per document. Recorded: the
 * census (inventory and machine), the native boundary, and the command door.
 */
import {
  createMemoryEntryHistory,
  createRouterEntryHistory,
} from "@pe/web-kernel/shell/browser-address";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { RouterProvider, createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { expect, vi } from "vite-plus/test";
import { address } from "@pe/agent-contracts";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture";
import { peReadings } from "../host/resource-stream";
import { readingAtom } from "../host/resource-state";
import { routeRegistry } from "../route/registry";
import { registerBuiltinContributions } from "./builtin-contributions";

registerBuiltinContributions();
import {
  RetainedRoutes,
  ShellKernelRoot,
  ShellNavigation,
  useShellNavigation,
} from "./kernel-root";
import { hostList } from "#/shell/kernel-places.test-support";
import { searchCodec } from "../route/address-transport";
import {
  hosted,
  seedMountedWork,
  type JourneyDocument,
  type Native,
} from "./mounted-journey.test-support";
import { StandaloneBand } from "./band.test-support";
import { SentenceLine } from "#/frame/line-sentence";
import { ShellLineScope } from "#/frame/line-scope";
import { TooltipProvider } from "@pe/kit/lang/tooltip";
import { appAtomRegistry } from "./owner";
import type { TypedMount } from "./typed-mount";
import { TypedShell } from "./typed-shell";

vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
}));

// jsdom has no layout: the panes that measure themselves get an observer that never fires.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
const world = vi.hoisted(() => ({
  inventory: { state: "absent" } as unknown,
  machine: { state: "absent" } as unknown,
  atoms: new Map<unknown, "inventory" | "machine">(),
  listeners: new Set<() => void>(),
  ports: (_document: string | undefined): object => ({}),
  mounts: [] as unknown[],
}));
const census = (notify: () => void) => {
  world.listeners.add(notify);
  return () => void world.listeners.delete(notify);
};
vi.mock("./owner", async (original) => {
  const real = await original<typeof import("./owner")>();
  const { useSyncExternalStore } = await import("react");
  return {
    ...real,
    useOwned: (registry: never, atom: never) => {
      const kind = world.atoms.get(atom);
      const owned = real.useOwned(registry, kind ? null : atom);
      const seen = useSyncExternalStore(census, () => (kind ? world[kind] : null));
      return kind ? seen : owned;
    },
  };
});
vi.mock("../host/resource-state", async (original) => {
  const real = await original<typeof import("../host/resource-state")>();
  const { useSyncExternalStore } = await import("react");
  return { ...real, useInventory: () => useSyncExternalStore(census, () => world.inventory) };
});
vi.mock("./typed-mount", async (original) => {
  const real = await original<typeof import("./typed-mount")>();
  return {
    ...real,
    mountTypedRoute: (...[module, input, fingerprint]: Parameters<typeof real.mountTypedRoute>) => {
      const mount = real.mountTypedRoute(
        module,
        input,
        fingerprint,
        world.ports(input.target?.kind === "document" ? input.target.key : undefined),
      );
      world.mounts.push(mount);
      return mount;
    },
  };
});

/** Chadds and Snowdon are two files; `again` is Chadds closed and opened again, a new lifetime. */
const documents = {
  chadds: { openId: "model", path: address("C:/Models/Chadds.rvt"), title: "Chadds" },
  snowdon: {
    openId: "snowdon",
    path: address("C:/Models/Snowdon.rvt"),
    title: "Snowdon",
  },
  again: {
    openId: "chadds-again",
    path: address("C:/Models/Chadds.rvt"),
    title: "Chadds",
  },
} satisfies Record<string, Required<JourneyDocument>>;
export type JourneyDoc = keyof typeof documents;
export const pin = (doc: JourneyDoc) => fixtureDocumentKey(documents[doc].path);

export async function targetJourney(
  module: TypedRoute,
  reads: string[],
  native: (doc: JourneyDoc) => Native,
  start: {
    open: JourneyDoc[];
    search: URLSearchParams;
    remembered?: URLSearchParams;
    before?: URLSearchParams[];
    after?: URLSearchParams[];
    machinePending?: boolean;
    browserHistory?: boolean;
    sentence?: boolean;
    /** Mount the navigation object, so a frame's acts can drive the Place. */
    navigation?: boolean;
  },
) {
  const route = module.spec.key;
  const names = Object.keys(documents) as JourneyDoc[];
  // One host per file: Chadds reopened is served by the host that holds Chadds's saved Work.
  const files = names.filter((doc) => doc !== "again");
  const served = Object.fromEntries(
    await Promise.all(
      files.map(
        async (doc) => [doc, await hosted(route, reads, native(doc), documents[doc])] as const,
      ),
    ),
  ) as Record<JourneyDoc, Awaited<ReturnType<typeof hosted>>>;
  const hosts = { ...served, again: served.chadds };
  // Chadds and its reopen share one key, and one host serves both.
  const of = (key: string | undefined) => names.find((doc) => pin(doc) === key);
  world.ports = (key) => (of(key) ? hosts[of(key)!].ports : {});
  world.mounts.length = 0;
  peReadings.subscribe = () => () => {};
  world.atoms.set(readingAtom({ kind: "inventory" }, peReadings), "inventory");
  world.atoms.set(readingAtom({ kind: "machine" }, peReadings), "machine");
  const placeHost = hostList();
  /** The census: which documents the one Revit holds open now. */
  const open = (docs: JourneyDoc[], updateMachine = true) => {
    const rows = docs.map((doc, index) => ({
      openId: documents[doc].openId,
      key: pin(doc),
      fence: fixtureFence({ openId: documents[doc].openId }),
      title: documents[doc].title,
      address: documents[doc].path,
      isActive: index === 0,
      isFamilyDocument: false,
    }));
    placeHost.seedDocuments(rows.map(({ key }) => key));
    world.inventory = {
      state: "ready",
      observation: {
        sessions: [{ sessionId: "spike", connected: true, processId: 1, openDocuments: rows }],
      },
    };
    if (updateMachine)
      world.machine = {
        state: "ready",
        observation: machineFixture([{ session: "spike", documents: rows }]),
      };
    world.listeners.forEach((notify) => notify());
  };
  open(start.open);
  if (start.machinePending) world.machine = { state: "absent" };
  if (start.remembered)
    placeHost.seed([
      {
        id: "00000000-0000-4000-8000-000000000001",
        route,
        at: "2026-11-23T00:00:00Z",
        ...openerAt(route, start.remembered),
      },
    ]);
  const path = `/${route}`;
  const managed = Boolean(start.navigation || start.browserHistory || start.sentence);
  const Tool = () => <TypedShell module={module} fingerprint={routeRegistry[route]!.fingerprint} />;
  let navigation: ReturnType<typeof useShellNavigation> = null;
  const Probe = () => {
    navigation = useShellNavigation();
    if (!managed) return null;
    return (
      <RetainedRoutes
        route={navigation?.route ?? null}
        active={navigation?.active ?? null}
        opening={navigation?.opening ?? false}
        tabs={navigation?.tabs ?? []}
        ready={navigation?.ready ?? false}
        renderRoute={(body) => body}
      />
    );
  };
  const Navigation = ({ children }: { children: ReactNode }) =>
    managed || start.sentence ? (
      <ShellNavigation>
        <Probe />
        {children}
      </ShellNavigation>
    ) : (
      children
    );
  const root = createRootRoute({
    component: () => (
      <ShellKernelRoot readings={placeHost.readings} sendPlace={placeHost.sendPlace}>
        <Navigation>
          {start.sentence ? (
            <TooltipProvider>
              <ShellLineScope compact={false}>
                <SentenceLine />
                {!managed && <Tool />}
              </ShellLineScope>
            </TooltipProvider>
          ) : (
            !managed && <Tool />
          )}
        </Navigation>
      </ShellKernelRoot>
    ),
  });
  const href = (search: URLSearchParams) => `${path}?${search}`;
  const previous = { state: window.history.state, href: window.location.href };
  if (start.browserHistory) window.history.replaceState(null, "", href(start.search));
  const history = start.browserHistory
    ? createRouterEntryHistory()
    : createMemoryEntryHistory({
        initialEntries: [...(start.before ?? []), start.search, ...(start.after ?? [])].map(href),
      });
  for (const _ of start.after ?? []) history.back();
  const routeTree = managed
    ? root.addChildren([createRoute({ getParentRoute: () => root, path, component: Tool })])
    : root;
  const router = createRouter({ routeTree, history, ...searchCodec });
  if (!start.browserHistory) await router.load();
  const renderShell = () =>
    render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { wrapper: StandaloneBand },
    );
  let shell = renderShell();
  const mount = () =>
    (world.mounts as TypedMount[]).findLast((entry) => entry.available()) ??
    (world.mounts.at(-1) as TypedMount | undefined);
  let started = false;
  return {
    hosts,
    /** Whether the last `bound` had to start Work: false means saved Work was already there. */
    started: () => started,
    mount,
    search: () => {
      const id = navigation?.active?.id;
      return id && managed
        ? navigation!.address(id).read()
        : new URLSearchParams(history.location.search);
    },
    routerSearch: () => new URLSearchParams(history.location.search),
    async mounted(doc: JourneyDoc) {
      await waitFor(
        () =>
          expect(mount()?.target()).toMatchObject({
            kind: "document",
            key: pin(doc),
            fence: { openId: documents[doc].openId },
          }),
        { timeout: 20000 },
      );
      return mount()!;
    },
    /** The shell has bound this document, its address is settled, and its Work is started. */
    async bound(doc: JourneyDoc, work = true) {
      await waitFor(
        () => {
          expect(mount()?.target()).toMatchObject({
            kind: "document",
            key: pin(doc),
            fence: { openId: documents[doc].openId },
          });
          expect(document.querySelector("[data-url-settled]")).toBeTruthy();
        },
        { timeout: 20000 },
      );
      const live = mount()!;
      // An entry that names an open subject is bound once its target and address are: its Work
      // was started on the first visit.
      if (!work) return live;
      // A document whose Work an earlier visit started has nothing to start.
      await waitFor(() => expect(live.owner()?.absent || live.owner()?.ready).toBeTruthy(), {
        timeout: 20000,
      });
      started = live.owner()?.absent === true;
      if (started) await act(() => seedMountedWork(live, hosts[doc].host.workspace));
      return live;
    },
    open: (docs: JourneyDoc[]) => act(() => open(docs)),
    openInventory: (docs: JourneyDoc[]) => act(() => open(docs, false)),
    /** Replace the Place while retaining the current history entry and the fixture hosts' Work. */
    async reload() {
      shell.unmount();
      const inventory = world.inventory;
      world.inventory = { state: "absent" };
      world.mounts.length = 0;
      shell = renderShell();
      // A pinned page can mount saved Work before the inventory confirms live execution.
      await waitFor(() => expect(mount()?.target()).toBeNull(), { timeout: 20000 });
      await act(() => {
        world.inventory = inventory;
        world.listeners.forEach((notify) => notify());
      });
    },
    /** The picker's own path: the person presses the document control and takes a row. */
    async pick(doc: JourneyDoc) {
      const person = userEvent.setup();
      await person.click(
        await screen.findByRole("button", {
          name: /^(Document: .*; choose this window's document|Choose a document)$/,
        }),
      );
      const list = await screen.findByRole("listbox", {
        name: "Open documents, this window's first",
      });
      await person.click(
        within(list).getByRole("option", { name: new RegExp(documents[doc].title) }),
      );
    },
    /** A frame's retarget act (the desk's targeting screen) on the Place shown here. */
    async retarget(doc: JourneyDoc) {
      const nav = navigation!;
      const tab = nav.tabs.find(({ id }) => id === nav.active?.id);
      if (!tab) throw Error("The active Place has no host row");
      await act(() => navigation!.retarget(captureVisit(history), tab, pin(doc)));
      expect(navigation!.failure).toBeNull();
    },
    /** An address somebody else wrote: Pea, a shared link, or a history entry. */
    go: (next: URLSearchParams) => act(() => history.push(`/${route}?${next}`)),
    back: () => act(() => history.back()),
    forward: () => act(() => history.forward()),
    traverseTwice: (direction: "back" | "forward") =>
      act(() => {
        history[direction]();
        history[direction]();
      }),
    async close() {
      cleanup();
      if (start.browserHistory) {
        history.flush();
        history.destroy();
        window.history.replaceState(previous.state, "", previous.href);
      }
      world.mounts.length = 0;
      await Promise.all(files.map((doc) => hosts[doc].close()));
    },
  };
}

type Journey = Awaited<ReturnType<typeof targetJourney>>;
export interface TargetProduct {
  module: TypedRoute;
  reads: string[];
  native(doc: JourneyDoc): Native;
  /** Make a selection on the bound document through its own controls, and prove it took. */
  use(doc: JourneyDoc, j: Journey): Promise<void>;
  /** Text only this document's reading carries, on the screen or in the mount's roster. */
  shows(doc: JourneyDoc): RegExp;
}
const both: JourneyDoc[] = ["chadds", "snowdon"];
/** Every path that changes the resolved target. `from` holds a selection; `to` must start clean. */
const paths: Record<
  string,
  {
    open: JourneyDoc[];
    navigation?: true;
    /** `to` is named by its Address while no Revit holds it open: nothing binds, and nothing is kept. */
    closed?: true;
    from: JourneyDoc;
    to: JourneyDoc;
    change(j: Journey): Promise<void> | void;
  }
> = {
  "the picker": { open: both, from: "chadds", to: "snowdon", change: (j) => j.pick("snowdon") },
  // S7b: a frame moves a Place to another document through the kernel's act, not the band.
  "the retarget act": {
    open: both,
    navigation: true,
    from: "chadds",
    to: "snowdon",
    change: (j) => j.retarget("snowdon"),
  },
  // A bare link supplies a pin and no model fields of its own.
  "a pinned ?target": {
    open: both,
    from: "chadds",
    to: "snowdon",
    change: (j) => j.go(new URLSearchParams({ target: pin("snowdon") })),
  },
  "a lost binding reopened": {
    open: ["chadds"],
    from: "chadds",
    to: "again",
    async change(j) {
      await j.open([]);
      // The closed lifetime keeps its saved Work on screen, read-only, with no target to act on.
      await waitFor(() => expect(j.mount()?.target()).toBeNull());
      await j.open(["again"]);
      expect(j.search().get("target")).toBe(pin("chadds"));
    },
  },
  "a new sole document": {
    open: ["chadds"],
    from: "chadds",
    to: "snowdon",
    async change(j) {
      await j.open(["snowdon"]);
      expect(j.search().get("target")).toBe(pin("chadds"));
      await j.retarget("snowdon");
    },
    navigation: true,
  },
  "a closed document's Address": {
    open: ["chadds"],
    closed: true,
    from: "chadds",
    to: "snowdon",
    change(j) {
      return j.go(new URLSearchParams({ target: pin("snowdon") }));
    },
  },
};

/** One mounted journey per path: the new target holds nothing of the old one, and can be used. */
export async function targetChange(product: TargetProduct, path: keyof typeof paths) {
  const { open, navigation, closed, from, to, change } = paths[path]!;
  const fields = [
    ...Object.entries(product.module.spec.fields)
      .filter(([, field]) => field.target)
      .map(([name]) => name),
    ...(product.module.spec.focus ? ["selected"] : []),
  ];
  const j = await targetJourney(product.module, product.reads, product.native, {
    open,
    navigation,
    sentence: path === "the picker",
    search: new URLSearchParams({ target: pin(from) }),
  });
  try {
    await j.bound(from);
    await product.use(from, j);
    const old = j.mount()!;
    // The old target holds a subject, so "no subject" below can fail.
    const subject = product.module.spec.subject!.field;
    expect((old.page.read() as Record<string, unknown>)[subject]).not.toEqual(
      product.module.spec.fields[subject]!.initial,
    );
    const held = fields.flatMap((field) => j.search().get(field) ?? []);
    expect(held.length).toBeGreaterThan(0);
    await change(j);
    if (closed) {
      await waitFor(() => {
        expect(j.mount()).not.toBe(old);
        expect(j.mount()!.target()).toBeNull();
        expect(fields.filter((field) => j.search().has(field))).toEqual([]);
      });
      const page: Record<string, unknown> = j.mount()!.page.read();
      for (const [name, field] of Object.entries(product.module.spec.fields))
        expect(page[name], name).toEqual(field.initial);
      expect(document.body.textContent).not.toMatch(product.shows(from));
      return;
    }
    const sameFile = documents[from].path === documents[to].path;
    const live = await j.bound(to, !sameFile);
    expect(live).not.toBe(old);
    // Reopening the same document key keeps this entry's fields.
    if (sameFile) {
      expect(fields.flatMap((field) => j.search().get(field) ?? [])).toEqual(held);
      return;
    }
    // The settled address and the Page hold no selection and no field of the old target.
    expect(fields.filter((field) => j.search().has(field))).toEqual([]);
    const page: Record<string, unknown> = live.page.read();
    expect(page.selected).toEqual([]);
    for (const [name, field] of Object.entries(product.module.spec.fields))
      if (field.target) expect(page[name], name).toEqual(field.initial);
    // No reading of the old target is drawn or held. A reopened file is the same model.
    const { subject: door, core } = product.module.spec;
    const seen = () => document.body.textContent + JSON.stringify(live.value(door?.read ?? core));
    if (documents[from].path !== documents[to].path)
      expect(seen()).not.toMatch(product.shows(from));
    // The new target's own controls work.
    await product.use(to, j);
    expect(seen()).toMatch(product.shows(to));
  } finally {
    await j.close();
  }
}
export const targetPaths = Object.keys(paths);

/**
 * A history entry names its own Page. Back from Snowdon lands on Chadds with the plan and the
 * subject its entry names, the entry is not rewritten, and Forward lands on Snowdon's own.
 */
export async function backRestores(product: TargetProduct) {
  const j = await targetJourney(product.module, product.reads, product.native, {
    open: both,
    sentence: true,
    search: new URLSearchParams({ target: pin("chadds") }),
  });
  const walk = async (step: () => Promise<void> | void, until: () => boolean) => {
    for (let steps = 0; steps < 12 && !until(); steps++) await step();
    expect(until()).toBe(true);
  };
  const subject = product.module.spec.subject!.field;
  const initial = product.module.spec.fields[subject]!.initial;
  const { subject: door, core } = product.module.spec;
  // The roster may be a virtual list that draws no row here: the mount's own reading also counts.
  const seen = (mount: TypedMount) =>
    document.body.textContent + JSON.stringify(mount.value(door?.read ?? core));
  const held = (mount: TypedMount) => (mount.page.read() as Record<string, unknown>)[subject];
  try {
    await j.bound("chadds");
    await product.use("chadds", j);
    const chadds = j.search().toString();
    await j.go(new URLSearchParams({ target: pin("snowdon") }));
    await j.bound("snowdon");
    await product.use("snowdon", j);
    const snowdon = j.search().toString();
    await walk(j.back, () => j.search().get("target") === pin("chadds"));
    const back = await j.bound("chadds", false);
    expect(j.search().toString()).toBe(chadds);
    expect(held(back)).not.toEqual(initial);
    await waitFor(() => expect(seen(back)).toMatch(product.shows("chadds")), { timeout: 20000 });
    await walk(j.forward, () => j.search().toString() === snowdon);
    const forward = await j.bound("snowdon", false);
    expect(j.search().toString()).toBe(snowdon);
    expect(held(forward)).not.toEqual(initial);
    await waitFor(() => expect(seen(forward)).toMatch(product.shows("snowdon")), {
      timeout: 20000,
    });
  } finally {
    await j.close();
  }
}
import { captureVisit } from "#/route/address-transport";
