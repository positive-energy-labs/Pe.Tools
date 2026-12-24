import {
  citationUrl,
  decisionKey,
  decisionSubject,
  decisionsReadingSchema,
  uniqueIdSchema,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
