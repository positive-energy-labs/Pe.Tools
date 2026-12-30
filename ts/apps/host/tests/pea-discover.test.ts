import { runWork, runHost, runCells } from "./run-helpers.ts";
import { randomUUID } from "node:crypto";

import { documentKeySchema } from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import {
  bootHost,
  DOC_KEY,
  SESSION_ID,
  jsonReply,
  openMcpSession,
  rawHttp,
} from "./action-host.ts";

const ELEMENT = 4711;
const UNIQUE_ID = "bbbbbbbb-1111-2222-3333-444444444444-0000b002";
const SKILL = "skill:general/calc-duct-pressure-drop";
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
    const foundSkill = await pea.callTool("find", { query: "duct pressure drop" });
    expect(foundSkill.text).toContain(SKILL);
    const skill = (await pea.callTool("find", { card: SKILL })).text;
    const recipe = /Stage a terminal airflow with[^\n]*/.exec(skill)?.[0];
    const [editInput, resolveInput] = [...(recipe ?? "").matchAll(/input (\{.*?\})(?=[.;] )/g)].map(
      ([, json]) => json!,
    );
    const found = await runHost(
      pea,
      "operation.call",
      {
        body: {
          key: "revit.resolve.references",
          request: JSON.parse(resolveInput!.replace("<element number>", String(ELEMENT))),
        },
      },
      DOC_KEY,
      SESSION_ID,
    );
    expect(found.parsed, found.text).toMatchObject({
      status: "succeeded",
      result: { candidates: [{ handle: { elementId: ELEMENT, uniqueId: UNIQUE_ID } }] },
    });
    expect(resolved).toMatchObject([{ referenceText: "4711", handleKinds: ["Element"] }]);

    const read = () => runWork(pea, "fans");
    const fresh = await read();
    expect(fresh.parsed, fresh.text).toMatchObject({
      status: "succeeded",
      result: { revision: 0 },
    });
    const input = JSON.parse(
      editInput!.replace("<uniqueId>", UNIQUE_ID).replace("<cfm>", "150"),
    ) as object;
    const staged = await runCells(pea, "fans", 0, { ...input });
    expect(staged.parsed, staged.text).toMatchObject({ status: "succeeded", result: { ok: true } });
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
