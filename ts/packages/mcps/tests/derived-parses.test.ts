/**
 * Homes slice 9 falsifier (ADR 0037 rule 6, JOURNEYS J2, end-gate targets 5 and 13): a parse is
 * stored once in the project home and a second person finds it by hash. The project home is the
 * one the caller's explicit `documentKey` points at (ADR 0063); a file's location never decides.
 *
 * Mutant that turns the first test red: in `src/shared/read-document.ts` replace
 * `readDerivedJson(store, key, parsedPagesSchema)` with `null` (person B then parses again, and a
 * hosted read sends again). Mutant for the second: in `host-contracts/src/store.ts` `readDerived`,
 * replace `name === derivedName(key, bytes)` with `true` (the forged file is then served).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { notices as storedNotices } from "@pe/host-contracts/kinds";
import { stateTree } from "@pe/host-contracts/service-identity";
import { withInvocationContext } from "@pe/runtime/context";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { runReadDocument } from "../src/shared/read-document.ts";
import { fixtureDocumentKey } from "../../agent-contracts/tests/document-fixture.ts";

const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("@llamaindex/liteparse", async (importOriginal) => {
  const original = await importOriginal<typeof import("@llamaindex/liteparse")>();
  return {
    ...original,
    LiteParse: class extends original.LiteParse {
      override parse(...args: Parameters<InstanceType<typeof original.LiteParse>["parse"]>) {
        parses.count++;
        return super.parse(...args);
      }
    },
  };
});

function onePagePdf(...lines: string[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${lines.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [i, line] of lines.entries()) {
    const content = `BT /F1 14 Tf 72 700 Td (${line}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const at = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) pdf += `${String(at).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

let dir: string;
let home: string;
let derived: string;
let file: string;
const documentKey = fixtureDocumentKey("fixture/project-x");
/** A person is a user home; under the override the machine state root sits in its `.local-state`. */
const become = (person: "a" | "b") => vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(dir, person));
/** The host's answer for a document: its pointer's project home; any other key has none. */
const resolved: string[] = [];
const read = (input: Parameters<typeof runReadDocument>[0]) =>
  withInvocationContext({ hostBaseUrl: "http://host.test" }, () =>
    runReadDocument(input, async (key) => {
      resolved.push(key);
      return key === documentKey ? home : null;
    }),
  );
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** End-gate target 5: the files in a derived folder whose name does not match their bytes. */
const mismatched = (folder: string) =>
  readdirSync(folder).filter(
    (name) =>
      !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(name) ||
      name.split(".")[1] !== sha(readFileSync(join(folder, name))),
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "derived-parses-"));
  home = join(dir, "Project X", "Pe.Tools");
  mkdirSync(join(dir, "Project X", "Submittals"), { recursive: true });
  resolved.length = 0;
  derived = join(home, "Derived");
  file = join(dir, "Project X", "Submittals", "muas-1.pdf");
  writeFileSync(file, onePagePdf("MUAS-1 EXTERNAL STATIC 1.25 IN WG"));
  parses.count = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

test("person A parses a document once; person B, same project home, parses nothing and a hosted hit never reaches the held-send door", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : String(input));
      const method = init?.method ?? request?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      if (method === "POST")
        return Response.json({ id: "job-1", project_id: "p", status: "PENDING" });
      return Response.json({
        job: { id: "job-1", project_id: "p", status: "COMPLETED" },
        markdown: { pages: [{ page_number: 1, success: true, markdown: "HOSTED 1.25 IN WG" }] },
      });
    }),
  );
  vi.stubEnv("LLAMA_CLOUD_API_KEY", "llx-test");
  const uploads = () => calls.filter((call) => call.startsWith("POST /api/")).length;

  become("a");
  const rootA = runtimeRoot();
  const first = await read({ path: file, pages: "1", documentKey });
  expect(first.text).toContain("1.25 IN WG");
  expect(parses.count).toBe(1);
  // Re-parsing per call is gone for the same person too.
  await read({ path: file, pages: "1", documentKey });
  expect(parses.count).toBe(1);
  expect(
    (await read({ path: file, pages: "1", parser: "llamaparse", documentKey })).text,
  ).not.toMatch(/^Held/);
  expect(uploads()).toBe(1);

  become("b");
  expect(runtimeRoot()).not.toBe(rootA);
  const second = await read({ path: file, pages: "1", documentKey });
  expect(second.text).toBe(first.text);
  expect(parses.count).toBe(1);
  const hosted = await read({ path: file, pages: "1", parser: "llamaparse", documentKey });
  expect(hosted.text).toContain("--- page 1 ---\nHOSTED 1.25 IN WG");
  expect(uploads()).toBe(1);

  // Both parses sit in the project home, each named by its key and its own bytes; no person's root holds one.
  expect(readdirSync(derived)).toHaveLength(2);
  expect(mismatched(derived)).toEqual([]);
  for (const person of ["a", "b"])
    expect(existsSync(join(dir, person, ".local-state", "state", "Derived"))).toBe(false);
});

test("a derived file whose name does not match its bytes is refused and skipped with one notice, and its bytes are kept", async () => {
  become("a");
  await read({ path: file, pages: "1", documentKey });
  const [name] = readdirSync(derived);
  const forged = JSON.stringify({
    totalPages: 1,
    pages: [{ pageNum: 1, text: "FORGED 9.99 IN WG" }],
  });
  writeFileSync(join(derived, name!), forged);
  expect(mismatched(derived)).toEqual([name]);

  become("b");
  const again = await read({ path: file, pages: "1", documentKey });
  expect(again.text).not.toContain("FORGED");
  expect(again.text).toContain("1.25 IN WG");
  expect(parses.count).toBe(2);
  await read({ path: file, pages: "1", documentKey });
  expect(parses.count).toBe(2);
  const notices = storedNotices(stateTree(runtimeRoot()));
  expect(notices.map((n) => [n.class, n.path, n.sha256])).toEqual([
    ["keep", join(derived, name!), sha(Buffer.from(forged))],
  ]);
  // The reader removed nothing (K-A1). B's own parse then wrote the true bytes under that name
  // through the write door, which rested the forged bytes in B's blob store first.
  expect(mismatched(derived)).toEqual([]);
  expect(
    readFileSync(join(runtimeRoot(), "state", "Blobs", "sha256", sha(Buffer.from(forged))), "utf8"),
  ).toBe(forged);
});

test("with no project home the parse lands under the machine state root, never the user home or a temp folder", async () => {
  become("a");
  const loose = join(dir, "loose.pdf");
  writeFileSync(loose, onePagePdf("LOOSE SHEET"));
  await read({ path: loose, pages: "1" });
  await read({ path: loose, pages: "1" });
  expect(parses.count).toBe(1);
  const machine = join(runtimeRoot(), "state", "Derived");
  expect(machine.endsWith(join(".local-state", "state", "Derived"))).toBe(true);
  expect(mismatched(machine)).toEqual([]);
  expect(readdirSync(machine)).toHaveLength(1);
  // The user home holds its state root and nothing else; the project home holds no derived folder.
  expect(readdirSync(join(dir, "a"))).toEqual([".local-state"]);
  expect(existsSync(derived)).toBe(false);
  expect(machine.split(sep)).not.toContain("scratch");
});

// M6: walking up from the file would write into this project's home without a target.
test("a file inside a project folder read with no documentKey derives only into machine state", async () => {
  become("a");
  expect((await read({ path: file, pages: "1" })).text).toContain("1.25 IN WG");
  expect(resolved).toEqual([]);
  expect(existsSync(derived)).toBe(false);
  expect(readdirSync(join(runtimeRoot(), "state", "Derived"))).toHaveLength(1);
});

// D2: keying the store by documentKey alone would publish any file into that model's project home.
test("a file outside the keyed project's folder derives only into machine state", async () => {
  become("a");
  mkdirSync(join(dir, "Downloads"));
  const elsewhere = join(dir, "Downloads", "personal.pdf");
  writeFileSync(elsewhere, onePagePdf("PERSONAL SHEET"));
  expect((await read({ path: elsewhere, pages: "1", documentKey })).text).toContain(
    "PERSONAL SHEET",
  );
  expect(resolved).toEqual([documentKey]);
  expect(existsSync(derived)).toBe(false);
  expect(readdirSync(join(runtimeRoot(), "state", "Derived"))).toHaveLength(1);
});

// M9: omitting pages from the key would return page one's text twice.
test("page selections of the same PDF keep distinct text and derived files", async () => {
  become("a");
  writeFileSync(file, onePagePdf("FIRST SHEET", "SECOND SHEET"));
  const first = await read({ path: file, pages: "1", documentKey });
  const second = await read({ path: file, pages: "2", documentKey });
  expect(first.text).toContain("FIRST SHEET");
  expect(second.text).toContain("SECOND SHEET");
  expect(second.text).not.toBe(first.text);
  expect(readdirSync(derived)).toHaveLength(2);
});
