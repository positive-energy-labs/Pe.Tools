import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import {
  bootHost,
  DOC_KEY,
  jsonReply,
  openMcpSession,
  rawHttp,
  SESSION_ID,
} from "./action-host.ts";

type Match = Record<string, unknown> & { key: string; summary: string; inputs: string[] };
type Found = { spilled?: true; matches: Match[] };
const READ = "route:reads.value";

async function open() {
  let pods = "";
  const host = await bootHost({
    setupHomes: ({ userHome }) => void (pods = join(userHome, "Pods")),
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-answers",
          turn: "turn-answers",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  onTestFinished(() => host.close());
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  return { host, pea, pods };
}

test("pe_find answers fit, lead with the matches, and give one row's schemas by key", async () => {
  const { pea } = await open();
  const find = async (input: Record<string, unknown>) => {
    const answer = await pea.callTool("pe_find", input);
    return { ...answer, found: answer.parsed as Found };
  };
  for (const [input, first] of [
    [{ query: "fans airflow stage edit" }, "route:fans.edit"],
    [{ query: "fans", kind: "route-command" }, "route:fans.view"],
    [{ kind: "op", limit: 50 }, undefined],
  ] as const) {
    const { text, found } = await find(input);
    expect(found.spilled, text.slice(0, 300)).toBeUndefined();
    expect(text.length).toBeLessThan(20_000);
    expect(Object.keys(found)[0]).toBe("matches");
    if (first) expect(found.matches[0]?.key).toBe(first);
    for (const { summary } of found.matches) expect(summary.length).toBeLessThanOrEqual(200);
    expect(text).toContain("pe_find with its key");
  }
  const { found } = await find({ query: "reads value", kind: "route-command" });
  expect(found.matches.find(({ key }) => key === READ)).toEqual({
    key: READ,
    kind: "route-command",
    title: "reads.value",
    summary: "Read a registered host value.",
    needs: "nothing",
    effect: "query",
    inputs: ["read", "args"],
  });

  const exact = await find({ key: "route:fans.edit" });
  expect(exact.found.matches).toHaveLength(1);
  expect(exact.found.matches[0]).toMatchObject({
    key: "route:fans.edit",
    description: expect.stringContaining("expectedRevision"),
    input: { properties: { edits: { type: "array" } } },
  });
  const readsValue = await find({ key: READ });
  expect(readsValue.found.spilled, readsValue.text.slice(0, 300)).toBeUndefined();
  expect(readsValue.text.length).toBeLessThan(20_000);
  const readBranches = (
    readsValue.found.matches[0]?.input as {
      anyOf?: {
        properties?: {
          read?: { const?: string };
          args?: {
            properties?: Record<
              string,
              { oneOf?: { properties?: { kind?: { const?: string } } }[] }
            >;
            oneOf?: {
              properties?: Record<
                string,
                { oneOf?: { properties?: { kind?: { const?: string } } }[] }
              >;
            }[];
          };
        };
      }[];
    }
  ).anyOf;
  expect(
    readBranches?.find((b) => b.properties?.read?.const === "fans.roster")?.properties?.args
      ?.properties,
  ).toHaveProperty("target");
  expect(
    readBranches?.find((b) => b.properties?.read?.const === "fans.network-calcs")?.properties?.args
      ?.properties,
  ).toHaveProperty("snapshot");
  const detailKinds = readBranches
    ?.find((b) => b.properties?.read?.const === "fans.calc-detail")
    ?.properties?.args?.oneOf?.[0]?.properties?.detail?.oneOf?.map(
      (o) => o.properties?.kind?.const,
    );
  expect(detailKinds).toEqual(expect.arrayContaining(["legs", "elements", "inputs", "worksheet"]));
  const selectorKinds = readBranches
    ?.find((b) => b.properties?.read?.const === "ducts.snapshot")
    ?.properties?.args?.properties?.selector?.oneOf?.map((o) => o.properties?.kind?.const);
  expect(selectorKinds).toEqual(expect.arrayContaining(["roster", "from"]));
  const [op] = (await find({ key: "op:revit.context.summary" })).found.matches;
  expect(op).toHaveProperty("output.properties");
  const missing = await find({ key: "route:fan.edit" });
  expect(missing).toMatchObject({ isError: true });
  expect(missing.text).toContain("Unknown capability 'route:fan.edit'");
}, 60_000);

test("route:<tool>.set opens on the document Pea names and never on another one", async () => {
  const { host, pea } = await open();
  const set = (input: object) => pea.callTool("pe_do", { key: "route:fans.set", ...input });
  const places = async () =>
    (JSON.parse((await rawHttp(`${host.baseUrl}/pe/places`)).text) as { places: unknown }).places;

  const opened = await set({ documentKey: DOC_KEY });
  expect(opened.parsed, opened.text).toMatchObject({
    ok: true,
    result: { ok: true, place: { document: DOC_KEY } },
  });
  const { id } = (opened.parsed as { result: { place: { id: string } } }).result.place;
  expect((await set({ documentKey: DOC_KEY, session: SESSION_ID })).parsed).toMatchObject({
    ok: true,
  });

  const before = await places();
  for (const [input, says] of [
    [{ documentKey: "doc-closed" }, "That document is not open."],
    [{ documentKey: DOC_KEY, session: "another-revit" }, SESSION_ID],
    [{ documentKey: DOC_KEY, input: { place: id } }, "omit documentKey"],
  ] as const) {
    const refused = await set(input);
    expect(refused.text).toContain(says);
    expect(refused.text).not.toContain('"ok":true');
  }
  expect(await places()).toEqual(before);
  const invalid = await set({ input: { fan: "UniqueId:x#port:1" } });
  expect(invalid.text).toMatch(/cannot use\. .*(fan|document)/);

  const view = await pea.callTool("pe_read", { key: "route:fans.view", documentKey: DOC_KEY });
  expect(view).toMatchObject({ isError: true });
  expect(view.text).toMatch(/route:fans\.view takes no document.*route:fans\.set/);
  const blob = await pea.callTool("pe_read", { key: "route:blobs.put", documentKey: DOC_KEY });
  expect(blob.text).toMatch(/route:blobs\.put takes no document/);
}, 60_000);

test("route:reads.value reads the document Pea names", async () => {
  const { pea } = await open();
  const read = (more: object, input: object = { read: "fans.roster", args: {} }) =>
    pea.callTool("pe_read", { key: READ, input, ...more });
  const explicit = await read({}, { read: "fans.roster", args: { target: DOC_KEY } });
  const without = await read({});
  const named = await read({ documentKey: DOC_KEY });
  expect(without.text).not.toBe(explicit.text);
  expect(named.text).toBe(explicit.text);
  expect((await read({ documentKey: DOC_KEY }, { read: "fans.roster" })).text).toBe(explicit.text);

  for (const [more, input, says] of [
    [{}, { read: "fans.roster", args: { target: "doc-other" } }, "doc-other"],
    [{ session: "another-revit" }, undefined, SESSION_ID],
    [{}, { read: "shell.activity", args: { fromMs: 0, toMs: 1 } }, "takes no document"],
  ] as const) {
    const refused = await read({ documentKey: DOC_KEY, ...more }, input);
    expect(refused.text).not.toContain('"ok":true');
    expect(refused.text).toContain(says);
  }
}, 60_000);

test("an edited, half-written, added or removed Pod shows in the next read", async () => {
  const { host, pea, pods } = await open();
  const write = (id: string, text: string) => {
    mkdirSync(join(pods, id), { recursive: true });
    writeFileSync(join(pods, id, "pod.json"), text);
  };
  const manifest = (id: string, ...cells: string[]) =>
    JSON.stringify({
      id,
      name: id,
      cells: Object.fromEntries(
        cells.map((cell) => [
          cell,
          { home: "work", per: "subject", domain: { kind: "number", unit: "mm" } },
        ]),
      ),
    });
  const cells = async (id: string) => {
    const { parsed, text } = await pea.callTool("pe_read", {
      key: `route:${id}`,
      documentKey: DOC_KEY,
    });
    const doc = (parsed as { result?: { doc?: object } } | null)?.result?.doc;
    return doc ? Object.keys(doc).sort() : text;
  };
  await cells("fans");

  write("hydro", manifest("hydro", "length"));
  write("steam", manifest("steam", "length"));
  expect(await cells("hydro")).toContain("length");
  write("hydro", manifest("hydro", "length", "depth"));
  expect(await cells("hydro")).toEqual(expect.arrayContaining(["depth", "length"]));

  write("hydro", manifest("hydro", "length", "depth", "width").slice(0, -20));
  expect(await cells("hydro")).toEqual(expect.arrayContaining(["depth", "length"]));
  expect(await cells("steam")).toContain("length");
  write("hydro", manifest("hydro", "width"));
  const page = await rawHttp(`${host.baseUrl}/pe/route-state/hydro?target=${DOC_KEY}`);
  expect(Object.keys(JSON.parse(page.text).doc)).toContain("width");

  renameSync(join(pods, "hydro"), join(pods, "..", "hydro-gone"));
  expect(await cells("hydro")).toContain("Unknown capability 'route:hydro'");
  expect(await cells("steam")).toContain("length");

  const pageFile = join(pods, "steam", "pages", "main", "index.html");
  mkdirSync(join(pods, "steam", "pages", "main"), { recursive: true });
  writeFileSync(pageFile, "<!doctype html><title>Before Page</title><h1>before</h1>");
  write("steam", manifest("steam", "length", "flow"));
  const findPage = () => pea.callTool("pe_find", { key: "page:@steam/pages/main" });
  expect((await findPage()).text).toContain("Before Page");
  writeFileSync(pageFile, "<!doctype html><title>After Page Edit</title><h1>after-page-edit</h1>");
  expect((await findPage()).text).toContain("After Page Edit");
  expect((await pea.callTool("pe_read", { key: "page:@steam/pages/main" })).text).toContain(
    "<h1>after-page-edit</h1>",
  );
}, 60_000);
