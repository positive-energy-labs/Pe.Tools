import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, rawHttp } from "./action-host.ts";

const ELEMENT = 4711;
const UNIQUE_ID = "bbbbbbbb-1111-2222-3333-444444444444-0000b002";
const SKILL = "skill:@product/skills/calc-duct-pressure-drop";
type Row = { key: string; kind: string; needs: string };

test("Pea finds a tool's edit and stages an airflow from an element number with only the document, and people's actions stay as they were", async () => {
  const resolved: unknown[] = [];
  const host = await bootHost({
    secondModel: { key: documentKeySchema.parse("doc-second"), title: "Clinic.rvt" },
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-find",
          turn: "turn-find",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId = randomUUID(), key, body, target } = JSON.parse(request.body || "{}");
      if (key !== "revit.resolve.references")
        return jsonReply(
          { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
          409,
        );
      resolved.push(body);
      const handle = {
        kind: "Element",
        documentKey: DOC_KEY,
        elementId: Number(body.referenceText),
        uniqueId: UNIQUE_ID,
        label: "Supply Diffuser",
        categoryName: "Air Terminals",
      };
      return jsonReply({
        requestId,
        key,
        verdict: "ok",
        ranOn: target,
        result: {
          documentKey: DOC_KEY,
          referenceText: body.referenceText,
          candidateCount: 1,
          candidates: [
            { handle, label: handle.label, score: 8, provenance: [], relatedHandles: [] },
          ],
          issues: [],
        },
      });
    },
  });
  try {
    const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
    const whole = ({ parsed }: { parsed: Record<string, unknown> }) =>
      parsed.spilled ? JSON.parse(readFileSync(String(parsed.path), "utf8")) : parsed;
    const find = async (query: string, more = {}): Promise<Row[]> =>
      whole(await pea.callTool("pe_find", { query, ...more })).matches;

    const [exact] = await find("route:fans.edit");
    expect(exact).toMatchObject({ key: "route:fans.edit", needs: "document" });
    expect((await find("fans airflow stage edit"))[0]?.key).toBe("route:fans.edit");
    expect((await find("fans work edit", { kind: "route-doc" }))[0]?.key).toBe("route:fans.edit");
    expect((await find("route:fans.edit flows terminal cfm"))[0]?.key).toBe("route:fans.edit");

    const nowhere = await pea.callTool("pe_read", { key: "route:fans" });
    expect(nowhere).toMatchObject({ isError: true });
    expect(nowhere.text).toContain("Pass its documentKey from pe_find.");

    const skill = [whole(await pea.callTool("pe_read", { key: SKILL })).result].flat().join("\n");
    const recipe = /Stage a terminal airflow with[^\n]*/.exec(skill)?.[0];
    const [editInput, resolveInput] = [...(recipe ?? "").matchAll(/input (\{.*?\})(?=[.;] )/g)].map(
      ([, json]) => json!,
    );
    const found = await pea.callTool("pe_read", {
      key: "op:revit.resolve.references",
      documentKey: DOC_KEY,
      input: JSON.parse(resolveInput!.replace("<element number>", String(ELEMENT))),
    });
    expect(found.parsed, found.text).toMatchObject({
      ok: true,
      result: { candidates: [{ handle: { elementId: ELEMENT, uniqueId: UNIQUE_ID } }] },
    });
    expect(resolved).toMatchObject([{ referenceText: "4711", handleKinds: ["Element"] }]);

    const read = () => pea.callTool("pe_read", { key: "route:fans", documentKey: DOC_KEY });
    const fresh = await read();
    expect(fresh.parsed, fresh.text).toMatchObject({ ok: true, result: { revision: 0 } });
    const input = JSON.parse(
      editInput!.replace("<uniqueId>", UNIQUE_ID).replace("<cfm>", "150"),
    ) as object;
    const edit = { key: "route:fans.edit", expectedRevision: 0, input };
    const unbound = await pea.callTool("pe_do", edit);
    expect(unbound).toMatchObject({ isError: true });
    expect(unbound.text).toContain("Pass its documentKey from pe_find.");
    const staged = await pea.callTool("pe_do", { ...edit, documentKey: DOC_KEY });
    expect(staged.parsed, staged.text).toMatchObject({ ok: true, result: { ok: true } });
    expect((await read()).parsed).toMatchObject({
      result: {
        revision: 1,
        doc: { flows: { [`UniqueId:${UNIQUE_ID}`]: { suggestion: { value: 150, by: "pea" } } } },
      },
    });

    const page = async (query: Record<string, string>) => {
      const { status, text } = await rawHttp(
        `${host.baseUrl}/pe/capabilities?${new URLSearchParams(query)}`,
      );
      expect(status, text.slice(0, 400)).toBe(200);
      return (JSON.parse(text) as { capabilities: Row[] }).capabilities;
    };
    const bound = (rows: Row[]) => rows.filter(({ needs }) => /document/.test(needs));
    for (const scope of [{}, { target: "doc-closed" }] as Record<string, string>[]) {
      expect(bound(await page({ query: "fans", ...scope }))).not.toEqual([]);
      expect(bound(await page({ query: "", limit: "500", actions: "true", ...scope }))).toEqual([]);
    }
    expect(
      bound(await page({ query: "", limit: "500", actions: "true", target: DOC_KEY })),
    ).not.toEqual([]);
  } finally {
    await host.close();
  }
}, 60_000);
