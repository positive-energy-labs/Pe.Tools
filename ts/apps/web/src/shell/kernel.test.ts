import {
  documentKeySchema,
  routeViewRoutes,
  type ShellCut,
  type ShellDomain,
  type ShellFrame,
} from "@pe/agent-contracts";
import { expect, test, vi } from "vite-plus/test";
import { createShellKernel } from "./kernel";

const kernel = () =>
  createShellKernel({
    sendPlace: async () => ({ kind: "refused", reason: "closed" }),
  });

function cut(epoch: number, rev: number, failure?: string): ShellCut {
  const basis = { incarnation: 1, epoch, rev };
  const vector = {
    Machine: basis,
    Inventory: basis,
    Places: basis,
    Work: basis,
    Runs: basis,
    Threads: basis,
  };
  const frame = (domain: ShellDomain, value: unknown): ShellFrame => ({
    domain,
    basis,
    vector,
    outcome: { kind: "success", value },
  });
  return {
    Machine: frame("Machine", null),
    Inventory: failure
      ? { domain: "Inventory", basis, vector, outcome: { kind: "failure", error: failure } }
      : frame("Inventory", { documents: [{ key: "project:file:c:/jobs/a.rvt" }] }),
    Places: frame("Places", { places: [] }),
    Work: frame("Work", null),
    Runs: frame("Runs", null),
    Threads: frame("Threads", null),
  };
}

test("a retained frame reads immutable bytes and only a minted view reads", () => {
  const { frame, root } = kernel();
  const before = frame.view();
  root.offer(cut(1, 1), true);
  const current = frame.view();
  expect(frame.read(current)?.cut?.Places.basis.rev).toBe(1);
  expect(frame.read(before)?.cut).toBeNull();
  expect(frame.read({ ...current })).toBeUndefined();
});

test("a cut ratchets by domain, preserves failure, and rejects a torn attachment", () => {
  const { root, frame } = kernel();
  const previous = cut(1, 1);
  root.offer(previous, true);
  const opening = frame.view();
  root.offer({ ...cut(2, 0), Machine: previous.Machine }, true);
  expect(frame.view()).toBe(opening);
  root.offer(cut(2, 0, "inventory unavailable"), true);
  const failed = frame.view();
  // The frame publishes the ratcheted cut itself; no derived chrome copy (wave 5, C5).
  expect(frame.read(failed)?.cut?.Inventory.outcome).toEqual({
    kind: "failure",
    error: "inventory unavailable",
  });
  root.offer(cut(1, 9), true);
  expect(frame.view()).toBe(failed);
  root.offer(cut(2, 0), true);
  expect(frame.view()).toBe(failed);
  root.offer(cut(2, 1), true);
  expect(frame.read(frame.view())?.cut?.Inventory.outcome.kind).toBe("success");
  expect(frame.read(failed)?.cut?.Inventory.outcome).toEqual({
    kind: "failure",
    error: "inventory unavailable",
  });
});

test("entry traversal, attachment advance and retirement expire a route invocation", () => {
  const { root } = kernel();
  const document = documentKeySchema.parse("project:file:c:/jobs/a.rvt");
  let entry = "a";
  const port = { entry: () => entry, current: () => true };
  const route = root.attach("tool", port, () => "place-a");
  expect(route.invocation()).toBeNull();
  root.reach(entry);
  const a = route.invocation();
  if (!a) throw Error("No invocation");
  expect(route.accepts(a)).toBe(true);
  expect(route.accepts({ ...a })).toBe(false);
  root.reach((entry = "b"));
  root.reach((entry = "a"));
  expect(route.accepts(a)).toBe(false);
  const shellRead = route.capture();
  root.offer(cut(1, 1), true);
  expect(shellRead()).toBe(false);
  expect(route.work(document)).toEqual({ place: "place-a", document });
  const other = root.attach("tool", port, () => "place-b");
  expect(other.work(document)).toEqual({ place: "place-b", document });
  root.retire(route);
  expect(route.work(document)).toBeNull();
  expect(other.work(document)).not.toBeNull();
});

test("Register and Machine publications preserve the admitted document fence", () => {
  const { root } = kernel();
  const prior = cut(1, 1);
  root.offer(prior, true);
  root.reach("a");
  const route = root.attach("tool", { entry: () => "a", current: () => true }, () => "place-a");
  const current = route.capture();
  const next = cut(1, 2);
  const { vector } = next.Inventory;
  const reads = {
    ...vector,
    Inventory: prior.Inventory.basis,
    Places: prior.Places.basis,
    Threads: prior.Threads.basis,
  };
  root.offer(
    {
      Machine: { ...next.Machine, vector: reads },
      Inventory: { ...prior.Inventory, vector: reads },
      Places: { ...prior.Places, vector: reads },
      Threads: { ...prior.Threads, vector: reads },
      Work: { ...next.Work, vector: reads },
      Runs: { ...next.Runs, vector: reads },
    },
    true,
  );
  expect(root.publications.read()).toEqual([]);
  expect(current()).toBe(true);
  root.offer(next, true);
  expect(current()).toBe(false);
});

test("contributions publish through their own route lease and withdraw on retirement", () => {
  const { root } = kernel();
  const port = { entry: () => "a", current: () => true };
  root.reach(port.entry());
  const [own, foreign] = routeViewRoutes;
  if (!own || !foreign) throw Error("Expected two registered view keys");
  const tool = root.attach(own, port, () => "place");
  const change = vi.fn();
  const unsubscribe = root.publications.subscribe(change);
  const view = {
    surface: "route" as const,
    visible: true,
    page: {},
    context: {},
    facts: {},
  };
  tool.publish({ ...view, route: foreign });
  expect(root.publications.read()).toHaveLength(0);
  tool.publish({ ...view, route: own });
  const publication = root.publications.read()[0];
  expect(publication?.view.route).toBe(own);
  root.retire(tool);
  expect(publication?.current()).toBe(false);
  expect(root.publications.read()).toHaveLength(0);
  tool.publish({ ...view, route: own });
  expect(change).toHaveBeenCalledTimes(2);
  unsubscribe();
});

test("a hidden Place cannot publish a drawing and must publish again after reveal", () => {
  const { root } = kernel();
  const route = routeViewRoutes[0];
  if (!route) throw Error("Expected a registered route");
  let visible = true;
  root.reach("entry");
  const place = root.attach(route, { entry: () => "entry", current: () => visible }, () => "place");
  const draw = (label: string) =>
    place.publish({
      route,
      surface: "route",
      visible: true,
      page: {},
      context: {},
      facts: { label },
    });
  draw("before");
  const before = root.publications.read()[0];
  if (!before) throw Error("Expected a drawing");

  visible = false;
  draw("hidden");
  expect(root.publications.read()[0]).toBe(before);
  expect(before.current()).toBe(false);

  root.reach("other");
  visible = true;
  root.reach("entry");
  draw("after");
  expect(root.publications.read()[0]?.view.facts).toEqual({ label: "after" });
});
