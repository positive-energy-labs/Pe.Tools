import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Script } from "node:vm";

const sharedUrl = new URL("../pages/tour/instruments.mjs", import.meta.url);
const documentAct = {
  key: "fixture:doc",
  fence: { incarnationId: "session", keyEpoch: 0, openId: "doc" },
};
// Page factory/reducer coverage; the Pod register() graph is exercised through
// the real kernel in apps/web/src/route/pod-loader.test.ts.
const module = async () => {
  const { createInstruments } = await import(sharedUrl);
  const { initialCircuitState, circuitReduce } = await import("../pages/tour/circuits.mjs");
  return { initial: initialCircuitState, reducer: circuitReduce, create: createInstruments };
};

test("authored instrument labels retain their exact Unicode", async () => {
  const source = await readFile(sharedUrl, "utf8");
  for (const mark of ["\u00b7", "\u25b3", "\u0394", "\u00d7", "\u03c6", "\u2192"])
    assert.ok(source.includes(mark), `Missing instrument mark ${mark}`);
  assert.doesNotMatch(source, /[\u00c2\u00c3\u00ce\u00cf]/);
});

function harness(initial, reducer, options = {}) {
  let state = structuredClone(initial);
  const effects = [];
  const calls = [];
  const themes = [];
  const hooks = [];
  let hook = 0;
  const React = {
    Fragment: "fragment",
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (value) => {
      const index = hook++;
      if (!(index in hooks)) hooks[index] = value;
      return [
        hooks[index],
        (next) => {
          hooks[index] = next;
        },
      ];
    },
    useEffect: (fn) => effects.push(fn),
  };
  const ui = {
    ...React,
    ...Object.fromEntries(
      [
        "ArtifactFrame",
        "Switcher",
        "Picker",
        "Input",
        "Table",
        "Code",
        "Mermaid",
        "Button",
        "HintHost",
      ].map((key) => [key, key]),
    ),
    writeTheme: (theme) => themes.push(theme),
  };
  const target = { title: "Model copy", kind: "project" };
  const api = {
    ui,
    sources: {},
    getState: () => state,
    useState: () => ({
      state,
      fire: (event) => {
        state = reducer(state, event);
      },
    }),
    target: async () => target,
    documentAct: async () => documentAct,
    sameDocumentAct: (first, second) =>
      !!first?.fence &&
      !!second?.fence &&
      first.key === second.key &&
      first.fence.incarnationId === second.fence.incarnationId &&
      first.fence.keyEpoch === second.fence.keyEpoch &&
      first.fence.openId === second.fence.openId,
    read: async (key, input) => {
      calls.push({ key, input });
      return { entries: [] };
    },
    do: async (key, input) => {
      calls.push({ key, input });
      return { v: 1, rows: [], total: 0, copyOnly: true };
    },
    ...options,
  };
  return {
    api,
    calls,
    effects,
    themes,
    state: () => state,
    render: (component) => {
      hook = 0;
      return component();
    },
  };
}
function all(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...(node.children || []).flat(Infinity).flatMap(all)];
}
function button(tree, label) {
  return all(tree).find((node) => node.props.label === label);
}
function expand(node) {
  if (!node || typeof node !== "object") return node;
  if (typeof node.type === "function") return expand(node.type(node.props));
  return { ...node, children: (node.children || []).flat(Infinity).map(expand) };
}

test("circuit census consumes the script Result value directly", async () => {
  const route = await module();
  const h = harness(route.initial, route.reducer);
  const component = route.create(h.api);
  const tree = h.render(component);
  const panels = all(tree).find((node) => node.props["aria-label"] === "Panel names");
  panels.props.onChange({ target: { value: "LP-1" } });
  await button(h.render(component), "Read circuits").props.onPress();
  assert.ok(h.state().reading, "Read circuits did not publish a reading");
  assert.equal(h.state().reading.total, 0);
  assert.equal(h.state().reading.copyOnly, true);
  assert.deepEqual(h.state().reading.rows, []);
  const census = h.calls.find((c) => c.key === "script:@snowdon-circuits/src/Census.cs");
  assert.deepEqual(census?.input, { timeoutSeconds: 60 });
});

test("circuit inspection invokes InspectRun.cs without stale permissionMode", async () => {
  const route = await module();
  const row = {
    id: 91,
    panel: "LP-1",
    number: "7",
    load: "Lights",
    size: "10",
    length: 200,
    amps: 10,
    voltage: 120,
    phase: "1",
    material: "Copper",
    elementIds: [12],
  };
  const initial = route.reducer(
    route.reducer(route.initial, {
      v: 1,
      type: "reading",
      reading: {
        document: { key: documentAct.key, title: "Model copy" },
        act: documentAct,
        at: 123,
        copyOnly: true,
        rows: [row],
      },
    }),
    { v: 1, type: "select", id: 91 },
  );
  const h = harness(initial, route.reducer);
  h.api.do = async (key, input, act) => {
    h.calls.push({ key, input, act });
    return key === "revit.context.lens" ? { viewId: 7 } : { ok: true };
  };
  await button(route.create(h.api)(), "Inspect selected circuit").props.onPress();
  const inspect = h.calls.find((c) => c.key === "script:@snowdon-circuits/src/InspectRun.cs");
  assert.deepEqual(inspect?.input, { timeoutSeconds: 60 });
  assert.deepEqual(inspect?.act, documentAct);
});

test("the portable Page authors theme changes through its reducer", async () => {
  const route = await module();
  const h = harness({ ...route.initial, theme: "dark" }, route.reducer);
  button(route.create(h.api)(), "Change theme").props.onPress();
  assert.equal(h.state().theme, "light");
});

test("generated hosted Page executes the shared instruments with its pe.state adapter", async () => {
  const route = await module();
  const h = harness(route.initial, route.reducer);
  let mounted;
  let kernel;
  const source = await readFile(new URL("../pages/tour/index.html", import.meta.url), "utf8");
  const sources = /<script id="page-source" type="application\/json">([\s\S]*?)<\/script>/.exec(
    source,
  )[1];
  const window = {};
  const context = {
    structuredClone,
    URLSearchParams,
    console,
    window,
    location: { hash: "", pathname: "/pages/snowdon-circuits--tour/", search: "" },
    history: { replaceState() {} },
    document: {
      getElementById: (id) => (id === "page-source" ? { textContent: sources } : {}),
      documentElement: { dataset: {}, style: {}, classList: { toggle() {} } },
    },
    pe: {
      uiReady: Promise.resolve(),
      target: async () => ({ title: "Model copy", kind: "project" }),
      ui: {
        ...h.api.ui,
        h: h.api.ui.createElement,
        createRoot: () => ({
          render: (element) => {
            mounted = expand(element);
          },
        }),
      },
      // The Page's one state door (W45): the Page event log reduced over `base`.
      state: async ({ reduce, base, render }) => {
        kernel = {
          state: base,
          log: [],
          fire: (event) => {
            kernel.log.push(event);
            kernel.state = reduce(kernel.state, event);
            render(kernel.state);
          },
        };
        return kernel;
      },
      describe() {},
    },
  };
  for (const [, script] of source.matchAll(/<script>([\s\S]*?)<\/script>/g))
    await new Script(script).runInNewContext(context);
  for (const effect of h.effects) effect();
  await Promise.resolve();
  assert.ok(button(mounted, "Change theme"));
  assert.ok(button(mounted, "Read circuits"));
  assert.equal(button(mounted, "Export snapshot"), undefined);
  const target = all(mounted).find((node) => node.props["aria-label"] === "Design target percent");
  target.props.onChange({ target: { value: "4" } });
  assert.equal(kernel.state.target, "4");
  assert.equal(window.pageState.state.v, 1);
});

test("the live Page keeps real reading identity when adjusting design target", async () => {
  const route = await module();
  const row = {
    id: 91,
    panel: "LP-1",
    number: "7",
    load: "Lights",
    size: "10",
    length: 200,
    amps: 10,
    voltage: 120,
    phase: "1",
    material: "Copper",
    elementIds: [],
  };
  const reading = {
    document: { key: documentAct.key, title: "Model copy" },
    act: documentAct,
    at: 123,
    copyOnly: true,
    rows: [row],
  };
  const initial = route.reducer(route.reducer(route.initial, { v: 1, type: "reading", reading }), {
    v: 1,
    type: "select",
    id: 91,
  });
  const live = harness(initial, route.reducer);
  const tree = route.create(live.api)();
  assert.equal(button(tree, "Export snapshot"), undefined);
  assert.ok(button(tree, "Read circuits"));
  const target = all(tree).find((node) => node.props["aria-label"] === "Design target percent");
  target.props.onChange({ target: { value: "4" } });
  assert.equal(live.state().target, "4");
  assert.deepEqual(live.state().reading, reading);
  assert.equal(live.state().selectedId, 91);
  assert.deepEqual(live.calls, []);
});

test("wire preparation uses exact evidence and a changed opening refuses before dispatch", async () => {
  const route = await module();
  const evidence = {
    elementId: 91,
    parameterId: -114,
    storageType: "String",
    isReadOnly: false,
    rawValue: "12",
  };
  const row = {
    id: 91,
    size: "10",
    length: 200,
    amps: 10,
    voltage: 120,
    phase: "1",
    material: "Copper",
    elementIds: [],
    wireParameter: { parameterId: -114 },
  };
  const state = {
    ...route.initial,
    selectedId: 91,
    reading: { document: { key: documentAct.key }, act: documentAct, rows: [row], copyOnly: true },
  };
  const exact = harness(state, route.reducer);
  exact.api.do = async (key, input, act) => {
    exact.calls.push({ key, input, act });
    return { results: [{ current: evidence }] };
  };
  await button(route.create(exact.api)(), "Prepare wire proposal").props.onPress();
  assert.equal(exact.calls[0].key, "revit.apply.parameter-values");
  assert.equal(exact.calls[0].input.dryRun, true);
  assert.deepEqual(exact.calls[0].act, documentAct);
  assert.deepEqual(exact.state().proposal.input.edits[0].expected, evidence);
  const changed = harness(state, route.reducer, {
    documentAct: async () => ({
      ...documentAct,
      fence: { ...documentAct.fence, openId: "other" },
    }),
  });
  await button(route.create(changed.api)(), "Prepare wire proposal").props.onPress();
  assert.deepEqual(changed.calls, []);
  assert.equal(changed.state().proposal, null);
});

test("copy-only wire guard refuses before any dispatch", async () => {
  const route = await module();
  const row = {
    id: 91,
    size: "10",
    length: 200,
    amps: 10,
    voltage: 120,
    phase: "1",
    material: "Copper",
    elementIds: [],
    wireParameter: { parameterId: -114 },
  };
  for (const [title, copyOnly] of [
    ["Model", true],
    ["Model copy", false],
  ]) {
    const state = {
      ...route.initial,
      selectedId: 91,
      reading: { document: { key: documentAct.key }, act: documentAct, rows: [row], copyOnly },
    };
    const h = harness(state, route.reducer, {
      target: async () => ({ title, kind: "project" }),
    });
    await button(route.create(h.api)(), "Prepare wire proposal").props.onPress();
    assert.deepEqual(h.calls, []);
    assert.equal(h.state().proposal, null);
  }
});

test("empty panel names refuse before census", async () => {
  const route = await module();
  const h = harness(route.initial, route.reducer);
  await button(route.create(h.api)(), "Read circuits").props.onPress();
  assert.deepEqual(h.calls, []);
});
