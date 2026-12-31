import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync as makeIsolatedTempDir } from "../../../tests/isolated-home/storage.ts";
import { bootHost, jsonReply, openMcpSession } from "./action-host.ts";

const EXAMPLES = resolve(import.meta.dirname, "../../../../examples/pods");
const EXAMPLE_PODS = ["hydronic", "snowdon-circuits", "snowdon-ducts"] as const;
const QUERIES = [
  "pump head",
  "hydronic pump head pipe friction pressure drop copper water",
  "voltage drop",
  "duct friction loss",
  "duct pressure drop",
  "size equipment",
  "snowdon ducts",
] as const;

interface FindHit {
  id: string;
  card?: string;
  summary: string;
  source?: string;
}

interface FindReply {
  builtins: FindHit[];
  pods: FindHit[];
  sources?: unknown;
}

test("real Host find surfaces calculator material and scope limits without truncation past 250 chars", async () => {
  const isolatedRoot = makeIsolatedTempDir(join(tmpdir(), "pe-w10-find-limits-"));
  const pods = join(isolatedRoot, "user-home", "Pods");
  mkdirSync(pods, { recursive: true });
  for (const pod of EXAMPLE_PODS) {
    cpSync(join(EXAMPLES, pod), join(pods, pod), { recursive: true });
  }
  const host = await bootHost({
    isolatedRoot,
    mcpSessions: new Map([
      [
        "w10-bearer",
        {
          thread: "thr-w10",
          turn: "turn-w10",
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
  try {
    const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer w10-bearer" });
    const captured: Record<string, FindReply> = {};
    for (const query of QUERIES) {
      const res = await pea.callTool("find", { query });
      expect(res.isError, res.text).toBe(false);
      captured[query] = res.parsed as unknown as FindReply;
    }
    const dumpPath = process.env.PE_W10_CAPTURE;
    if (dumpPath) {
      mkdirSync(dirname(dumpPath), { recursive: true });
      writeFileSync(dumpPath, JSON.stringify(captured, null, 2) + "\n");
    }

    for (const query of [
      "pump head",
      "hydronic pump head pipe friction pressure drop copper water",
    ]) {
      const hydronic = captured[query]!.pods.find(
        (p) => p.id === "skill:@hydronic/skills/hydronic",
      );
      expect(hydronic, `${query}: ${JSON.stringify(captured[query]!.pods)}`).toBeDefined();
      expect(hydronic!.summary.length).toBeLessThan(250);
      expect(hydronic!.summary).toMatch(/steel/i);
      expect(hydronic!.summary).toMatch(/60 °C water/i);
      expect(hydronic!.summary).toMatch(/not for pump selection/i);
      expect(hydronic!.summary).toMatch(/sanitary\/gravity/i);
    }

    const circuits = captured["voltage drop"]!.pods.find(
      (p) => p.id === "skill:@snowdon-circuits/skills/circuit-drop",
    );
    expect(circuits, JSON.stringify(captured["voltage drop"]!.pods)).toBeDefined();
    expect(circuits!.summary.length).toBeLessThan(250);
    expect(circuits!.summary).toMatch(/copper/i);
    expect(circuits!.summary).toMatch(/reactance/i);

    const friction = captured["duct friction loss"]!.builtins.find(
      (b) => b.id === "ts:@pe/ducts#friction",
    );
    expect(friction, JSON.stringify(captured["duct friction loss"]!.builtins)).toBeDefined();
    expect(friction!.summary.length).toBeLessThanOrEqual(250);
    expect(friction!.summary).toMatch(/0\.075|standard air/i);
    expect(friction!.summary).toMatch(/no fittings|straight duct only/i);

    const solve = captured["duct friction loss"]!.builtins.find(
      (b) => b.id === "ts:@pe/ducts#solve",
    );
    expect(solve, JSON.stringify(captured["duct friction loss"]!.builtins)).toBeDefined();
    expect(solve!.summary.length).toBeLessThanOrEqual(250);
    expect(solve!.summary).toMatch(/no fittings|straight duct only/i);

    const ductSkill = captured["duct pressure drop"]!.builtins.find(
      (b) => b.id === "skill:general/calc-duct-pressure-drop",
    );
    expect(ductSkill, JSON.stringify(captured["duct pressure drop"]!.builtins)).toBeDefined();
    expect(ductSkill!.summary.length).toBeLessThan(250);
    expect(ductSkill!.summary).toMatch(/incomplete/i);

    const sizingSkill = captured["size equipment"]!.builtins.find(
      (b) => b.id === "skill:general/size-equipment",
    );
    expect(sizingSkill, JSON.stringify(captured["size equipment"]!.builtins)).toBeDefined();
    expect(sizingSkill!.summary.length).toBeLessThanOrEqual(250);
    expect(sizingSkill!.summary).toMatch(/cut sheet/i);
    expect(sizingSkill!.summary).toMatch(/does not write to revit/i);

    const snowdonDucts = captured["snowdon ducts"]!.pods.find(
      (p) => p.id === "skill:@snowdon-ducts/skills/duct-loss",
    );
    expect(snowdonDucts, JSON.stringify(captured["snowdon ducts"]!.pods)).toBeDefined();
    expect(snowdonDucts!.summary.length).toBeLessThan(250);
    expect(snowdonDucts!.summary).toMatch(/not a pressure-drop solver/i);
  } finally {
    await host.close();
  }
}, 60_000);
