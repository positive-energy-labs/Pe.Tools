import { withInvocationContext } from "@pe/runtime/context";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  bindFile,
  podsRouteState,
  settingsRouteState,
  workKey,
  type FileAddress,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { machineFixture } from "../../host-contracts/tests/agent/machine-fixture.ts";
import { peDo, peRead } from "../src/pea/capability-tools.ts";
import { buildCapabilities } from "../src/pea/capabilities.ts";
import { bodyText } from "./body-text.ts";

afterEach(() => vi.unstubAllGlobals());

const answer = (value: unknown) => ({
  value,
  seq: 1,
  deps: [],
  ranOn: { kind: "fixture", name: "file-work" },
  evaluation: "file-work",
});

/**
 * A host holding file Work: `?file=<home>/<path>` names each one, as `pe-routes` binds it. Pea's
 * edits are its Timeline steps; an undo restores the revision before Pea's last edit.
 */
function host() {
  const works = new Map<
    string,
    { key: WorkKey; revision: number; doc: unknown; past: unknown[] }
  >();
  const queries: string[] = [];
  const steps: unknown[] = [];
  const work = (route: string, query: URLSearchParams) => {
    queries.push(query.toString());
    const file = query.get("file");
    if (!file || query.has("target") || query.has("work")) throw Error(`Unbound ${query}`);
    const cut = file.indexOf("/");
    const key = bindFile({ home: file.slice(0, cut), path: file.slice(cut + 1) } as FileAddress);
    if (key.route !== route) throw Error(`${file} is not ${route} Work`);
    const held = works.get(workKey(key)) ?? { key, revision: 0, doc: { fields: {} }, past: [] };
    works.set(workKey(key), held);
    return held;
  };
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = init?.body === undefined ? undefined : JSON.parse(await bodyText(init));
    if (url.pathname === "/pe/capabilities")
      return Response.json({
        at: new Date(0).toISOString(),
        sources: {},
        diagnostics: [],
        machine: machineFixture(),
        capabilities: buildCapabilities({
          ops: [],
          routes: [podsRouteState, settingsRouteState],
          packages: [],
          skills: [],
        }),
      });
    if (url.pathname === "/pe/reads/value") {
      if (body.read.startsWith("route:")) return Response.json(answer({}));
      // The Timeline offers Pea's last edit of the first Work it was asked about.
      const [key] = body.args.works as WorkKey[];
      const held = works.get(workKey(key!))!;
      const undo = held.past.length
        ? { work: key, revision: held.revision, label: "Pea's edit" }
        : null;
      return Response.json(
        answer({
          rows: [],
          undo,
          redo: null,
          refusal: { undo: undo ? null : "Nothing of yours to undo", redo: null },
        }),
      );
    }
    const [, route, door] = /^\/pe\/route-state\/([^/]+)(?:\/(apply|history))?$/.exec(
      url.pathname,
    )!;
    const held = work(route!, url.searchParams);
    if (!door)
      return Response.json({
        route,
        scopeKind: "file",
        doc: held.doc,
        revision: held.revision,
        handle: { key: held.key, revision: held.revision },
      });
    if (door === "apply") {
      if (body.expectedRevision !== held.revision)
        return Response.json({ ok: false, kind: "refused", error: "stale" }, { status: 409 });
      held.past.push(held.doc);
      held.doc = { fields: { edited: body.patches } };
      return Response.json({ ok: true, revision: ++held.revision });
    }
    steps.push(body);
    held.doc = held.past.pop();
    return Response.json({ ok: true, revision: ++held.revision });
  });
  return { works, queries, steps };
}

const call = (tool: typeof peDo | typeof peRead, input: Record<string, unknown>) =>
  withInvocationContext({ hostBaseUrl: "http://file-work.test" }, () =>
    tool.execute!(
      { timeoutSeconds: 30, ...input } as never,
      { agent: { toolCallId: "file-work" } } as never,
    ),
  ) as Promise<Record<string, unknown>>;

test.each([
  ["pods", "pod:shelf/pod.json"],
  ["settings", "user/Settings/duct-systems.json"],
  ["settings", "project:tower/Settings/fans.json"],
])("Pea reads, edits and undoes route:%s Work named by file %s", async (route, file) => {
  const { queries, steps } = host();
  const key = bindFile({
    home: file.slice(0, file.indexOf("/")),
    path: file.slice(file.indexOf("/") + 1),
  } as FileAddress);
  const read = await call(peRead, { key: `route:${route}`, file });
  expect(read, JSON.stringify(read)).toMatchObject({
    ok: true,
    result: { revision: 0, handle: { key } },
  });
  const patches = [{ path: ["fields", "/rate", "edit"], value: { value: 0.08 } }];
  const edited = await call(peDo, {
    key: `route:${route}.edit`,
    file,
    expectedRevision: 0,
    input: { patches },
  });
  expect(edited, JSON.stringify(edited)).toMatchObject({ ok: true, result: { revision: 1 } });
  const undone = await call(peDo, {
    key: `route:${route}.history`,
    file,
    expectedRevision: 1,
    input: { direction: "undo" },
  });
  expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true, result: { revision: 2 } });
  expect(steps).toEqual([
    {
      direction: "undo",
      works: [key],
      expected: { work: key, revision: 1, label: "Pea's edit" },
    },
  ]);
  // Every door named the file's Work, never a document or a retired workspace id.
  expect(new Set(queries)).toEqual(new Set([new URLSearchParams({ file }).toString()]));
});

test("a file Work route refuses without its file, and a file of another route refuses", async () => {
  const { queries } = host();
  expect(await call(peRead, { key: "route:pods" })).toMatchObject({
    isError: true,
    content: expect.stringContaining('pass file "<home>/<path>"'),
  });
  expect(await call(peRead, { key: "route:pods", file: "user/Settings/fans.json" })).toMatchObject({
    isError: true,
    content: expect.stringContaining("holds route:settings Work, not route:pods"),
  });
  expect(await call(peRead, { key: "route:settings", file: "no-slash" })).toMatchObject({
    isError: true,
    content: expect.stringContaining("Expected a file address <home>/<path>"),
  });
  expect(queries).toEqual([]);
});
