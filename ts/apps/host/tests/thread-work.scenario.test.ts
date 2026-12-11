import { workStoreFixture } from "./storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { actAs } from "./callers.ts";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { createRouteRegistrations } from "@pe/mcps";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { createPeRoutes } from "../src/pe-routes.ts";
import { openShellState } from "../src/places.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { hostResourceObserver } from "../src/resource-adapters.ts";

test("explicit Pea opens travel live through world and cannot address another conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-view-open-"));
  const shell = openShellState(stateTree(root));
  const options = {
    registrations: createRouteRegistrations(),
    store: workStoreFixture(root),
    observeHostResource: hostResourceObserver(),
  };
  const app = createPeRoutes({ ...options, shell });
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
    // The host opens the Place itself and answers with it.
    const { place } = (await response.json()) as { place: { id: string; route: string } };
    expect(place.route).toBe("families");
    const same = await open("self", "families", identity);
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual({ ok: true, place });
    const conflict = await open("self", "families", { ...identity, facing: "tutorial" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { details: { reason: "open-conflict" } },
    });
    // A face travels beside the Place, never in it: a second open finds the same Place.
    const faced = await open("selected-chat", "families", { facing: "tutorial" });
    expect(faced.status).toBe(200);
    expect((await faced.json()).place.id).toBe(place.id);
    expect((await open("selected-chat", "families", { facing: "tool" })).status).toBe(400);
    const missing = await app.fetch(
      new Request("http://host/pe/route-view/families?thread=selected-chat"),
    );
    expect(missing.status).toBe(200);
    expect(await missing.json()).toMatchObject({ route: "families", instance: place.id });
    expect(await app.workspace.instances()).toMatchObject({ works: [] });
    expect(shell.act({ kind: "close-place", reads: {}, id: place.id }).kind).toBe("place-closed");
    const replay = await open("self", "families", identity);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({
      error: { message: "This Place was closed.", details: { reason: "missing" } },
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
    expect(await expired.json()).toMatchObject({ error: { details: { reason: "open-expired" } } });
    expect(restarted.read().Places.outcome).toMatchObject({ value: { places: [] } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
