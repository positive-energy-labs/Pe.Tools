import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC, FENCE, J8_ROSTER, basis, duct, edits, fan, snapshot } from "../tests/j8-world.ts";
import { bootSpaceHost } from "../tests/space-host.ts";
import { stage } from "../tests/space-snapshot-fixtures.ts";

const [stateRoot] = process.argv.slice(2);
if (!stateRoot || process.env.PE_HOST_RUNTIME_ROOT || !process.env.PE_TOOLS_PRODUCT_HOME)
  throw Error("usage: PE_TOOLS_PRODUCT_HOME=<root>/user-home j8-seed.ts <root>");
const desktopRoot = resolveDesktopHostConfig().rootPath;
const human = mintContext({ kind: "human", via: "local" });
let pending: unknown = null;
const host = await bootSpaceHost({
  stateRoot,
  desktopRoot,
  doc: DOC,
  fence: FENCE,
  sessions: true,
  reply: (key) => (key === "revit.detail.space-scene" ? pending : null),
  roster: () => J8_ROSTER,
});
const post = async (path: string, body: unknown, target?: { document: string }) => {
  const res = await host.http(path, body, human, target);
  if (res.status !== 200) throw Error(`${path}: ${res.status} ${res.text}`);
  return res.json;
};
try {
  const observationIds: string[] = [];
  for (const west of [false, true]) {
    const bounds = { ...snapshot.searches[0]!.boxes[0]!, ...(west ? { minX: 20 } : { maxX: 20 }) };
    const pieces = west ? [fan] : [fan, duct];
    const staging = stage(host.stateDir, {
      snapshot: {
        ...snapshot,
        observedAt: west ? "2026-12-17T09:00:01Z" : snapshot.observedAt,
        searches: [{ ...snapshot.searches[0]!, boxes: [bounds] }],
        sources: snapshot.sources.map((source) =>
          (source.sourceIndex === 2) === west ? source : { ...source, elements: [] },
        ),
        chunks: pieces.map((p) => p.ref),
      },
      chunks: pieces.map((p) => p.chunk.bytes),
    });
    pending = { evidence: { documentKey: DOC, staging: staging.receipt } };
    const captured = await post(
      "/call",
      { key: "revit.detail.space-scene", request: { bounds } },
      { document: DOC },
    );
    observationIds.push(captured.evidence.observationId);
  }
  const point = (await post("/pe/history", { kind: "captured", document: DOC })).id as string;
  const fork = async (name: string) =>
    (await post("/pe/alternatives", { document: DOC, point, name })).alternativeId as string;
  const a = await fork("A");
  const b = await fork("B");
  const revised = await post(`/pe/alternatives/${b}/work`, {
    expectedRevision: 0,
    work: [{ key: bindWork(SPACE_PROPOSALS_ROUTE, DOC), doc: { edits } }],
  });
  process.stdout.write(
    `${JSON.stringify({
      stateDir: desktopRoot,
      document: DOC,
      observationIds: observationIds.sort(),
      basis,
      point,
      alternatives: {
        A: { id: a, revision: 0 },
        B: { id: b, revision: revised.revision as number },
      },
      edits,
    })}\n`,
  );
} finally {
  await host.close();
  retireContext(human);
}
