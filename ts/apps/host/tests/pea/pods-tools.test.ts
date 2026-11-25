import { memoryLanding } from "@pe/runtime";
import { currentCaller, workActorOf } from "../../src/control.ts";
import { machineFixture } from "../../../../packages/agent-contracts/tests/machine-fixture.ts";
import { withInvocationContext } from "@pe/runtime/context";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { settingsRouteState, workWriteSchema, type Publication } from "@pe/agent-contracts";
import { projectRouteRead } from "../../src/reads/routes.ts";
import { routeRegistry } from "../../src/routes.generated.ts";
import { tsOnlyOperationCatalog } from "@pe/mcps/product-operations";
import { RouteWorkspace } from "../../../../packages/runtime/src/route-workspace.ts";
import { createRouteRegistrations } from "../../../../packages/mcps/src/pea/routes.ts";
import { buildCapabilities } from "../../../../packages/mcps/src/pea/capabilities.ts";
import { peDo, peFind, peRead } from "../../../../packages/mcps/src/pea/capability-tools.ts";
import { bodyText } from "../../../../packages/mcps/tests/body-text.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("Pea enumerates Pod members and proposes revision-checked Work without route handlers", () =>
  withInvocationContext(
    { hostBaseUrl: "http://pods.test", caller: { kind: "human", via: "cli" } },
    async () => {
      const registrations = createRouteRegistrations();
      const rows = new Map<string, unknown>();
      const runtime = new RouteWorkspace({
        registrations,
        publicationActor: () => workActorOf(currentCaller()),
        store: {
          ...memoryLanding(),
          moveState: async () => {
            throw new Error("Unexpected Work move in this fixture");
          },
          getState: async ({ targetKey, route }) => rows.get(targetKey + route),
          setState: async ({ targetKey, route, value }) => {
            rows.set(targetKey + route, structuredClone(value));
          },
        },
      });
      const scope = {
        binding: "workspace",
        route: "pods",
        target: null,
        work: "member-a",
      } as const;
      const member = { pod: "demo", path: "settings/a.json" };
      const graph = projectRouteRead(routeRegistry.pods!.host!);
      let graphReads = 0;
      // The host owns observed member bytes; authors can only change shared Work.
      await runtime.publish(
        scope,
        "pods",
        [{ path: ["basis"], value: { member, rawContent: '{"x":1}', sha256: "v1" } }],
        0,
      );
      vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === "/pe/capabilities")
          return Response.json({
            at: new Date(0).toISOString(),
            sources: {},
            diagnostics: [],
            machine: machineFixture(),
            capabilities: buildCapabilities({
              ops: tsOnlyOperationCatalog,
              routes: registrations.map((row) => row.spec),
              packages: [],
              skills: [],
            }),
          });
        if (url.pathname === "/ops") return Response.json({ operations: tsOnlyOperationCatalog });
        if (url.pathname === "/pe/reads/value") {
          expect(init?.method).toBe("POST");
          expect(JSON.parse(await bodyText(init))).toMatchObject({
            read: "route:pods",
            args: {},
            subscription: expect.stringMatching(/^pea-route:pods:/),
            generation: 0,
          });
          if (JSON.parse(await bodyText(init)).release)
            return Response.json({ value: null, state: "superseded" });
          graphReads++;
          return Response.json({
            key: "route:pods",
            generation: 0,
            version: 1,
            state: "current",
            value: {
              data: graph,
              evaluation: "pods-fixture",
              inputs: "pods-fixture",
              works: [],
              trace: [],
              coverage: { requested: [], covered: [], unknown: [], refused: [] },
              origin: null,
              freshness: "current",
            },
          } satisfies Publication<typeof graph>);
        }
        if (url.pathname === "/call") {
          expect(JSON.parse(await bodyText(init)).key).toBe("pod.list");
          return Response.json({
            pods: [{ folder: "demo", members: [{ path: member.path, sha256: "v1" }] }],
            unreadable: [],
          });
        }
        if (url.pathname === "/pe/route-state/pods")
          return Response.json(await runtime.view(scope, "pods"));
        if (url.pathname === "/pe/route-state/pods/apply") {
          const body = workWriteSchema.parse(JSON.parse(await bodyText(init)));
          expect(body).toMatchObject({ press: null, kind: "apply" });
          return Response.json(
            await runtime.write(scope, "pods", { kind: "pea", thread: "test-thread" }, body),
          );
        }
        throw Error(`Unexpected ${url.href}`);
      });
      const run = (
        tool: typeof peDo | typeof peRead | typeof peFind,
        input: Record<string, unknown>,
      ) =>
        tool.execute!({ timeoutSeconds: 30, limit: 50, ...input } as never, {} as never) as Promise<
          Record<string, unknown>
        >;
      const found = await run(peFind, { query: "pod members" });
      expect(found).toMatchObject({
        matches: expect.arrayContaining([expect.objectContaining({ key: "op:pod.list" })]),
      });
      expect(await run(peRead, { key: "op:pod.list" })).toMatchObject({
        ok: true,
        result: { pods: [{ members: [{ path: member.path }] }] },
      });
      expect(await run(peRead, { key: "route:pods", workspaceId: "member-a" })).toMatchObject({
        ok: true,
        result: { revision: 1, doc: { basis: { member } }, graph },
      });
      const edit = {
        key: "route:pods.edit",
        workspaceId: "member-a",
        expectedRevision: 1,
        input: { patches: [{ path: ["fields", "/x", "edit"], value: { value: 2 } }] },
      };
      expect(await run(peDo, edit)).toMatchObject({
        ok: true,
        result: { write: { by: "pea", press: null } },
      });
      expect(await run(peDo, edit)).toMatchObject({ ok: false });
      expect(
        await run(peDo, {
          ...edit,
          expectedRevision: 2,
          input: { patches: [{ path: ["basis"], value: null }] },
        }),
      ).toMatchObject({ ok: false });
      expect(await run(peRead, { key: "route:pods", workspaceId: "member-a" })).toMatchObject({
        result: { doc: { basis: { sha256: "v1" }, fields: { "/x": { edit: { value: 2 } } } } },
      });
      expect(registrations.every((row) => !("handlers" in row))).toBe(true);
      expect(graphReads).toBe(2);
      expect(settingsRouteState).not.toHaveProperty("commands");
    },
  ));
