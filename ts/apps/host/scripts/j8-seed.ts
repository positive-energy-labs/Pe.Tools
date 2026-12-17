// J8 seed (driven by tests/e2e/j8-alternative-web.ts): the real-host J8 world on disk, so a real
// built host restarted over the same state answers Observed reality and two design alternatives
// with no Revit at all.
//   node --import jiti/register apps/host/scripts/j8-seed.ts <state-root>
// Boots the in-process desktop host the host J8 proof uses (`tests/space-host.ts`: real `pe.db`,
// CAS, Release `Pe.Space.Runner`, a scripted Revit session with the document open), publishes the
// observation through the host's own Space ingest, seals one History point (a point names the model
// state Revit read last only while the document is open), forks alternative A (no edits) and B
// (`space-proposals` Work holding the J8 edits), and closes. Prints one JSON line:
// { document, observationId, basis, point, alternatives: { A, B }, edits }.
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { DOC, FENCE, basis, duct, edits, fan, snapshot } from "../tests/j8-world.ts";
import { bootSpaceHost } from "../tests/space-host.ts";
import { stage } from "../tests/space-snapshot-fixtures.ts";

const [stateRoot] = process.argv.slice(2);
if (!stateRoot) throw Error("usage: j8-seed.ts <state-root>");
const human = mintContext({ kind: "human", via: "local" });
let pending: unknown = null;
const host = await bootSpaceHost({
  stateRoot,
  doc: DOC,
  fence: FENCE,
  sessions: true,
  reply: (key) => (key === "revit.detail.space-scene" ? pending : null),
});
const post = async (path: string, body: unknown, target?: { document: string }) => {
  const res = await host.http(path, body, human, target);
  if (res.status !== 200) throw Error(`${path}: ${res.status} ${res.text}`);
  return res.json;
};
try {
  const staging = stage(host.stateDir, { snapshot, chunks: [fan.chunk.bytes, duct.chunk.bytes] });
  pending = { evidence: { documentKey: DOC, staging: staging.receipt } };
  const captured = await post(
    "/call",
    { key: "revit.detail.space-scene", request: { elementIds: [102] } },
    { document: DOC },
  );
  const observationId = captured.evidence.observationId as string;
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
      document: DOC,
      observationId,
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
