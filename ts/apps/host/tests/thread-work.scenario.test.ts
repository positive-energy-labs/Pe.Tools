import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { actAs } from "./callers.ts";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { createRouteRegistrations } from "@pe/mcps";
import { createPeClient } from "@pe/agent-contracts/pe-api";
import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { openShellState } from "../src/places.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { hostResourceObserver } from "../src/resource-adapters.ts";

test("explicit Pea opens travel live through world and cannot address another conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-view-open-"));
  const shell = openShellState(stateTree(root));
  const options = {
    registrations: createRouteRegistrations(),
    store: fileRouteDocumentStore(stateFixture(root)),
    observeHostResource: hostResourceObserver(),
  };
  const app = createPeRoutes({ ...options, shell });
  const abort = new AbortController();
  const stream = await app.fetch(
    new Request(
      `http://host/pe/resources?keys=${encodeURIComponent(JSON.stringify([{ kind: "world" }]))}`,
      { signal: abort.signal },
    ),
  );
  const reader = stream.body!.getReader();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data) return JSON.parse(data);
      } else {
        const chunk = await reader.read();
        if (chunk.done) throw Error("world ended");
        buffer += new TextDecoder().decode(chunk.value);
      }
    }
  };
  const open = (thread: string, route = "families", extra: Record<string, unknown> = {}) =>
    actAs({ kind: "pea", context: "test-context", thread: "selected-chat" }, () =>
      app.fetch(
        new Request(`http://host/pe/route-view/${route}/open`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            thread,
            requestId: randomUUID(),
            ...shell.issuePlaceTicket(),
            ...extra,
          }),
        }),
      ),
    );
  try {
    expect((await next()).kind).toBe("gap");
    expect((await next()).kind).toBe("snapshot");
    expect((await open("other-chat")).status).toBe(403);
    const foreignSet = await actAs(
      { kind: "pea", context: "test-context", thread: "selected-chat" },
      () =>
        app.fetch(
          new Request("http://host/pe/route-view/families/set", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              thread: "other-chat",
              place: randomUUID(),
              patch: { query: "" },
            }),
          }),
        ),
    );
    expect(foreignSet.status).toBe(403);
    // An unregistered name never reaches the view store: the host's registration gate refuses it.
    expect((await open("selected-chat", "acme-unregistered")).status).toBe(404);
    const identity = { requestId: randomUUID(), ...shell.issuePlaceTicket() };
    const response = await open("self", "families", identity);
    expect(response.status).toBe(200);
    // The host opens the Place itself and answers with it; the world names it for a window.
    const { place } = (await response.json()) as { place: { id: string; route: string } };
    expect(place.route).toBe("families");
    expect((await next()).value).toEqual({
      type: "route-view-open",
      route: "families",
      thread: "selected-chat",
      place: place.id,
    });
    const same = await open("self", "families", identity);
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual({ ok: true, place });
    const conflict = await open("self", "families", { ...identity, facing: "tutorial" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ reason: "open-conflict" });
    // A face travels beside the Place, never in it: a second open finds the same Place.
    const faced = await open("selected-chat", "families", { facing: "tutorial" });
    expect(faced.status).toBe(200);
    expect((await faced.json()).place.id).toBe(place.id);
    expect((await next()).value).toEqual({
      type: "route-view-open",
      route: "families",
      thread: "selected-chat",
      place: place.id,
      facing: "tutorial",
    });
    expect((await open("selected-chat", "families", { facing: "tool" })).status).toBe(400);
    const missing = await app.fetch(
      new Request("http://host/pe/route-view/families?thread=selected-chat"),
    );
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ ok: false, instances: [] });
    const client = createPeClient("http://host", (url, init) => app.fetch(new Request(url, init)));
    const params = { route: "families" };
    const body = {
      ...params,
      instance: randomUUID(),
      thread: "selected-chat",
      surface: "route" as const,
      page: {},
      facts: {},
      context: {},
    };
    const { mountEpoch: stale } = await client.call("view.mount", { params, body });
    const { mountEpoch } = await client.call("view.mount", { params, body });
    expect(stale).not.toBe(mountEpoch);
    expect(
      (await client.response("view.publish", { params, body: { ...body, mountEpoch: stale } }))
        .status,
    ).toBe(409);
    expect(
      await client.call("view.publish", { params, body: { ...body, mountEpoch } }),
    ).toMatchObject({ mountEpoch, revision: 1 });
    expect(await app.workspace.instances()).toMatchObject({ works: [] });
    expect(shell.act({ kind: "close-place", reads: {}, id: place.id }).kind).toBe("place-closed");
    const replay = await open("self", "families", identity);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({
      reason: "missing",
      error: "This Place was closed.",
    });
    expect(shell.read().Places.outcome).toMatchObject({ value: { places: [] } });
    const restarted = openShellState(stateTree(root));
    const replacement = createPeRoutes({ ...options, shell: restarted });
    const attempt = (hostStart?: string) =>
      actAs({ kind: "pea", context: "test-context", thread: "selected-chat" }, () =>
        replacement.fetch(
          new Request("http://host/pe/route-view/families/open", {
            method: "POST",
            body: JSON.stringify({ thread: "self", ...identity, hostStart }),
          }),
        ),
      );
    expect((await attempt()).status).toBe(400);
    const expired = await attempt(shell.hostStart);
    expect(expired.status).toBe(409);
    expect(await expired.json()).toMatchObject({ reason: "open-expired" });
    expect(restarted.read().Places.outcome).toMatchObject({ value: { places: [] } });
  } finally {
    abort.abort();
    await rm(root, { recursive: true, force: true });
  }
});
