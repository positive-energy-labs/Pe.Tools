import {
  citationUrl,
  decisionKey,
  decisionSubject,
  decisionsReadingSchema,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { DOC_KEY, rawHttp } from "./action-host.ts";
import { bootRooms, FOLDER, SET } from "./rooms-house-world.ts";

const key = decisionKey({
  product: "rooms",
  cell: "note",
  subject: decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("fan-1") }),
});
const composed = '{"flow":"175 CFM · 0.6 in"}';
const scripted = "<script>document.title = 'ran'</script>";

test("A decision's cited file and composed text open from a second host by hash, and nothing cited can run as this host's page", async () => {
  const a = await bootRooms({ plans: [] });
  const manual = join(a.isolatedRoot, "manual é.pdf");
  const page = join(a.isolatedRoot, "notes.html");
  writeFileSync(manual, "%PDF-1.4 fan table");
  writeFileSync(page, scripted);
  try {
    expect(
      await a.act("decisions.record", {
        decision: {
          kind: "value",
          key,
          label: "Fan size",
          value: "E100",
          why: "From the manual.",
          citations: [
            { path: manual, sha256: sha256Hex(readFileSync(manual)), page: 4, supports: "175 CFM" },
            { text: composed, label: "Fan.json", mediaType: "application/json" },
            { path: page },
            { text: scripted, mediaType: "image/svg+xml" },
            { text: "<b>plain</b>" },
          ],
        },
        saw: [],
      }),
    ).toMatchObject({ state: "succeeded" });
  } finally {
    await a.close();
  }

  const other = mkdtempSync(join(tmpdir(), "pe-citations-ben-"));
  symlinkSync(join(a.isolatedRoot, "shared-drive"), join(other, "shared-drive"));
  const b = await bootRooms({ plans: [], isolatedRoot: other, person: "ben@firm" });
  try {
    const { decisions } = decisionsReadingSchema.parse(await b.decisions());
    const decision = decisions[0]?.inEffect?.decision;
    if (decision?.kind !== "value" || !decision.citations) throw Error("Ben sees no citations");
    const [pdf, json, html, svg, plain] = decision.citations;
    expect(pdf).toMatchObject({ label: "manual é.pdf", page: 4, supports: "175 CFM" });
    const blobs = join(b.project, "Pe.Tools", ".pe", "blobs");
    for (const { sha256 } of decision.citations) expect(existsSync(join(blobs, sha256))).toBe(true);

    const target = { kind: "document", key: DOC_KEY } as const;
    const get = (path: string) =>
      rawHttp(b.baseUrl + path.split("#")[0], {
        headers: {
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          accept: "text/html",
        },
      });
    const byModel = citationUrl(pdf!, { target });
    expect(byModel).toMatch(/#page=4$/);
    for (const [citation, body, type, how] of [
      [pdf, "%PDF-1.4 fan table", "application/pdf", "inline"],
      [json, composed, "application/json; charset=utf-8", "inline"],
      [html, scripted, "application/octet-stream", "attachment"],
      [svg, scripted, "application/octet-stream", "attachment"],
      [plain, "<b>plain</b>", "text/plain; charset=utf-8", "inline"],
    ] as const)
      for (const at of [{ target }, { folder: FOLDER, set: SET, target: null }]) {
        const opened = await get(citationUrl(citation!, at));
        expect(opened, opened.text).toMatchObject({
          status: 200,
          text: body,
          headers: { "content-type": type, "x-content-type-options": "nosniff" },
        });
        expect(opened.headers["content-disposition"]).toMatch(new RegExp(`^${how}; filename`));
      }
    expect((await get(byModel)).headers["content-disposition"]).toContain("manual%20%C3%A9.pdf");

    const refused = async (path: string, status: number, code: string) => {
      const answer = await get(path);
      expect(answer, answer.text).toMatchObject({ status });
      expect(answer.text).toContain(code);
      expect(answer.text).not.toMatch(/\n\s+at |fan table/);
    };
    const query = `?folder=${encodeURIComponent(FOLDER)}&set=${SET}`;
    const uncited = "0".repeat(64);
    await refused(`/pe/citations/${uncited}${query}`, 404, "cites");
    await refused(`/pe/citations/${pdf!.sha256.toUpperCase()}${query}`, 400, "sha256");
    await refused(`/pe/citations/..%2F..%2Fsecrets${query}`, 400, "route.invalid");
    await refused(`/pe/citations/${pdf!.sha256}?set=x`, 400, "query");
    writeFileSync(join(blobs, pdf!.sha256), "%PDF-1.4 fan tab");
    await refused(byModel, 409, "does not match its hash");
  } finally {
    await b.close();
  }
});

test("A cited region is kept on a PDF page or a picture, and anything else is refused before a file is copied", async () => {
  const host = await bootRooms({ plans: [] });
  const written = (name: string, bytes: string) => {
    const path = join(host.isolatedRoot, name);
    writeFileSync(path, bytes);
    return path;
  };
  const pdf = written("manual.pdf", "%PDF-1.4 fan table");
  const png = written("sheet.PNG", "picture bytes");
  const txt = written("notes.txt", "notes");
  const tiff = written("scan.tiff", "scan bytes");
  const region = { left: 0.7, top: 0.1, width: 0.3, height: 0.25 };
  const record = (citations: object[], saw: readonly string[] = []) =>
    host.act("decisions.record", {
      decision: { kind: "value", key, label: "Fan size", value: "E100", why: "", citations },
      saw,
    });
  const store = join(host.project, "Pe.Tools", ".pe");
  const held = () =>
    existsSync(store) ? readdirSync(store, { recursive: true }).map(String).sort() : [];
  const current = async () => {
    const { decisions } = decisionsReadingSchema.parse(await host.decisions());
    return decisions[0]!.inEffect!;
  };
  try {
    const uncited = "0".repeat(64);
    const refusedEach = async () => {
      const before = held();
      for (const [source, code] of [
        [{ path: txt, region }, "notes.txt needs a page, or a picture"],
        [{ path: pdf, region }, "manual.pdf needs a page, or a picture"],
        [{ path: tiff, region }, "image/ mediaType"],
        [{ text: "words", region }, "needs a page, or a picture"],
        [{ path: pdf, mediaType: "application/pdf", region }, "needs a page, or a picture"],
        [{ path: png, region: { ...region, left: 0.8 } }, "stays inside"],
        [{ sha256: uncited, page: 1, region }, uncited],
      ] as const) {
        const answer = await record([{ path: png, region }, { text: "never stored" }, source]);
        expect(answer.state, answer.error).not.toBe("succeeded");
        expect(answer.error).toMatch(new RegExp(code));
        expect(held()).toEqual(before);
      }
    };
    await refusedEach();

    expect(
      await record([
        { path: pdf, page: 4, region },
        { path: png, region },
        { path: tiff, mediaType: "image/tiff", region },
      ]),
    ).toMatchObject({ state: "succeeded" });
    const first = await current();
    if (first.decision.kind !== "value") throw Error("a value was recorded");
    expect(first.decision.citations).toMatchObject([
      { page: 4, mediaType: "application/pdf", region },
      { label: "sheet.PNG", mediaType: "image/png", region },
      { mediaType: "image/tiff", region },
    ]);
    await refusedEach();

    const { sha256 } = first.decision.citations![1]!;
    const before = held();
    const bare = await record([{ sha256, region }], [first.sha256]);
    expect(bare.error).toContain("needs a page, or a picture");
    expect(held()).toEqual(before);
    expect(
      await record([{ sha256, mediaType: "image/png", region }], [first.sha256]),
    ).toMatchObject({ state: "succeeded" });
    expect((await current()).decision).toMatchObject({
      citations: [{ sha256, mediaType: "image/png", region }],
    });
  } finally {
    await host.close();
  }
});

test("A refused stale decision writes zero blobs to .pe/blobs", async () => {
  const host = await bootRooms({ plans: [] });
  const blobs = join(host.project, "Pe.Tools", ".pe", "blobs");
  const blobNames = () => (existsSync(blobs) ? readdirSync(blobs).sort() : []);
  try {
    expect(
      await host.act("decisions.record", {
        decision: {
          kind: "value",
          key,
          label: "Fan size",
          value: "E100",
          why: "Initial ruling.",
        },
        saw: [],
      }),
    ).toMatchObject({ state: "succeeded" });
    expect(blobNames()).toEqual([]);

    const stale = await host.act("decisions.record", {
      decision: {
        kind: "value",
        key,
        label: "Fan size",
        value: "E200",
        why: "Stale update with new citation.",
        citations: [{ text: "evidence that must not be orphaned", label: "calc.txt" }],
      },
      saw: [],
    });
    expect(stale.state).not.toBe("succeeded");
    expect(stale.error).toContain("Nothing was recorded");
    expect(blobNames()).toEqual([]);
  } finally {
    await host.close();
  }
});
