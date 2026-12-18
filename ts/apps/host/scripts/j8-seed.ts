// J8 seed (driven by tests/e2e/j8-alternative-web.ts): the real-host J8 world on disk, so a real
// built host restarted over the same state answers Observed reality and two design alternatives
// with no Revit at all.
//   PE_TOOLS_PRODUCT_HOME=<root>/user-home PE_TOOLS_SHARED_ROOT=<root>/firm \
//     node --import jiti/register apps/host/scripts/j8-seed.ts <root>
// The state lands in the product home's own default state root (no PE_HOST_RUNTIME_ROOT), so the
// real host and the Pea CLI, which finds its host's receipt there, both open it.
// Boots the in-process desktop host the host J8 proof uses (`tests/space-host.ts`: real `pe.db`,
// CAS, Release `Pe.Space.Runner`, a scripted Revit session with the document open), publishes two adjacent
// observations through the host's own Space ingest, seals one History point (a point names the model
// state Revit read last only while the document is open), forks alternative A (no edits) and B
// (`space-proposals` Work holding the J8 edits), and closes. Prints one JSON line:
// { document, observationIds, basis, point, alternatives: { A, B }, edits }.
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC, FENCE, J8_ROSTER, basis, duct, edits, fan, snapshot } from "../tests/j8-world.ts";
import { bootSpaceHost } from "../tests/space-host.ts";
import { stage } from "../tests/space-snapshot-fixtures.ts";

const [stateRoot] = process.argv.slice(2);
if (!stateRoot || process.env.PE_HOST_RUNTIME_ROOT || !process.env.PE_TOOLS_PRODUCT_HOME)
  throw Error("usage: PE_TOOLS_PRODUCT_HOME=<root>/user-home j8-seed.ts <root>");
// The real host's own root for this product home, resolved before the seed host overrides it.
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
  // Revit reports the link loaded at revision 5, placed east and west, exactly as both captures
  // record it, so the point seals the model state these captures read.
  roster: () => J8_ROSTER,
});
const post = async (path: string, body: unknown, target?: { document: string }) => {
  const res = await host.http(path, body, human, target);
  if (res.status !== 200) throw Error(`${path}: ${res.status} ${res.text}`);
  return res.json;
};
try {
  // The newer western capture alone cannot explain the duct obstruction in the east.
  const observationIds: string[] = [];
  for (const west of [false, true]) {
    const bounds = { ...snapshot.searchedBoxes[0]!.box, ...(west ? { minX: 20 } : { maxX: 20 }) };
    const pieces = west ? [fan] : [fan, duct];
    const staging = stage(host.stateDir, {
      snapshot: {
        ...snapshot,
        observedAt: west ? "2026-12-17T09:00:01Z" : snapshot.observedAt,
        searchedBoxes: [{ ...snapshot.searchedBoxes[0], box: bounds }],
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
