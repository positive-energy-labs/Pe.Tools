import { Schema } from "effect";
import { Lane, Lanes, SendInput, SetModelInput } from "./pea-session.ts";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { createPeClient, httpRoutes as peRoutes } from "./pe-api.ts";
import { definePeRouteApi } from "@pe/host-contracts/pe-api";
const { matchPeRoute, servePeRoute, peClientScript } = definePeRouteApi(peRoutes);

describe("the declared host door", () => {
  it("refuses an undeclared method/path before a handler can run", async () => {
    let called = false;
    const response = await servePeRoute(
      new Request("http://host/pe/threads/t/typo", { method: "POST" }),
      async () => {
        called = true;
        return Response.json({});
      },
    );
    expect(response.status).toBe(404);
    expect(called).toBe(false);
    expect(await response.json()).toMatchObject({ error: { code: "route.not-found" } });
  });
  it("derives the client, validates input, and preserves structured errors", async () => {
    const client = createPeClient("http://host", async (url, init) =>
      servePeRoute(new Request(url, init), async () =>
        Response.json({ error: "Fork after the running turn ends" }, { status: 409 }),
      ),
    );
    await expect(
      client.call("agent-session.fork", { body: { session: "t" } }),
    ).rejects.toMatchObject({ status: 409, message: "Fork after the running turn ends" });
    expect(matchPeRoute("POST", "/pe/agent-sessions/fork")?.id).toBe("agent-session.fork");
  });
  it("access-085: every route has schemas, principal, permission and a unique method/path", () => {
    const signatures = Object.values(peRoutes).map((r) => `${r.method} ${r.path}`);
    expect(new Set(signatures).size).toBe(signatures.length);
    for (const route of Object.values(peRoutes)) {
      expect(route.input).toBeDefined();
      expect(route.output).toBeDefined();
      expect(route.error).toBeDefined();
      expect(route.principal).toBeDefined();
      expect(route.permission).toBeDefined();
    }
  });
  it("access-084: administration and grant policy are declared on the route", () => {
    expect(peRoutes["agent-settings.act"].permission).toBe("admin");
    expect(peRoutes["plugin.update"].permission).toBe("admin");
    // One capability, one path: turning a Pod off is plugin.update; there is no DELETE door.
    expect("plugin.remove" in peRoutes).toBe(false);
    expect(matchPeRoute("DELETE", "/pe/plugins/pod:sample")).toBeUndefined();
    expect(peRoutes["plugins.list"].permission).toBe("read");
    expect(peRoutes["thread.export"].permission).toBe("read");
    expect(peRoutes["page.act"]).toMatchObject({ principal: "caller", permission: "operation" });
  });
});

it("Pages executes the same serialized client with encoded path parameters", async () => {
  const seen: string[] = [];
  const client = runInNewContext(peClientScript(), {
    pe: {
      fetch: async (url: string) => {
        seen.push(url);
        return Response.json({});
      },
    },
    Headers,
    URLSearchParams,
  });
  await client.call("page.state", { params: { slug: "a b" } });
  expect(seen).toEqual(["/pages/a%20b/state"]);
  expect(() => client.url("missing", {})).toThrow("Unknown declared route");
});

it("host registrations cannot add a Pe route outside the table", () => {
  const host = join(import.meta.dirname, "../../../apps/host/src");
  for (const file of ["app.ts", "pe-routes.ts", "share.ts", "pages-route.ts"]) {
    const source = readFileSync(join(host, file), "utf8");
    expect(source).not.toMatch(/(?:router\.add|HttpRouter\.add)\([^\n]*["']\/pe\//);
  }
  for (const file of ["pe-services.ts", "engine/host.ts"]) {
    const source = readFileSync(join(host, file), "utf8");
    for (const match of source.matchAll(
      /(?:case |route\?\.id === )"((?:agent-session|thread|threads|scope)\.[^"]+)"/g,
    )) {
      expect(Object.hasOwn(peRoutes, match[1]!)).toBe(true);
    }
  }
});

it("dynamic callers can consume declared assets without JSON decoding", async () => {
  const client = createPeClient(
    "http://host",
    async () => new Response("binary", { headers: { "content-type": "application/octet-stream" } }),
  );
  const result = await client.invoke("space.scene-artifact", { params: { id: "s1" } });
  expect(result).toBeInstanceOf(Response);
  expect(await (result as Response).text()).toBe("binary");
});

it("the server refuses invalid input before dispatch and invalid output before publication", async () => {
  let called = false;
  const invalid = await servePeRoute(
    new Request("http://host/pe/agent-sessions/send", { method: "POST", body: "{}" }),
    async () => {
      called = true;
      return Response.json({ ok: true });
    },
  );
  expect(called).toBe(false);
  expect(await invalid.json()).toMatchObject({ error: { code: "route.input" } });
  const output = await servePeRoute(new Request("http://host/pe/plugins"), async () =>
    Response.json({}),
  );
  expect(output.status).toBe(500);
  expect(await output.json()).toMatchObject({ error: { code: "route.output" } });
});

it("the send door requires a delivery choice and a destination", async () => {
  const fields = { draftRevision: "draft", text: "hello", attachments: [], context: {} };
  const model = { lane: "codex-lane", model: "fixture" };
  const handle = async () => Response.json({ ok: true, value: { session: "thread" } });
  for (const [destination, status] of [
    [{ delivery: { kind: "send" } }, 400],
    [{ session: "thread", model, delivery: { kind: "send" } }, 400],
    [{ model }, 400],
    [{ model, delivery: { kind: "queue" } }, 400],
    [{ model, delivery: { kind: "send" } }, 200],
    [{ model: { instanceId: "codex", model: "fixture" }, delivery: { kind: "send" } }, 400],
    [{ session: "thread" }, 400],
    [{ session: "thread", delivery: { kind: "send" } }, 200],
    [{ session: "thread", delivery: { kind: "queue" } }, 200],
    [{ session: "thread", delivery: { kind: "interrupt" } }, 400],
    [
      {
        session: "thread",
        delivery: {
          kind: "interrupt",
          run: { thread: "thread", turn: "turn" },
          attempt: "attempt",
        },
      },
      200,
    ],
  ] as const) {
    const request = new Request("http://host/pe/agent-sessions/send", {
      method: "POST",
      body: JSON.stringify({ ...fields, ...destination }),
    });
    expect((await servePeRoute(request, handle)).status).toBe(status);
  }
});

it("every action control is in the HTTP contract", async () => {
  const { actionControls } = await import("./semantic-actions.ts");
  for (const key of Object.keys(actionControls).filter((key) => key !== "action.read"))
    expect(Object.hasOwn(peRoutes, key)).toBe(true);
});

it("route consumers cannot recreate Pe paths beside the contract", () => {
  const root = join(import.meta.dirname, "../../../apps/host");
  for (const file of [
    "src/plugins-handler.ts",
    "src/thread-export.ts",
    "src/resource-adapters.ts",
    "src/demo-owner.ts",
    "src/pages-route.ts",
  ]) {
    expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(/\/pe\//);
  }
});

it("admission metadata: one explicit permission per route, and share stays local", () => {
  for (const route of Object.values(peRoutes)) {
    expect(typeof route.permission).toBe("string");
    expect(typeof route.localOnly).toBe("boolean");
  }
  expect(peRoutes["agent-settings.act"]).toMatchObject({
    principal: "human",
    permission: "admin",
    localOnly: false,
  });
  expect(peRoutes["share.set"]).toMatchObject({
    principal: "human",
    permission: "admin",
    localOnly: true,
  });
  expect(peRoutes["page.act"]).toMatchObject({
    principal: "caller",
    permission: "operation",
    localOnly: false,
  });
  // ADR 0021: removal from the target set is the only revoke; there is no separate door.
  expect(Object.hasOwn(peRoutes, "scope.revoke")).toBe(false);
});

it("rejects the retired flat model catalog and rejects models on an unavailable lane", () => {
  const metadata = {
    id: "host-lane",
    engine: "codex",
    pays: "subscription",
    via: { kind: "direct" },
  };
  const strict = { onExcessProperty: "error" } as const;
  const decode = Schema.decodeUnknownSync(Lanes, strict);
  expect(() =>
    decode({ models: [], defaultModel: { instanceId: "codex", model: "fixture" } }),
  ).toThrow();
  expect(() => decode({ lanes: [], models: [] })).toThrow();
  expect(() =>
    decode({
      lanes: [{ ...metadata, state: { is: "needs", what: "", act: "check-again" } }],
    }),
  ).toThrow();
  expect(() =>
    decode({
      lanes: [{ ...metadata, state: { is: "needs", what: "Credit ran out.", act: "none" } }],
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(
      Lane,
      strict,
    )({
      ...metadata,
      state: { is: "needs", act: "install", what: "Install Codex.", models: [] },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(
      Lane,
      strict,
    )({
      ...metadata,
      state: { is: "ready", models: [{ model: "fixture", label: "Fixture", enabled: true }] },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(SetModelInput)({
      session: "existing-thread",
      lane: "host-lane",
      model: "fixture",
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(SendInput)({
      text: "Hello",
      draftRevision: "1",
      delivery: { kind: "send" },
      context: {},
      attachments: [],
      model: { instanceId: "codex", model: "fixture" },
    }),
  ).toThrow();
});

it("keeps same-engine models and defaults addressed by lane", () => {
  const direct = {
    id: "codex-subscription",
    engine: "codex",
    pays: "subscription",
    via: { kind: "direct" },
    state: { is: "ready", models: [{ model: "shared-model", label: "Shared model" }] },
  };
  const firm = { ...direct, id: "codex-firm", pays: "firm-key" };
  const choice = { lane: direct.id, model: "shared-model" };
  const catalog = Schema.decodeUnknownSync(Lanes, { onExcessProperty: "error" })({
    lanes: [direct, firm],
    default: choice,
  });
  expect(catalog.lanes).toEqual([direct, firm]);
  expect(catalog.default).toEqual(choice);
  expect(Schema.decodeUnknownSync(SetModelInput)({ ...choice, lane: firm.id })).toEqual({
    ...choice,
    lane: firm.id,
  });
});
