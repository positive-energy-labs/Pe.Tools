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

async function open(setupHomes?: (homes: { userHome: string; firmHome: string }) => void) {
  let pods = "";
  const host = await bootHost({
    setupHomes: (homes) => {
      pods = join(homes.userHome, "Pods");
      setupHomes?.(homes);
    },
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
  await host.waitForMachineAttachment();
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
    title: "Read a calculated value or the day's activity",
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

test("Pea is told of the day, a model's history and Work edits, and a model with no syncs says so", async () => {
  const { pea } = await open();
  const row = (await pea.callTool("pe_find", { key: READ })).text;
  for (const read of ["shell.activity", "shell.timeline", "work.timeline"])
    expect(row).toContain(`${read} reads`);
  const history = async (more: object, args: object) => {
    const input = { read: "shell.timeline", args };
    const { parsed, text } = await pea.callTool("pe_read", { key: READ, input, ...more });
    return { text, value: (parsed as { result?: { value?: unknown } } | null)?.result?.value };
  };
  const named = await history({ documentKey: DOC_KEY }, {});
  expect(named.text).toContain("No sync history yet for this model");
  expect((await history({}, { document: DOC_KEY })).value).toEqual(named.value);
  expect((await history({}, { document: "doc-never-seen" })).text).toContain(
    "recorded nothing under this documentKey",
  );
  expect((await history({ documentKey: DOC_KEY }, { document: "doc-other" })).text).toContain(
    "name different documents",
  );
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

test("pe_read omits bytesBase64 for skills and text members, and keeps it for binary members", async () => {
  const { pea, pods } = await open();
  const podDir = join(pods, "member-kinds");
  mkdirSync(podDir, { recursive: true });
  writeFileSync(join(podDir, "pod.json"), JSON.stringify({ id: "member-kinds", name: "Members" }));
  writeFileSync(join(podDir, "notes.json"), JSON.stringify({ note: "Static pressure method" }));
  writeFileSync(join(podDir, "notes.md"), "# Duct notes\nStatic pressure method.\n");
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
  writeFileSync(join(podDir, "blob.bin"), binary);

  const skill = await pea.callTool("pe_read", {
    key: "skill:@product/skills/calc-duct-pressure-drop",
  });
  expect((skill.parsed as Found).spilled, skill.text.slice(0, 300)).toBeUndefined();
  expect(skill.text.length).toBeLessThan(20_000);
  expect(skill.parsed).not.toHaveProperty("bytesBase64");

  const jsonMember = await pea.callTool("pe_read", { key: "member:@member-kinds/notes.json" });
  expect(jsonMember.parsed).toMatchObject({
    ok: true,
    result: JSON.stringify({ note: "Static pressure method" }),
  });
  expect(jsonMember.parsed).not.toHaveProperty("bytesBase64");

  const textMember = await pea.callTool("pe_read", { key: "member:@member-kinds/notes.md" });
  expect(textMember.parsed).toMatchObject({
    ok: true,
    result: { content: "# Duct notes\nStatic pressure method.\n" },
  });
  expect((textMember.parsed as { result: Record<string, unknown> }).result).not.toHaveProperty(
    "bytesBase64",
  );

  const binMember = await pea.callTool("pe_read", { key: "member:@member-kinds/blob.bin" });
  expect(binMember.parsed).toMatchObject({
    ok: true,
    result: { bytesBase64: binary.toString("base64") },
  });
}, 60_000);

test("a personal skill is found and read, and a broken neighbor is named without hiding it", async () => {
  const body =
    "---\nname: office\ndescription: Office duct tagging rules.\n---\n\nTag every riser.\n";
  const { pea } = await open(({ userHome }) => {
    mkdirSync(join(userHome, "Skills", "office"), { recursive: true });
    writeFileSync(join(userHome, "Skills", "office", "SKILL.md"), body);
    mkdirSync(join(userHome, "Skills", "empty"));
  });
  const key = "skill:@skills/skills/office";
  const found = await pea.callTool("pe_find", { query: "office duct tagging", kind: "skill" });
  expect((found.parsed as Found).matches.map((m) => m.key)).toContain(key);
  expect(found.parsed).toMatchObject({
    sources: { skills: { reason: expect.stringMatching(/empty: .*has no SKILL\.md/) } },
  });
  const read = await pea.callTool("pe_read", { key });
  expect(read.parsed, read.text).toMatchObject({ ok: true });
  expect(read.text).toContain("Tag every riser.");
}, 60_000);

test("pe_find with no arguments lists every skill, the firm's and the person's first and marked", async () => {
  const skill = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`;
  const { pea } = await open(({ userHome, firmHome }) => {
    mkdirSync(join(userHome, "Skills", "office"), { recursive: true });
    writeFileSync(
      join(userHome, "Skills", "office", "SKILL.md"),
      skill("office", "My duct tagging habits. Use before tagging."),
    );
    const pod = join(firmHome, "Pods", "firm-rules");
    mkdirSync(join(pod, "skills", "breaker-sizing"), { recursive: true });
    writeFileSync(
      join(pod, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "firm-rules",
        name: "Firm rules",
        version: "1.0.0",
        entrypoints: [],
      }),
    );
    writeFileSync(
      join(pod, "skills", "breaker-sizing", "SKILL.md"),
      skill("breaker-sizing", "How this firm states breaker sizes. Use before filling one in."),
    );
  });
  const map = await pea.callTool("pe_find", {});
  expect(map.text.length).toBeLessThan(20_000);
  const { skills } = (map.parsed as { map: { skills: Record<string, string>[] } }).map;
  expect(skills.slice(0, 2)).toEqual(
    expect.arrayContaining([
      {
        key: "skill:@firm-rules/skills/breaker-sizing",
        title: "Breaker sizing",
        from: "your firm",
        when: "How this firm states breaker sizes.",
      },
      {
        key: "skill:@skills/skills/office",
        title: "Office",
        from: "you",
        when: "My duct tagging habits.",
      },
    ]),
  );
  expect(skills.map(({ key }) => key)).toContain("skill:@product/skills/build-pod");
  expect(skills.find(({ key }) => key === "skill:@product/skills/build-pod")).not.toHaveProperty(
    "from",
  );
  const asked = await pea.callTool("pe_find", { query: "what size breaker does our firm use" });
  expect((asked.parsed as Found).matches[0]).toMatchObject({
    key: "skill:@firm-rules/skills/breaker-sizing",
    from: "your firm",
  });
}, 60_000);

test("pe_find compacts broken Pod source reasons, indexes reads.value read keys, and ranks route edits above staged Pod members", async () => {
  const { pea, pods } = await open();
  for (let i = 0; i < 25; i++) {
    const dir = join(pods, `broken-proof-pod-${i}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "pod.json"),
      JSON.stringify({
        id: `broken-proof-pod-${i}`,
        name: `Broken ${i}`,
        entrypoints: [{ sourcePath: "src/Run.cs", name: "Run", bogusField: "bad-value" }],
      }),
    );
  }
  const stagedPod = join(pods, "family-rename-proof");
  mkdirSync(stagedPod, { recursive: true });
  writeFileSync(
    join(stagedPod, "pod.json"),
    JSON.stringify({ id: "family-rename-proof", name: "Family Rename Proof" }),
  );
  for (let i = 0; i < 10; i++)
    writeFileSync(join(stagedPod, `staged-${i}.json`), JSON.stringify({ step: i }));

  const readsValue = await pea.callTool("pe_find", { key: READ });
  const readsParsed = readsValue.parsed as Found & {
    sources?: { packages?: { reason?: string } };
    matches: Array<{ input?: Record<string, unknown> }>;
  };
  expect(readsParsed.spilled, readsValue.text.slice(0, 300)).toBeUndefined();
  expect(readsValue.text.length).toBeLessThan(20_000);
  expect(readsParsed.sources?.packages?.reason?.length ?? 0).toBeLessThanOrEqual(240);
  expect(readsParsed.sources?.packages?.reason).toContain("(+");
  expect(readsParsed.matches[0]?.input).not.toHaveProperty("$schema");

  const rosterFind = await pea.callTool("pe_find", { query: "fans.roster" });
  expect((rosterFind.parsed as Found).matches.map((m) => m.key)).toContain(READ);

  const stageFind = await pea.callTool("pe_find", {
    query: "set airflow supply diffuser stage edit work",
  });
  const stageKeys = (stageFind.parsed as Found).matches.map((m) => m.key);
  expect(stageKeys.slice(0, 3)).toContain("route:fans.edit");
  expect(stageKeys.every((key) => !key.startsWith("member:"))).toBe(true);

  const terminalFind = await pea.callTool("pe_find", {
    query: "airflow flow parameter air terminal",
    needs: "document",
  });
  expect((terminalFind.parsed as Found).matches.slice(0, 2).map((m) => m.key)).toContain(
    "route:fans.edit",
  );

  const exactEdit = await pea.callTool("pe_find", { key: "route:fans.edit" });
  expect(exactEdit.text).toContain("flows");
  expect(exactEdit.text).toContain("Terminal airflow");
  expect(exactEdit.text).toContain("cfm");
}, 60_000);

test("pe_read route:fans exposes compact cells without graph.fields, keeps schema reads unspilled after edits, and hints declared cells on unknown cell refusal", async () => {
  const { pea } = await open();
  const readFans = (input?: object) =>
    pea.callTool("pe_read", { key: "route:fans", documentKey: DOC_KEY, ...(input && { input }) });

  const initial = await readFans();
  expect((initial.parsed as Found).spilled, initial.text.slice(0, 300)).toBeUndefined();
  expect(initial.parsed).toMatchObject({
    ok: true,
    result: {
      cells: {
        flows: {
          label: "Terminal airflow",
          per: "subject",
          domain: { kind: "number", unit: "cfm" },
        },
        equipmentFlows: {
          label: "Unit airflow",
          per: "subject",
          domain: { kind: "number", unit: "cfm" },
        },
      },
      graph: { key: "fans", verbs: expect.any(Object) },
    },
  });
  expect(
    (initial.parsed as { result: { graph?: Record<string, unknown> } }).result.graph,
  ).not.toHaveProperty("fields");

  for (let i = 0; i < 3; i++) {
    const subject = `UniqueId:bbbbbbbb-1111-2222-3333-44444444444${i}-0000b00${i}`;
    const edit = await pea.callTool("pe_do", {
      key: "route:fans.edit",
      documentKey: DOC_KEY,
      expectedRevision: i,
      input: {
        edits: [
          { target: { at: "cell", product: "fans", cell: "flows", subject }, value: 150 + i },
        ],
      },
    });
    expect(edit.parsed, edit.text).toMatchObject({ ok: true, result: { ok: true } });
  }

  const withSchema = await readFans({ schema: true });
  expect((withSchema.parsed as Found).spilled, withSchema.text.slice(0, 300)).toBeUndefined();
  expect(withSchema.text.length).toBeLessThan(20_000);
  expect((withSchema.parsed as { result: Record<string, unknown> }).result).not.toHaveProperty(
    "graph",
  );
  expect(withSchema.parsed).toMatchObject({
    ok: true,
    result: { history: { count: 3 }, schema: { type: "object" } },
  });

  const wrongCell = await pea.callTool("pe_do", {
    key: "route:fans.edit",
    documentKey: DOC_KEY,
    expectedRevision: 3,
    input: {
      edits: [
        {
          target: {
            at: "cell",
            product: "fans",
            cell: "flow",
            subject: "UniqueId:bbbbbbbb-1111-2222-3333-444444444449-0000b009",
          },
          value: 150,
        },
      ],
    },
  });
  expect(wrongCell.parsed, wrongCell.text).toMatchObject({ ok: false });
  expect(wrongCell.text).toContain("Unknown field");
  const hint = (wrongCell.parsed as { result?: { hint?: string } }).result?.hint ?? "";
  expect(hint).toContain("flows");
  expect(hint).toContain("equipmentFlows");
}, 60_000);
