import { JSDOM } from "jsdom";
import { describe, expect, it } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { pageLibrary } from "../src/pages-route.ts";

type Answer = (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>;

function loadPage(answer: Answer, document?: string) {
  const address = `http://127.0.0.1:5180/pages/demo/${document ? `?target=${encodeURIComponent(document)}` : ""}`;
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: address,
    runScripts: "outside-only",
  });
  const { window } = dom;
  const sent: { method: string; url: string; body: unknown }[] = [];
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(
      input instanceof Request ? input.url : input,
      "http://127.0.0.1:5180/pages/demo/",
    );
    sent.push({
      method: init.method ?? "GET",
      url: url.pathname + url.search,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return (await answer(url, init)) ?? new Response(null, { status: 404 });
  };
  const listeners = new Map<string, Set<(event: { data: string }) => void>>();
  Object.assign(window, {
    Response,
    Headers,
    Request,
    EventSource: class {
      onopen?: () => void;
      constructor(readonly url: string) {}
      addEventListener(type: string, listener: (event: { data: string }) => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      }
      close() {}
    },
  });
  Object.defineProperty(window, "crypto", { value: globalThis.crypto });
  const script = pageLibrary("/pages/pe.js");
  if (!script) throw Error("pe.js missing");
  window.eval(script);
  return {
    pe: (window as unknown as { pe: Record<string, (...args: unknown[]) => Promise<unknown>> }).pe,
    sent,
    listeners,
    emit(type: string, data?: unknown) {
      for (const listener of listeners.get(type) ?? [])
        listener({ data: data === undefined ? "" : JSON.stringify(data) });
    },
  };
}

const flush = () => new Promise((ok) => setTimeout(ok, 0));

describe("pe.js stateless read and opt-in pe.work", () => {
  it("supports stateless /pe/reads/value reads alongside op reads with zero work overhead", async () => {
    const doc = fixtureDocumentKey("A");
    const host = loadPage((url) => {
      if (url.pathname === "/pe/reads/value")
        return Response.json({
          value: { rows: [{ mark: "EF-1" }] },
          seq: 12,
          deps: [`document:${doc}`],
          ranOn: { kind: "document", key: doc },
          evaluation: "eval-1",
        });
      if (url.pathname === "/pages/demo/call") return Response.json({ ok: true });
      return undefined;
    }, doc);

    // Zero overhead: no work endpoints called and no fact/work/gap listeners attached.
    expect(host.sent).toEqual([]);
    expect(host.listeners.has("fact")).toBe(false);
    expect(host.listeners.has("work")).toBe(false);
    expect(host.listeners.has("gap")).toBe(false);

    const stateless = await host.pe.read({ read: "fans.roster", args: { target: doc } });
    expect(stateless).toMatchObject({
      value: { rows: [{ mark: "EF-1" }] },
      seq: 12,
      deps: [`document:${doc}`],
      evaluation: "eval-1",
    });
    expect(host.sent[0]).toEqual({
      method: "POST",
      url: "/pe/reads/value",
      body: { read: "fans.roster", args: { target: doc } },
    });

    const op = await host.pe.read("revit.context.summary");
    expect(op).toEqual({ ok: true });
    expect(host.sent[1]?.url).toBe("/pages/demo/call");
  });

  it("opt-in pe.work binds over pe.events, exposes revision and works deps, refreshes on stale facts/gaps, and runs undo", async () => {
    const doc = fixtureDocumentKey("B");
    const dep = `work:fans/document:${doc}`;
    let serverRevision = 1;
    let serverSeq = 5;
    let serverDoc: Record<string, unknown> = { step: "initial" };

    const host = loadPage((url, init) => {
      if (url.pathname === "/pe/route-state/fans" && (init.method ?? "GET") === "GET") {
        expect(url.searchParams.get("target")).toBe(doc);
        return Response.json({ doc: serverDoc, revision: serverRevision, seq: serverSeq });
      }
      if (url.pathname === "/pe/reads/value") {
        return Response.json({
          value: { undo: { revision: 0, entryId: "e-1" }, redo: null, refusal: {} },
          seq: serverSeq,
          deps: [dep],
          ranOn: { kind: "host" },
          evaluation: "timeline-1",
        });
      }
      if (url.pathname === "/pe/route-state/fans/history") {
        serverRevision = 3;
        serverDoc = { step: "undone" };
        return Response.json({ ok: true, doc: serverDoc, revision: serverRevision });
      }
      return undefined;
    }, doc);

    const seen: number[] = [];
    const work = (await host.pe.work("fans", {
      onChange: (w: { revision: number }) => seen.push(w.revision),
    })) as {
      revision: number;
      seq: number;
      doc: Record<string, unknown>;
      deps: string[];
      works: unknown[];
      undo: () => Promise<{ ok: boolean; revision?: number }>;
      dispose: () => void;
    };

    expect(work.revision).toBe(1);
    expect(work.seq).toBe(5);
    expect(work.doc).toEqual({ step: "initial" });
    expect(work.deps).toEqual([dep]);
    expect(work.works).toEqual([{ binding: "document", route: "fans", target: doc }]);
    expect(host.listeners.has("fact")).toBe(true);
    expect(host.listeners.has("gap")).toBe(true);

    // Unrelated dep or non-newer seq does not refresh.
    const callsBefore = host.sent.length;
    host.emit("fact", { seq: 5, event: { kind: "work", dep, revision: 2 } });
    host.emit("fact", {
      seq: 9,
      event: { kind: "work", dep: "work:other/document:x", revision: 2 },
    });
    await flush();
    expect(host.sent.length).toBe(callsBefore);

    // Matching dep with fact.seq > held.seq refreshes.
    serverRevision = 2;
    serverSeq = 10;
    serverDoc = { step: "updated" };
    host.emit("fact", { seq: 10, event: { kind: "work", dep, revision: 2 } });
    await flush();
    expect(work.revision).toBe(2);
    expect(work.doc).toEqual({ step: "updated" });

    // Gap triggers a re-read.
    serverRevision = 2;
    serverSeq = 11;
    host.emit("gap");
    await flush();
    expect(work.seq).toBe(11);

    // Undo reads work.timeline via /pe/reads/value and steps /pe/route-state/fans/history.
    const undone = await work.undo();
    expect(undone).toEqual({ ok: true, revision: 3 });
    expect(work.revision).toBe(3);
    expect(work.doc).toEqual({ step: "undone" });
    expect(seen).toContain(1);
    expect(seen).toContain(2);
    expect(seen).toContain(3);

    work.dispose();
  });

  it("sends ?file=<home>/<path> wire query for file-bound pe.work", async () => {
    const file = { home: "workspace", path: "configs/fans.json" };
    const host = loadPage((url, init) => {
      if (url.pathname === "/pe/route-state/fans" && (init.method ?? "GET") === "GET") {
        expect(url.searchParams.get("file")).toBe("workspace/configs/fans.json");
        expect(url.searchParams.has("home")).toBe(false);
        expect(url.searchParams.has("path")).toBe(false);
        return Response.json({ doc: { mode: "file" }, revision: 1, seq: 3 });
      }
      return undefined;
    });

    const work = (await host.pe.work({ route: "fans", file })) as {
      revision: number;
      doc: Record<string, unknown>;
      dispose: () => void;
    };

    expect(work.revision).toBe(1);
    expect(work.doc).toEqual({ mode: "file" });
    expect(host.sent[0]?.url).toBe(
      `/pe/route-state/fans?file=${encodeURIComponent("workspace/configs/fans.json")}`,
    );

    work.dispose();
  });

  it("refreshes when a secondary Work in opts.works emits an event with the same revision as handle.revision", async () => {
    const doc = fixtureDocumentKey("C");
    const secondary = { binding: "document", route: "ducts", target: doc };
    const secondaryDep = `work:ducts/document:${doc}`;
    let serverSeq = 5;
    let serverDoc: Record<string, unknown> = { count: 1 };

    const host = loadPage((url, init) => {
      if (url.pathname === "/pe/route-state/fans" && (init.method ?? "GET") === "GET") {
        return Response.json({ doc: serverDoc, revision: 4, seq: serverSeq });
      }
      return undefined;
    }, doc);

    const work = (await host.pe.work("fans", { works: [secondary] })) as {
      revision: number;
      seq: number;
      doc: Record<string, unknown>;
      dispose: () => void;
    };

    expect(work.revision).toBe(4);
    expect(work.seq).toBe(5);
    const callsBefore = host.sent.length;

    // Secondary Work emits a newer seq with the SAME revision (4) as handle.revision -> must refresh.
    serverSeq = 8;
    serverDoc = { count: 2 };
    host.emit("fact", { seq: 8, event: { kind: "work", dep: secondaryDep, revision: 4 } });
    await flush();

    expect(host.sent.length).toBe(callsBefore + 1);
    expect(work.seq).toBe(8);
    expect(work.doc).toEqual({ count: 2 });

    work.dispose();
  });
});
