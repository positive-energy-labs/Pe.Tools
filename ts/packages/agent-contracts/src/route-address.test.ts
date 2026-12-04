import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  emptyListSearch,
  pickListPill,
  listSearchCodec,
  listSearchRefusal,
} from "./list-search.ts";
import { threadSearchDefault } from "./routes/shared.ts";
import type { OrbitViewport } from "./page-keys.ts";
import {
  canonicalPlace,
  documentFields,
  openerOf,
  placeField,
  placeFieldsOf,
  placeLink,
  placePolicy,
  routeAddress,
  routeAt,
  routeKeys,
  routeOf,
  windowKeys,
} from "./route-address.ts";

const pod = {
  address: "/pods/x",
  place: {
    q: placeField({ schema: z.number().default(0) }),
    mode: placeField({ schema: z.enum(["a", "b"]).default("a") }),
    pick: placeField({ schema: z.string().default(""), document: true }),
  },
};
const fieldsOf = (link: string, route = routeAt(new URL(link, "http://x.invalid").pathname)) => {
  const read = openerOf(
    route ?? "some-pod",
    new URL(link, "http://x.invalid").searchParams,
    route ? undefined : pod,
  );
  if (!read.ok) throw Error(read.error);
  return read.opener;
};

describe("a Place holds values; a link spells each by its type", () => {
  test("a plain link opens a Place, and its link is that same text", () => {
    for (const link of ["/pods?runs=pod", "/settings?section=host"]) {
      const opener = fieldsOf(link);
      const route = routeAt(new URL(link, "http://x.invalid").pathname)!;
      const stored = canonicalPlace(route, opener);
      expect(stored.ok).toBe(true);
      expect(placeLink(routeAddress(route).path, { route, ...opener })).toBe(link);
    }
    expect(fieldsOf("/pods?runs=pod").fields).toEqual({ runs: "pod" });
  });

  test("a number is a number, an enum a bare string, a structured value its object", () => {
    expect(canonicalPlace("fans", fieldsOf("/fans?contextRadiusFt=15"))).toEqual({
      ok: true,
      fields: { contextRadiusFt: 15 },
    });
    expect(canonicalPlace("duct-loss", fieldsOf("/duct-loss?face=residential&cfm=1200"))).toEqual({
      ok: true,
      fields: { face: "residential", cfm: 1200 },
    });
    const system = { kind: "ids", ids: ["system-name:SA Lab"] };
    const link = `/duct-systems?system=${encodeURIComponent(JSON.stringify(system))}&target=A`;
    expect(fieldsOf(link).fields).toEqual({ system });
  });

  test("a second spelling does not read", () => {
    expect(() => fieldsOf("/pods?runs=%22pod%22")).not.toThrow();
    // A quoted enum is no enum: the Place refuses it.
    expect(canonicalPlace("pods", fieldsOf("/pods?runs=%22pod%22")).ok).toBe(false);
    expect(() => fieldsOf("/fans?contextRadiusFt=%2215%22")).toThrow(/does not read/);
    expect(
      canonicalPlace("fans", { document: null, work: null, fields: { contextRadiusFt: "15" } }).ok,
    ).toBe(false);
  });

  test("defaults are absent, and a Place holds no window or shell key", () => {
    const link = "/fans?inputSort=&context=glass&contextRadiusFt=10";
    expect(canonicalPlace("fans", fieldsOf(link))).toEqual({ ok: true, fields: {} });
    expect(canonicalPlace("fans", { document: null, work: null, fields: { thread: "x" } }).ok).toBe(
      false,
    );
  });
});

test("a patch's null resets a field: no builtin field holds null as anything but its default", () => {
  for (const route of routeKeys)
    for (const [name, field] of Object.entries(placeFieldsOf(route) ?? {}))
      if (field.schema.safeParse(null).success)
        expect(field.initial, `${route}.${name}`).toBeNull();
});

describe("an opener keeps window keys and shell keys out of a Place", () => {
  const windowSearch = "shell=tray&desk=whole&facing=settings&place=7&thread=t&fixture=f";

  test.each(routeKeys.filter((route) => placePolicy(route) !== "none"))(
    "%s opens bare when its address carries only window keys",
    (route) => {
      const address = routeAddress(route);
      expect(fieldsOf(`${address.path}?${windowSearch}`)).toEqual({
        document: null,
        work: null,
        fields: {},
      });
    },
  );

  test.each(["chat", "home"])("%s does not admit a Place from its address", (route) => {
    expect(openerOf(route, new URLSearchParams(windowSearch)).ok).toBe(false);
  });

  test("a registered Pod reads its own fields by its admitted declaration", () => {
    const opener = fieldsOf(`/pods/x?target=A&q=1&mode=b&${windowSearch}`);
    expect(opener).toEqual({ document: "A", work: null, fields: { q: 1, mode: "b" } });
    expect(canonicalPlace("some-pod", opener, pod)).toEqual({
      ok: true,
      fields: { q: 1, mode: "b" },
    });
    expect(canonicalPlace("some-pod", opener).ok).toBe(false);
    expect(placeLink("/pods/x", { route: "some-pod", ...opener }, pod)).toBe(
      "/pods/x?q=1&mode=b&target=A",
    );
  });

  test("a Place's link is its fields, document and Work", () => {
    const place = {
      route: "duct-loss",
      document: "A" as never,
      work: null,
      fields: { face: "residential" },
    };
    expect(placeLink("/duct-loss", place)).toBe("/duct-loss?face=residential&target=A");
    const { route: _route, ...opener } = place;
    expect(fieldsOf(placeLink("/duct-loss", place))).toEqual(opener);
  });

  test("a document's fields are named for every route kind, and a Place on no document holds none", () => {
    const system = { kind: "ids", ids: ["system-name:SA Lab"] };
    expect(documentFields("duct-systems")).toContain("system");
    expect(documentFields("some-pod", pod)).toEqual(["pick"]);
    expect(
      canonicalPlace("duct-systems", { document: null, work: null, fields: { system } }),
    ).toEqual({
      ok: false,
      error: "a duct-systems Place on no document holds no 'system'",
    });
    expect(
      canonicalPlace("duct-systems", { document: "A" as never, work: null, fields: { system } }).ok,
    ).toBe(true);
    expect(
      canonicalPlace("some-pod", { document: null, work: null, fields: { pick: "x" } }, pod).ok,
    ).toBe(false);
    // A document-owned field at its default is absent, so a bare Place on no document stands.
    expect(
      canonicalPlace("some-pod", { document: null, work: null, fields: { pick: "" } }, pod).ok,
    ).toBe(true);
  });
});

test("route fields leave window keys reserved", () => {
  for (const route of routeKeys) {
    const fields = routeAddress(route).schema.shape;
    expect(
      windowKeys.filter((key) => Object.hasOwn(fields, key)),
      route,
    ).toEqual([]);
  }
});

describe("a layers field", () => {
  test("opens on its declared set, and the address stays bare there", () => {
    const ducts = routeAddress("duct-systems");
    // The kernel pose's `default` is the picture's own default set (ADR 0035 rule 1).
    expect(ducts.defaults.layers).toBe("default");
    expect(ducts.write({ layers: ducts.defaults.layers })).toEqual({
      layers: undefined,
    });
    expect(routeAddress("space").link({ layers: ["meshes", "context", "cuts"] })).toBe("/space");
  });

  test("every layer off is none, and reads back as none", () => {
    expect(routeAddress("duct-systems").link({ layers: [] })).toBe("/duct-systems?layers=%5B%5D");
    expect(routeAddress("duct-systems").read({ layers: "[]" }).page.layers).toEqual([]);
    expect(
      routeAddress("rooms").read({ layers: JSON.stringify(["faces", "rails"]) }).page.layers,
    ).toEqual(["faces", "rails"]);
  });

  test("an unknown layer name falls to the default", () => {
    expect(routeAddress("duct-systems").read({ layers: "none" }).page.layers).toBe("default");
  });
  test("ducts carries each colour and stub-label toggle, and how context draws, in its address", () => {
    const ducts = routeAddress("duct-systems");
    for (const layer of ["system-colours", "stub-labels"] as const) {
      const url = ducts.link({ layers: [layer] });
      expect(url).toBe(`/duct-systems?${new URLSearchParams({ layers: JSON.stringify([layer]) })}`);
      expect(ducts.read({ layers: JSON.stringify([layer]) }).page.layers).toEqual([layer]);
    }
    // One `context` key; no layer aliases it. An enum is its bare text in a link.
    for (const context of ["off", "lines"] as const)
      expect(ducts.read({ context }).page.context).toBe(context);
  });
});

describe("the route address", () => {
  test("the thread sidebar query and sort round-trip on Pea and a docked route", () => {
    for (const key of ["chat", "duct-systems"] as const) {
      const at = routeAddress(key);
      const query = pickListPill(
        { ...emptyListSearch(), keywords: '"supply air"' },
        "scope",
        "attention",
      );
      const link = at.link({ threadSearch: query, threadSort: "recent" });
      const params = Object.fromEntries(new URL(link, "https://pe.test").searchParams);
      expect(at.read(params).page).toMatchObject({ threadSearch: query, threadSort: "recent" });
      expect(at.write({ threadSearch: threadSearchDefault(), threadSort: "" })).toMatchObject({
        threadSearch: undefined,
        threadSort: undefined,
      });
      expect(at.write({ threadSearch: emptyListSearch() }).threadSearch).toBe(
        JSON.stringify(emptyListSearch()),
      );
      expect(at.read({ threadSort: "invalid" }).page.threadSort).toBe("");
    }
    const ducts = routeAddress("duct-systems");
    expect(
      ducts.agent.patch.safeParse({
        threadSearch: pickListPill(emptyListSearch(), "scope", "archived"),
        threadSort: "title",
      }).success,
    ).toBe(true);
  });

  test("is one object per route, found by key or path", () => {
    expect(routeAddress("chat")).toBe(routeAddress("chat"));
    expect(routeOf("duct-systems")).toBe("duct-systems");
    expect(routeOf("nowhere")).toBeNull();
    expect(routeAt("/duct-loss")).toBe("duct-loss");
  });

  test("a route known only as a key is any route's address, still typed", () => {
    const key = routeOf("duct-systems")!;
    const at = routeAddress(key);
    const subject = { kind: "ids", ids: ["system-name:SA"] };
    const { page } = at.read({ system: JSON.stringify(subject) });
    // The old tuple spelling is refused at the URL door, never migrated.
    const old = at.read({
      system: JSON.stringify({ kind: "ids", ids: [JSON.stringify(["ducts-system", "SA"])] }),
    });
    expect("system" in old.page ? old.page.system : null).toEqual({ kind: "ids", ids: [] });
    // The union of every route's page narrows by its keys; a page of no route is refused.
    expect("system" in page ? page.system : null).toEqual(subject);
    expect(at.link(page)).toBe(
      `/duct-systems?${new URLSearchParams({ system: JSON.stringify(subject) })}`,
    );
    // @ts-expect-error no route links a `bogus` key
    expect(() => at.link({ bogus: true })).toThrow("duct-systems links carry no 'bogus'");
    // A union that mixes leasing and non-leasing routes may hold no lease.
    // @ts-expect-error possibly undefined
    expect(at.agent.keys).toContain("system");
  });

  test("a link drops defaults and drafts and keeps the carry", () => {
    const pea = routeAddress("chat");
    const { page, carry } = pea.read({ turn: "3", prompt: "draft", thread: "t1" });
    expect(carry).toEqual({ thread: "t1" });
    expect(pea.link(page, carry)).toBe("/pea?turn=3&thread=t1");
    expect(pea.write(page)).toMatchObject({ prompt: "draft" });
  });

  test("a Place's fields are canonical, and what cannot be read is refused", () => {
    const place = (link: string) => canonicalPlace("space", fieldsOf(link));
    expect(place("/space?mode=top&shell=tray&target=x")).toEqual({
      ok: true,
      fields: { mode: "top" },
    });
    expect(place("/space?mode=side").ok).toBe(false);
    // The mode's rule between fields: an orbit viewport is no pose for an axis.
    expect(place("/space?mode=top&viewport=orbit:1,2,3@0,0,0").ok).toBe(false);
  });

  test("a transition resets an unnamed key its rule breaks and refuses a named one", () => {
    const space = routeAddress("space");
    const orbit: OrbitViewport = { kind: "orbit", yaw: 0, elev: 0, zoom: 1, pivot: [0, 0, 0] };
    const current = { ...space.defaults, viewport: orbit };
    expect(space.transition(current, { mode: "top" })).toMatchObject({
      ok: true,
      patch: { mode: "top", viewport: null },
    });
    expect(space.transition(current, { mode: "top", viewport: orbit }).ok).toBe(false);
  });

  test("Pea's lease writes and takes its keys as values", () => {
    const space = routeAddress("space");
    const agent = space.agent;
    expect(agent.patch.safeParse({ scene: "x" }).success).toBe(false);
    const lease = agent.write(space.defaults);
    expect(lease.mode).toBe("3d");
    expect(agent.patch.parse({ mode: "top" })).toEqual({ mode: "top" });
    expect(routeAddress("duct-loss").agent.patch.safeParse({ cfm: 1200 }).success).toBe(true);
    expect(routeAddress("duct-loss").agent.patch.safeParse({ cfm: "1200" }).success).toBe(false);
  });
});

describe("the thin routes adopt the contract", () => {
  test("ducts list queries and sorts round-trip through links and the agent lease", () => {
    const ducts = routeAddress("duct-systems");
    const patch = {
      systemSearch: pickListPill({ ...emptyListSearch(), keywords: "" }, "status", "priced"),
      systemSort: "loss" as const,
      rulingSearch: pickListPill({ ...emptyListSearch(), keywords: "" }, "kind", "heal"),
      rulingSort: "status" as const,
      treeSearch: { ...emptyListSearch(), keywords: "12345" },
      treeSort: "name" as const,
    };
    const params = Object.fromEntries(new URL(ducts.link(patch), "https://pe.test").searchParams);
    expect(ducts.read(params).page).toMatchObject(patch);
    expect(ducts.agent.patch.safeParse(patch).success).toBe(true);
    expect(ducts.keys).not.toContain("diagnostic");
  });

  test("Pea sets what the page shows and nothing the person's press owns", () => {
    expect(routeAddress("duct-loss").agent.keys).toContain("cfm");
    expect(routeAddress("settings").agent.patch.parse({ section: "none" })).toEqual({
      section: "none",
    });
    expect(routeAddress("settings").agent.patch.safeParse({ section: '"none"' }).success).toBe(
      false,
    );
    expect(routeAddress("settings").agent.patch.safeParse({ session: 5 }).success).toBe(false);
    // A Page is a tool (ADR 0062): Pea opens and sets it like any other. Pea does not lease /pea.
    expect(routeAddress("page").agent.keys).toContain("page");
    expect(routeAddress("chat").agent).toBeUndefined();
    // Ops is the admin door: Pea runs an operation through pe_do, not a second path to it.
    expect(routeAddress("ops").agent).toBeUndefined();
  });
});

test("typed list search retains refused filter content and retires grammar URL keys", () => {
  const at = routeAddress("duct-systems");
  for (const raw of [
    JSON.stringify({ ...emptyListSearch(), v: 9 }),
    JSON.stringify(pickListPill(emptyListSearch(), "missing", "x")),
  ]) {
    const restored = at.read({ systemSearch: raw }).page.systemSearch;
    expect(listSearchRefusal(restored, ["airType", "status", "needsFix"])).toBeTruthy();
    expect(listSearchCodec.encode(restored)).toContain(restored.keywords);
  }
  for (const key of ["systemQuery", "rulingQuery", "treeQuery", "inputQuery", "threadQuery"])
    expect(at.keys).not.toContain(key);
  expect(at.write({ systemSearch: emptyListSearch() })).toEqual({ systemSearch: undefined });
});

test("a module route's Place refuses an undeclared name and a value that does not read", () => {
  const place = (fields: Record<string, string>) => ({ document: null, work: null, fields });
  expect(canonicalPlace("duct-loss", place({ bogus: "x" })).ok).toBe(false);
  expect(canonicalPlace("duct-loss", place({ shape: JSON.stringify("hexagon") })).ok).toBe(false);
});
