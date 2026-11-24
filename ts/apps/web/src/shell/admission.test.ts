import { readFileSync, writeFileSync } from "node:fs";
import {
  documentKeySchema,
  type DocumentKey,
  type DocumentLineageEvent,
} from "@pe/agent-contracts";
import { setRuntimeTraceSink, type RuntimeTraceEvent } from "@pe/runtime/trace-port";
import { expect, test } from "vite-plus/test";
import {
  admissionVisible,
  advanceAdmission,
  createAdmission,
  projectAdmissionEntry,
  type AdmissionAddress,
  type AdmissionCut,
  type AdmissionPlace,
  type AdmissionState,
} from "./admission";

const a = documentKeySchema.parse("project:file:a");
const b = documentKeySchema.parse("project:file:b");
const c = documentKeySchema.parse("project:file:c");
const d = documentKeySchema.parse("project:file:d");
const fence = (openId: string, keyEpoch = 0) => ({ incarnationId: "sdk", openId, keyEpoch });
const aDoc = { key: a, fence: fence("open-a") };
const bDoc = { key: b, fence: fence("open-b") };
const cDoc = { key: c, fence: fence("open-a", 1) };
const saved: DocumentLineageEvent = {
  kind: "save-as",
  lineageId: "move-1",
  seq: 1,
  incarnationId: "sdk",
  fromKey: a,
  toKey: c,
  fromFence: aDoc.fence,
  toFence: cDoc.fence,
};
const cut = (
  documents: AdmissionCut["documents"] = [aDoc],
  saveAs: AdmissionCut["saveAs"] = [],
  parked?: AdmissionPlace,
): AdmissionCut => ({ documents, saveAs, parked });
const address = (pin: DocumentKey | null = null, fields: AdmissionAddress["fields"] = {}) => ({
  pin,
  fields,
});
const start = (input = address(), inventory = cut()) =>
  createAdmission(inventory, { token: "one", address: input });
const claim = (s: AdmissionState) => advanceAdmission(s, { kind: "claim" });
const current = (s: AdmissionState) => s.entries[s.cursor]!;
const pick = (s: AdmissionState, key: DocumentKey) => advanceAdmission(s, { kind: "pick", key });
const traverse = (s: AdmissionState, token: string) =>
  advanceAdmission(s, { kind: "traverse", token });
const inventory = (s: AdmissionState, next: AdmissionCut) =>
  advanceAdmission(s, { kind: "cut", cut: next });
const memory = (key: DocumentKey, fields: AdmissionAddress["fields"], order = 1): AdmissionPlace =>
  new Map([
    [key, new Map(Object.entries(fields).map(([field, value]) => [field, { value, order }]))],
  ]);
const allowed = (fields: AdmissionAddress["fields"]) =>
  new Map(Object.entries(fields).map(([field, value]) => [field, new Set([value])]));
function load(s: AdmissionState, fields: AdmissionAddress["fields"]) {
  if (s.binding.phase !== "loading") throw Error("Claim must request a roster");
  return advanceAdmission(s, {
    kind: "roster-ready",
    read: s.binding.read,
    allowed: allowed(fields),
  });
}
function push(s: AdmissionState, token: string, requested: AdmissionAddress) {
  return advanceAdmission(advanceAdmission(s, { kind: "request-push", address: requested }), {
    kind: "settle-push",
    result: { kind: "pushed", token },
  });
}

test("SoleResolves only when a complete roster has one open document or one exact pin", () => {
  expect(claim(start()).binding).toMatchObject({ phase: "loading", read: { target: aDoc } });
  expect(claim(start(address(), cut([aDoc, bDoc]))).binding.phase).toBe("idle");
  expect(claim(start(address(b), cut())).binding.phase).toBe("idle");
  expect(claim(start(address(b), cut([aDoc, bDoc]))).binding).toMatchObject({
    phase: "loading",
    read: { target: bDoc },
  });
  expect(
    claim(start(address(a), cut([aDoc, { key: a, fence: fence("second-a") }]))).binding.phase,
  ).toBe("idle");
});

test("NoLossWhileLoading holds the address, hides its projection and fences stale roster delivery", () => {
  const fields = { plan: "planned", focus: "focused" };
  const first = claim(start(address(null, fields)));
  expect(current(first).fields).toEqual(fields);
  expect(admissionVisible(first)).toEqual({});
  if (first.binding.phase !== "loading") throw Error("Expected a read");
  const next = claim(inventory(first, cut([bDoc])));
  expect(
    advanceAdmission(next, {
      kind: "roster-ready",
      read: first.binding.read,
      allowed: allowed(fields),
    }),
  ).toBe(next);
  if (next.binding.phase !== "loading") throw Error("Expected a new read");
  expect(
    advanceAdmission(next, {
      kind: "roster-ready",
      read: { ...next.binding.read, target: { key: b, fence: fence("other-b") } },
      allowed: allowed(fields),
    }),
  ).toBe(next);
  expect(load(next, fields).binding.phase).toBe("ready");
});

test.each(["plan", "focus"] as const)("NoForeign%s, across the field admission matrix", (field) => {
  // Exhaust the combinations of source authority, independent roster decisions and field bytes.
  for (const pin of [null, a, b]) {
    for (const value of ["left", "right"]) {
      for (const accepts of [false, true]) {
        const fields = { [field]: value };
        const s = claim(start(address(pin, fields), cut(pin === b ? [bDoc] : [aDoc])));
        expect(admissionVisible(s)).toEqual({});
        const settled = load(s, accepts ? fields : {});
        expect(admissionVisible(settled)).toEqual(accepts ? fields : {});
        expect(settled.places.get(pin ?? a)?.get(field)?.value).toBe(
          !accepts && pin ? value : undefined,
        );
      }
    }
  }
});

test("BackRestores and ForwardRestores the addressed entry and preserve an absent claimed field", () => {
  const one = load(claim(start(address(a, { plan: "one" }))), { plan: "one" });
  const two = load(claim(push(one, "two", address(a, { focus: "two" }))), { focus: "two" });
  const shared = inventory(
    two,
    cut([aDoc], [], memory(a, { plan: "stranger", focus: "stranger" })),
  );
  const back = load(claim(traverse(shared, "one")), { plan: "one", focus: "stranger" });
  expect(admissionVisible(back)).toEqual({ plan: "one" });
  const forward = load(claim(traverse(back, "two")), { plan: "stranger", focus: "two" });
  expect(admissionVisible(forward)).toEqual({ focus: "two" });
});

test("An unresolved entry seeds once on first claim, including on Back", () => {
  const unresolved = claim(start(address(a), cut([])));
  expect(current(unresolved).last).toBeNull();
  const second = push(unresolved, "two", address(b));
  const host = inventory(second, cut([aDoc], [], memory(a, { plan: "seed" })));
  const first = load(claim(traverse(host, "one")), { plan: "seed" });
  expect(admissionVisible(first)).toEqual({ plan: "seed" });
  // Reload, restart and discard are model-only actions (wave 5); a production field replace on the
  // claimed entry reaches the same no-reseed state.
  const cleared = advanceAdmission(first, { kind: "replace-fields", fields: {} });
  const repeated = load(claim(cleared), { plan: "seed" });
  expect(admissionVisible(repeated)).toEqual({});
  expect(current(repeated).last).toEqual(aDoc);
});

test("Picker parks owned bytes on Commit and only their own lineage restores", () => {
  const fields = { plan: "one", focus: "both" };
  const ready = load(claim(start(address(null, fields))), fields);
  const open = inventory(ready, cut([aDoc, bDoc]));
  const picked = pick(open, b);
  expect(current(picked).fields).toEqual(fields);
  const retargeted = claim(picked);
  expect(current(retargeted).fields).toEqual({});
  expect(retargeted.places.get(a)?.get("plan")?.value).toBe("one");
  expect(retargeted.places.get(a)?.get("focus")?.value).toBe("both");
  const returned = load(claim(pick(retargeted, a)), fields);
  expect(admissionVisible(returned)).toEqual(fields);
  const left = claim(pick(returned, b));
  const stolen = inventory(
    left,
    cut([aDoc, bDoc], [], memory(a, { plan: "stranger", focus: "stranger" })),
  );
  expect(
    admissionVisible(load(claim(pick(stolen, a)), { plan: "stranger", focus: "stranger" })),
  ).toEqual({});
});

test("Same-URL pushes consume a request and install a fresh router token, including after truncation", () => {
  const url = address(a, { plan: "one" });
  const one = start(url);
  const requested = advanceAdmission(one, { kind: "request-push", address: url });
  const settle = { kind: "settle-push", result: { kind: "pushed", token: "one" } } as const;
  expect(() => advanceAdmission(requested, settle)).toThrow("fresh entry token");
  const two = advanceAdmission(requested, { ...settle, result: { kind: "pushed", token: "two" } });
  expect(two.entries.map(({ token }) => token)).toEqual(["one", "two"]);
  expect(two.entries[0]).toBe(one.entries[0]);
  const three = push(traverse(two, "one"), "three", url);
  expect(three.entries.map(({ token }) => token)).toEqual(["one", "three"]);
  expect(() => push(three, "two", url)).toThrow("fresh entry token");
  const blocked = advanceAdmission(requested, { kind: "settle-push", result: { kind: "blocked" } });
  expect(blocked.entries).toBe(one.entries);
  expect(blocked.request).toBeNull();
});

test("A pending push can settle after a roster response or a Save As cut", () => {
  const fields = { plan: "one" };
  const loading = claim(start(address(a, fields)));
  const requested = advanceAdmission(loading, {
    kind: "request-push",
    address: address(a, fields),
  });
  const ready = load(requested, fields);
  const blocked = advanceAdmission(ready, { kind: "settle-push", result: { kind: "blocked" } });
  expect(admissionVisible(blocked)).toEqual(fields);
  const moved = inventory(ready, cut([cDoc], [saved]));
  const pushed = advanceAdmission(moved, {
    kind: "settle-push",
    result: { kind: "pushed", token: "two" },
  });
  expect(current(pushed).pin?.key).toBe(c);
  expect(admissionVisible(load(claim(pushed), fields))).toEqual(fields);
});

test.each(["pick", "push"] as const)(
  "%s parks the forward stack farthest to nearest before Save As",
  (kind) => {
    const oldTo = memory(c, { plan: "old", focus: "keep" }, 5);
    const head = start(address(a), cut([aDoc], [], oldTo));
    const near = push(head, "near", address(a, { plan: "near" }));
    const far = push(near, "far", address(a, { plan: "far" }));
    const back = traverse(far, "one");
    const truncated = kind === "pick" ? pick(back, a) : push(back, "next", address(a));
    expect(truncated.places.get(a)?.get("plan")).toEqual({ value: "near", order: 7 });
    const moved = inventory(truncated, cut([cDoc], [saved]));
    expect(moved.places.has(a)).toBe(false);
    expect(moved.places.get(c)?.get("plan")?.value).toBe("near");
    expect(moved.places.get(c)?.get("focus")?.value).toBe("keep");
  },
);

test("Save As moves inactive entry identity and fields and replays a durable two-hop journal", () => {
  const fields = { plan: "one", focus: "both" };
  const first = load(claim(start(address(a, fields), cut([aDoc], [], memory(a, fields)))), fields);
  const second = push(first, "two", address(a));
  const savedAgain = {
    ...saved,
    lineageId: "move-2",
    seq: 2,
    fromKey: c,
    toKey: d,
    fromFence: cDoc.fence,
    toFence: fence("open-a", 2),
  };
  const finalCut = cut([{ key: d, fence: savedAgain.toFence }], [saved, savedAgain]);
  const result = inventory(second, finalCut);
  expect(result.entries.map(({ pin }) => pin?.key)).toEqual([d, d]);
  expect(result.entries[0]?.own.get("plan")?.owner.key).toBe(d);
  expect(result.places.has(a)).toBe(false);
  expect(result.places.get(d)?.get("plan")?.value).toBe("one");
  expect(admissionVisible(load(claim(traverse(result, "one")), fields))).toEqual(fields);
  const boot = createAdmission(finalCut, {
    token: "one",
    address: address(a, fields),
    checkpoint: current(first),
  });
  expect(current(boot).pin?.key).toBe(d);
  const otherLifetime = {
    ...saved,
    fromFence: fence("another-open"),
    toFence: fence("another-open", 1),
  };
  expect(projectAdmissionEntry(current(first), [otherLifetime]).pin?.key).toBe(a);
});

test("A cold Back imports the reached browser checkpoint through committed Save As lineage", () => {
  const fields = { plan: "earlier" };
  const before = load(claim(start(address(a, fields))), fields);
  const checkpoint = current(before);
  const reopened = createAdmission(cut([cDoc], [saved]), {
    token: "two",
    address: address(c),
    position: 1,
  });
  const back = advanceAdmission(reopened, {
    kind: "traverse",
    token: checkpoint.token,
    reached: { position: 0, address: address(a, fields), checkpoint },
  });
  expect(current(back).pin?.key).toBe(c);
  expect(admissionVisible(load(claim(back), fields))).toEqual(fields);
  expect(current(traverse(back, "two")).token).toBe("two");
});

test("A roster receipt from a retired admission instance cannot settle a fresh read", () => {
  const fields = { plan: "one" };
  const retired = claim(start(address(a, fields)));
  const fresh = claim(start(address(a, fields)));
  if (retired.binding.phase !== "loading") throw Error("Expected a retired read");
  expect(
    advanceAdmission(fresh, {
      kind: "roster-ready",
      read: retired.binding.read,
      allowed: allowed(fields),
    }),
  ).toBe(fresh);
  expect(admissionVisible(load(fresh, fields))).toEqual(fields);
});

test("A roster receipt cannot settle a later claim with the same token and fence", () => {
  const fields = { plan: "one" };
  let state = claim(start(address(a, fields)));
  let seed = 0x1313;
  for (let trial = 0; trial < 32; trial++) {
    if (state.binding.phase !== "loading") throw Error("Expected a roster claim");
    const read = state.binding.read;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    state = claim(inventory(state, cut([{ key: a, fence: fence(`other-${seed}`) }])));
    state = claim(inventory(state, cut()));
    expect(advanceAdmission(state, { kind: "roster-ready", read, allowed: allowed(fields) })).toBe(
      state,
    );
    expect(admissionVisible(load(state, fields))).toEqual(fields);
  }
});

test.each(["detach", "clone"] as const)(
  "%s begins an empty lifetime without moving the source",
  (kind) => {
    const fields = { plan: "source" };
    const initial = load(
      claim(start(address(a, fields), cut([aDoc], [], memory(a, fields)))),
      fields,
    );
    const fork = { key: c, fence: fence("fork") };
    const next = inventory(initial, cut([fork], [{ ...saved, kind, toFence: fork.fence }]));
    expect(next.entries[0]?.pin?.key).toBe(a);
    expect(next.places.has(c)).toBe(false);
    expect(next.places.get(a)?.get("plan")?.value).toBe("source");
    expect(admissionVisible(load(claim(push(next, "two", address(c))), fields))).toEqual({});
  },
);

type Witness = Extract<RuntimeTraceEvent, { kind: "transition-admission" }>;
function replayLiteral(events: readonly Witness[]): string {
  const begin = events[0]!.before;
  const opened = events.find(
    ({ action, before, after }) =>
      action === "cut" && before.documents.length === 1 && after.documents.length === 2,
  )!.after;
  const saved = events.find(
    ({ action, before, after }) =>
      action === "cut" && before.documents.length === 1 && after.documents.length === 1,
  )!.after;
  const a = begin.documents[0]!;
  const keys = new Map([
    [0, "NONE"],
    [a, "A"],
    [opened.documents.find((key) => key !== a)!, "B"],
    [saved.documents[0]!, "C"],
  ]);
  const tokens = new Map(
    events.flatMap(({ after }) => after.entries.map(({ token }, i) => [token, i + 1] as const)),
  );
  const [plan, focus] = begin.entries[0]!.fields;
  function pair(fields: Witness["before"]["visible"]) {
    const value = (slot: readonly [number, number]) => {
      const found = fields.find(([field]) => field === slot[0]);
      if (!found) return "NONE";
      if (found[1] !== slot[1]) throw Error("Unexpected trace fixture value");
      return "A";
    };
    return [value(plan!), value(focus!)];
  }
  function mark(state: Witness["before"]) {
    return [
      state.documents.map((key) => keys.get(key)).sort(),
      state.cursor + 1,
      state.entries.map((e) => [
        tokens.get(e.token),
        keys.get(e.pin),
        keys.get(e.key),
        pair(e.fields),
      ]),
      state.request ? [keys.get(state.request.pin), pair(state.request.fields)] : [],
      keys.get(state.target),
      state.phase,
      pair(state.visible),
      ["A", "B", "C"].map((key) =>
        pair(state.parks.find(([id]) => keys.get(id) === key)?.[1] ?? []),
      ),
    ];
  }
  const tla = (value: unknown): string =>
    Array.isArray(value)
      ? "<<" + value.map(tla).join(", ") + ">>"
      : typeof value === "string" || typeof value === "number"
        ? JSON.stringify(value)
        : (() => {
            throw Error("Trace fixture cannot be projected");
          })();
  return events
    .map(({ action, before, after }) => {
      const kind =
        action === "cut"
          ? after.documents.length > before.documents.length
            ? "Open"
            : after.documents.length < before.documents.length
              ? "Close"
              : "SaveAs"
          : action;
      return "  " + tla([kind, mark(before), mark(after)]);
    })
    .join(",\n");
}

test("the engine emits the captured TRANSITION replay through the runtime trace port", () => {
  const events: Witness[] = [];
  const restore = setRuntimeTraceSink((event) => {
    if (event.kind === "transition-admission") events.push(event);
  });
  try {
    const fields = { plan: "plan-a", focus: "focus-a" };
    let state = load(claim(start(address(null, fields))), fields);
    state = inventory(state, cut([aDoc, bDoc]));
    state = load(claim(pick(state, b)), {});
    state = load(claim(pick(state, a)), fields);
    state = inventory(state, cut());
    state = push(state, "two", address(a, fields));
    state = inventory(state, cut([cDoc], [saved]));
    state = load(claim(traverse(state, "one")), fields);
    state = load(claim(traverse(state, "two")), fields);
    expect(admissionVisible(state)).toEqual(fields);
  } finally {
    restore();
  }
  const captured = replayLiteral(events);
  if (process.env.PE_ADMISSION_TRACE)
    writeFileSync(process.env.PE_ADMISSION_TRACE, captured + "\n");
  else {
    const spec = readFileSync(
      new URL("../../../../tools/kernel-tla/models/TraceTransitionAdmission.tla", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(spec).toContain("Captured == <<\n" + captured + "\n>>");
  }
});
