import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  capabilityCatalogSchema,
  defaultCapabilityIcon,
  type Capability,
  type PackageProjection,
} from "@pe/host-contracts/agent";
import { machineFixture } from "../../host-contracts/tests/agent/machine-fixture.ts";
import { fixtureDocumentKey } from "../../host-contracts/tests/agent/document-fixture.ts";
import { buildCapabilities } from "../src/pea/capabilities.ts";
import { skillSnapshot } from "../src/pea/skill-publication.ts";
import { peDo, pePageAppend, peRead } from "../src/pea/capability-tools.ts";
import { fakeRuntimeHost } from "./runtime-host-fixture.ts";

const bytes = Buffer.from(
  "---\nname: duct-loss\ndescription: Duct loss rules.\n---\nExact admitted revision.\r\n",
);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const skills = [skillSnapshot("snowdon-ducts", "duct-loss", [{ path: "SKILL.md", bytes, sha256 }])];
const pod: PackageProjection = {
  id: "snowdon-ducts",
  folder: "renamed-local",
  diagnostics: [],
  members: [
    "src/Census.cs",
    "pages/tour/index.html",
    "skills/duct-loss/SKILL.md",
    "settings/checks.json",
  ].map((path) => ({ path, sha256, sizeBytes: bytes.length })),
  contributions: [
    {
      key: "script:@snowdon-ducts/src/Census.cs",
      sourcePath: "src/Census.cs",
      title: "Duct census",
      description: "Duct loss systems",
    },
    {
      key: "page:@snowdon-ducts/pages/tour",
      sourcePath: "pages/tour/index.html",
      title: "Duct tour",
      description: "Duct loss tour",
      projection: { pane: "page" },
    },
    {
      key: "skill:@snowdon-ducts/skills/duct-loss",
      sourcePath: "skills/duct-loss/SKILL.md",
      title: "Duct skill",
      description: "Duct loss",
    },
    {
      key: "member:@snowdon-ducts/settings/checks.json",
      sourcePath: "settings/checks.json",
      title: "Duct checks",
      description: "Duct loss settings",
    },
  ],
};
const descriptor: Capability = {
  key: pod.contributions[1]!.key,
  kind: "page",
  icon: defaultCapabilityIcon("page"),
  title: "Duct tour",
  description: "",
  source: "pages",
  rank: 1,
  needs: "nothing",
  effect: "query",
  mutates: false,
  principal: ["human", "pea", "page"],
  input: {},
  package: { id: pod.id, path: "pages/tour/index.html", sha256 },
};
const rows = () =>
  buildCapabilities({ ops: [], routes: [], packages: [pod], skills, pages: [descriptor] });
const catalog = () =>
  capabilityCatalogSchema.parse({
    at: "2026-10-13T15:00:00.000Z",
    machine: machineFixture(),
    sources: {},
    diagnostics: [],
    capabilities: rows(),
  });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("skill reads exact admitted bytes, members refuse execution, and old keys refuse before dispatch", async () => {
  await fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "");
  const paths: string[] = [];
  let returnedHash = sha256;
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    paths.push(url.pathname);
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    expect(url.pathname).toBe("/pe/contributions");
    expect(url.searchParams.get("sha256")).toBe(sha256);
    return Response.json({
      content: bytes.toString(),
      bytesBase64: bytes.toString("base64"),
      sha256: returnedHash,
    });
  });
  const read = await peRead.execute({ key: skills[0]!.key, timeoutSeconds: 30 }, undefined);
  expect(read).toMatchObject({
    ok: true,
    result: bytes.toString(),
    bytesBase64: bytes.toString("base64"),
  });
  expect(
    await peDo.execute({ key: pod.contributions[3]!.key, timeoutSeconds: 30 }, undefined),
  ).toMatchObject({ ok: false, content: expect.stringMatching(/cannot execute/) });
  const calls = paths.length;
  for (const key of ["pod:renamed-local.run", "skill:build-pod"])
    expect(await peDo.execute({ key, timeoutSeconds: 30 }, undefined)).toMatchObject({
      ok: false,
      content: expect.stringMatching(/Legacy/),
    });
  expect(paths).toHaveLength(calls);
  returnedHash = "0".repeat(64);
  expect(
    await peRead.execute({ key: skills[0]!.key, timeoutSeconds: 30 }, undefined),
  ).toMatchObject({
    ok: false,
    content: expect.stringMatching(/revision|admitted/i),
  });
});

// Owner ruling 2: Pea targets a Page wherever it wants. Mutant, run red once (review 2952551f): the
// append sent no target.
test("Pea stamps a Page event with the document it names", async () => {
  await fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "");
  const appended: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    expect(url.pathname).toMatch(/^\/pages\/[^/]+\/events$/);
    appended.push(url.search);
    return Response.json({ seq: 1, document: url.searchParams.get("target") }, { status: 201 });
  });
  const documentKey = fixtureDocumentKey("C:/Chadds.rvt");
  const page = pod.contributions[1]!.key;
  await pePageAppend.execute({ key: page, event: { type: "note" }, documentKey }, undefined);
  expect(appended).toEqual([`?target=${encodeURIComponent(documentKey)}`]);
  // Without documentKey the row names no document.
  await pePageAppend.execute({ key: page, event: { type: "note" } }, undefined);
  expect(appended[1]).toBe("");
});

// Contract C1, Pea's script door. Mutants, each run red once: restore `effect: "command"` for every
// script row in `packageRows` (pe_read refuses the check); drop the ReadOnly refusal in
// `declaredScriptRun` (the write is sent); spread the whole payload there (scriptContent crosses);
// drop `input` from what it passes.
test("a ReadOnly entrypoint is a read Pea runs with pe_read, with its input, and never as a write", async () => {
  await fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "");
  const check = "script:@snowdon-ducts/pages/tour/checks/census.csx";
  const withCheck: PackageProjection = {
    ...pod,
    members: [...pod.members, { path: "pages/tour/checks/census.csx", sha256, sizeBytes: 1 }],
    contributions: [
      ...pod.contributions,
      {
        key: check,
        sourcePath: "pages/tour/checks/census.csx",
        title: "Duct check",
        description: "",
        mode: "ReadOnly",
      },
    ],
  };
  const built = buildCapabilities({ ops: [], routes: [], packages: [withCheck], skills });
  expect(built.find((row) => row.key === check)).toMatchObject({
    effect: "query",
    mutates: false,
    mode: "ReadOnly",
    input: { properties: { input: { type: "object" } } },
  });
  expect(built.find((row) => row.key === pod.contributions[0]!.key)).toMatchObject({
    effect: "command",
    mutates: true,
  });
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined);
    calls.push({ path: url.pathname, body });
    if (url.pathname === "/pe/capabilities")
      return Response.json({ ...catalog(), capabilities: built });
    if (url.pathname === "/pe/do")
      return Response.json({ kind: "executed", result: { kind: "immediate", data: { ok: true } } });
    throw Error("Unexpected path " + url.pathname);
  });
  // A script that declares no mode is still a command: pe_read refuses it and nothing is sent.
  expect(
    await peRead.execute({ key: pod.contributions[0]!.key, timeoutSeconds: 30 }, undefined),
  ).toMatchObject({ ok: false, content: expect.stringMatching(/pe_do/) });
  const documentKey = fixtureDocumentKey("document");
  const args = { key: check, documentKey, input: { input: { level: "L2" } }, timeoutSeconds: 30 };
  expect(await peRead.execute(args, undefined)).toMatchObject({ ok: true });
  expect(await peDo.execute({ ...args, mode: "full" }, undefined)).toMatchObject({ ok: true });
  expect(calls.filter(({ path }) => path === "/pe/do").map(({ body }) => body)).toMatchObject([
    {
      key: check,
      input: { input: { level: "L2" } },
      mode: "safe",
      target: { kind: "document", key: documentKey },
    },
    {
      key: check,
      input: { input: { level: "L2" } },
      mode: "full",
      target: { kind: "document", key: documentKey },
    },
  ]);
});

test("Page shelf derives its slug from the canonical key and uses the event and binding doors", async () => {
  await fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "");
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    paths.push(url.pathname);
    if (url.pathname === "/pe/capabilities") return Response.json(catalog());
    return Response.json({ text: "Page text" });
  });
  expect(
    await peRead.execute({ key: pod.contributions[1]!.key, timeoutSeconds: 30 }, undefined),
  ).toMatchObject({ ok: true, result: { text: "Page text" } });
  await pePageAppend.execute({ key: descriptor.key, event: { text: "note" } }, undefined);
  expect(paths).toContain("/pages/snowdon-ducts--tour/events");
  expect(paths.some((p) => p.endsWith("/act") || p.endsWith("/call"))).toBe(false);
});
