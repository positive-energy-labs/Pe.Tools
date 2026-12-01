// @vitest-environment jsdom
import { testAdmission, withTestHistory } from "#/shell/route-address.test-support";
import { expect, test, vi } from "vite-plus/test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement, useSyncExternalStore } from "react";
import { fansRouteState } from "@pe/fans-contract/fans";
import { workFingerprintSchema, workHandle, workKey, workKeySchema } from "@pe/agent-contracts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../../../packages/agent-contracts/tests/document-fixture.ts";
import { module as fans } from "../../../../../../products/fans/web/route.ts";
import { mountTypedRoute } from "../../../shell/typed-mount.ts";
import { publicationSource } from "../../../host/publication-source.ts";
import { peReadings } from "../../../host/resource-stream.ts";
import { createFixtureWorkDoor } from "../../../shell/fixture-work-door.ts";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import {
  fixture,
  key,
  path,
  ref,
  who,
} from "../../../../../host/tests/host-read-graph.test-support.ts";
import { canonicalJson } from "@pe/host-internal/native-read";

/*
 * D36 (J6 on a real host): an outside write to Fans Work must invalidate the Value and unlock
 * the page. S2 (f181c4f1) replaced the path and Save As provenance spellings with one SDK key.
 */
test.each(["host-key", "mounted-handle", "canonical-handle", "wire-key"] as const)(
  "an outside edit to the Fans Work re-reads the Value and unlocks the page (%s)",
  async (spelling) => {
    const host = await fixture();
    let mount: ReturnType<typeof mountTypedRoute> | undefined;
    const requests: unknown[] = [];
    // The host stream only answers the requested generation. An absent generation tells
    // the page to acquire it, including when admission changes the read's arguments (D37).
    const spy = vi
      .spyOn(peReadings, "subscribe")
      .mockImplementation((request: any, deliver: any) => {
        if (request.kind !== "publication") return () => {};
        let sent = false;
        const stop = host.reads.publications.observe(
          canonicalJson([who, request.subscription]),
          (value) => {
            if (value.generation !== request.generation) return;
            sent = true;
            deliver({ kind: "snapshot", stale: false, value });
          },
        );
        if (!sent)
          deliver({
            kind: "snapshot",
            stale: false,
            value: { generation: request.generation, version: 0, state: "absent" },
          });
        return stop;
      });
    try {
      const initial = await host.send(0, []);
      const fan = initial.value!.data.rows.find((row) => row.mark === "MUAS-1")!;
      for (const [owner, doc] of Object.entries({
        fans: initial.value!.data.fansWork,
        "duct-systems": initial.value!.data.ductSystemsWork,
      }))
        expect(
          (await host.workspace.start(key(owner), doc, { kind: "human", via: "local" })).ok,
        ).toBe(true);
      const door = createFixtureWorkDoor(fansRouteState, {});
      const work = {
        ...door,
        open: (scope: any) => ({
          subscribe: (deliver: any) =>
            host.workspace.observeFeed(
              scope.key,
              (s: any) =>
                deliver({
                  kind: "ready",
                  history: s.history,
                  snapshot: { handle: s.handle, revision: s.revision, value: s.doc },
                }),
              (ack) => deliver({ kind: "ack", ack }),
              (error) => {
                throw error;
              },
            ),
        }),
      };
      const source = publicationSource({
        async read(ctx, publication, release) {
          if (!release) requests.push(ctx.args);
          return (
            await host.probe({
              ...publication,
              release,
              read: "fans.calc",
              args: { ...(ctx.args as any), target: ref },
            })
          ).json();
        },
      });
      mount = mountTypedRoute(
        fans,
        {
          admission: testAdmission,
          fixture: null,
          target: {
            kind: "document",
            key: fixtureDocumentKey(path),
            fence: fixtureFence({ openId: "model" }),
          },
          work: { address: path },
          custody: { current: () => true },
          address: withTestHistory({
            read: () =>
              new URLSearchParams({
                fan: JSON.stringify({ kind: "ids", ids: [stableFanKey(fan)] }),
              }),
            patch() {},
            view() {},
            subscribe: () => () => {},
          }),
        },
        workFingerprintSchema.parse(`builtin-closure:${"a".repeat(64)}`),
        {
          work,
          sources: { "fans.calc": source },
          timeline: {
            open(_works, deliver) {
              deliver({ rows: [], undo: null, redo: null, refusal: { undo: null, redo: null } });
              return () => {};
            },
            step: async () => null,
          },
        },
      );
      const mounted = mount;
      const Surface = () => {
        useSyncExternalStore(mounted.subscribe, mounted.revision, mounted.revision);
        return createElement("output", null, mounted.problem() ?? "unlocked");
      };
      const surface = render(createElement(Surface));
      await waitFor(() => expect(mounted.problem()).toBeNull());
      const before = requests.length;
      const fansKey = key("fans");
      const scope =
        spelling === "host-key"
          ? fansKey
          : spelling === "mounted-handle"
            ? mounted.work()!.handle.key
            : spelling === "canonical-handle"
              ? workHandle(fansKey, 1).key
              : workKeySchema.parse(JSON.parse(JSON.stringify(fansKey)));
      expect(workKey(scope)).toBe(workKey(fansKey));
      await act(async () => {
        const result = await host.workspace.apply(
          scope,
          "fans",
          { kind: "pea", thread: "test-thread" },
          [
            {
              path: ["ratedEsp", `UniqueId:${fan.uniqueId}`, "edit"],
              value: { value: { inWg: 1.25 } },
            },
          ],
          1,
        );
        expect(result.ok).toBe(true);
      });
      await waitFor(() => expect(requests.length).toBeGreaterThan(before), { timeout: 2000 });
      await waitFor(() => expect(surface.container.textContent).toBe("unlocked"), {
        timeout: 2000,
      });
    } finally {
      cleanup();
      mount?.dispose();
      spy.mockRestore();
      await host.close();
    }
  },
);
