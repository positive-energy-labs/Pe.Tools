// J10 seed (driven by tests/e2e/j10-timeline-web.ts): the real-host J10 world on disk, so a real
// built host restarted over the same state answers the Timeline, History, Compare and sync impact
// with no Revit at all.
//   PE_TOOLS_PRODUCT_HOME=<root>/user-home PE_TOOLS_SHARED_ROOT=<root>/firm \
//     node --import jiti/register apps/host/scripts/j10-seed.ts <root>
// The state lands in the product home's own default state root (no PE_HOST_RUNTIME_ROOT), so the
// real host and the Pea CLI, which finds its host's receipt there, both open it.
// Boots the in-process desktop host the host J10 proof uses (`tests/space-host.ts`: real `pe.db`,
// CAS, sync spool, Release `Pe.Space.Runner`, a scripted Revit session with local 2 open):
//   1. Revit synchronized wall + duct (sync 1). A Space capture of it; a picture Pe.Space composes;
//      the crossing through the duct pinned (host-derived `full-blocked`); Work 400 CFM / 1200 FPM;
//      one History point. Alternative A (650 CFM and a proposed pipe) and B (900 FPM, keeping the
//      blocking pin) forked from it. Live Work moves on to 999 CFM.
//   2. Host down: a sync bringing a beam into A's pipe (sync 2), one with identical content (sync 3)
//      and one whose capture failed (sync 4). Rebooted: imported; Revit captures the beam sync.
// Prints one JSON line: { stateDir, document, point, pin, alternatives, syncs, observations, … }.
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { updateKvJson } from "../src/pe-db-kv.ts";
import { z } from "zod";
import { AFTER, BEFORE, CROSSING, FENCE, PIPE, beam, capture } from "../tests/j10-world.ts";
import { bootSpaceHost } from "../tests/space-host.ts";
import { basis, digestOf, duct, local2, spool } from "../tests/sync-spool-fixtures.ts";

const [stateRoot] = process.argv.slice(2);
if (!stateRoot || process.env.PE_HOST_RUNTIME_ROOT || !process.env.PE_TOOLS_PRODUCT_HOME)
  throw Error("usage: PE_TOOLS_PRODUCT_HOME=<root>/user-home j10-seed.ts <root>");
const DOC = local2;
const FAN = "UniqueId:fan-uid-9668311";
const MISSED = "Revit process 4242 exited before writing this sync's capture";
// The real host's own root for this product home, resolved before the seed host overrides it.
const desktopRoot = resolveDesktopHostConfig().rootPath;
const spoolRoot = join(desktopRoot, "cache", "sync-spool");
const human = mintContext({ kind: "human", via: "local" });
// Recent, so the Timeline tape spreads them: minutes before now.
const started = Date.now();
const at = (minutesAgo: number) => new Date(started - minutesAgo * 60_000).toISOString();

let pending: unknown = null;
const boot = () =>
  bootSpaceHost({
    stateRoot,
    desktopRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key) => (key.startsWith("revit.detail.space-") ? pending : null),
  });
type Host = Awaited<ReturnType<typeof boot>>;
const post = async (host: Host, path: string, body: unknown, target?: { document: string }) => {
  const res = await host.http(path, body, human, target);
  if (res.status !== 200) throw Error(`${path}: ${res.status} ${res.text}`);
  return res.json;
};
/** The boot scan runs beside startup; it is done when only set-aside files remain. */
const imported = async () => {
  const deadline = Date.now() + 15_000;
  while (readdirSync(spoolRoot).some((f) => f !== "rejected")) {
    if (Date.now() > deadline) throw Error(`Spool not imported: ${readdirSync(spoolRoot)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
/** Revit captures `rows` at `revision`; the host ingests it through its own Space door. */
const observe = async (host: Host, revision: number, rows: typeof BEFORE, elementId: number) => {
  pending = capture(host.stateDir, DOC, revision, rows);
  try {
    const captured = await post(
      host,
      "/call",
      { key: "revit.detail.space-scene", request: { elementIds: [elementId] } },
      { document: DOC },
    );
    return captured.evidence.observationId as string;
  } finally {
    pending = null;
  }
};
const valued = (field: { edit: object }, value: number) => ({
  ...field,
  edit: { ...field.edit, value },
});

const s1 = spool(spoolRoot, { at: at(50), after: basis(9, DOC), digest: digestOf(BEFORE, 9, DOC) });
let host = await boot();
try {
  // ── 1. The design world at revision 9 ──
  await imported();
  const obs9 = await observe(host, 9, BEFORE, duct.elementId);
  const selection = { basis: basis(9, DOC), observationIds: [obs9] };
  // The picture the crossing draws: Pe.Space composes it from the capture's own geometry.
  const scene = await post(host, "/call", {
    key: "space.query",
    request: {
      ...selection,
      question: {
        kind: "scene",
        scene: {
          focus: [
            {
              documentKey: DOC,
              placement: { hostDocumentKey: DOC, linkUniqueId: null },
              subjectUniqueId: duct.uniqueId,
            },
          ],
          contextPaddingFt: 3,
          contextRepresentation: "meshes",
        },
      },
    },
  });
  if (scene.status !== "answered") throw Error(`scene: ${JSON.stringify(scene.gap)}`);
  const apply = async (route: string, path: string[], value: unknown, expectedRevision: number) => {
    const target = encodeURIComponent(DOC);
    const body = { patches: [{ path, value }], expectedRevision, press: crypto.randomUUID() };
    const applied = await post(host, `/pe/route-state/${route}/apply?target=${target}`, body);
    if (!applied.ok) throw Error(`${route}: ${JSON.stringify(applied)}`);
  };
  await apply("fans", ["equipmentFlows", FAN, "edit"], { value: 400 }, 0);
  await apply("duct-systems", ["velocitySupplyFpm", "edit"], { value: 1200 }, 0);
  const pin = await post(host, "/pe/space/pins", {
    selection: { basis: basis(9, DOC), observationIds: scene.provenance.observationIds },
    scene: scene.answer.artifact.id,
    subject: `UniqueId:${duct.uniqueId}`,
    path: CROSSING,
    stationFt: 2.5,
    section: { kind: "plane", axis: "x", offset: 10, keep: "below" },
    camera: { kind: "orbit", pivot: [10, 5.5, 8.5], yaw: 1, elev: 0.6, zoom: 1 },
    measurement: {
      derive: "clearance",
      clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
    },
    omissions: [],
  });
  if (pin.measurement.verdict !== "full-blocked") throw Error(`pin: ${JSON.stringify(pin)}`);
  const point = (await post(host, "/pe/history", { kind: "captured", document: DOC })).id as string;

  const fork = (name: string, pins: string[] = []) =>
    post(host, "/pe/alternatives", { document: DOC, point, name, pins });
  const a = await fork("A");
  const b = await fork("B", [pin.id]);
  const baseOf = (route: string) =>
    a.docs.find((d: { key: { route: string } }) => d.key.route === route).doc;
  const [fansBase, ductsBase] = [baseOf("fans"), baseOf("duct-systems")];
  const revised = {
    A: await post(host, `/pe/alternatives/${a.alternativeId}/work`, {
      expectedRevision: 0,
      work: [
        {
          key: bindWork("fans", DOC),
          doc: {
            ...fansBase,
            equipmentFlows: { [FAN]: valued(fansBase.equipmentFlows[FAN], 650) },
          },
        },
        { key: bindWork(SPACE_PROPOSALS_ROUTE, DOC), doc: { edits: [PIPE] } },
      ],
    }),
    B: await post(host, `/pe/alternatives/${b.alternativeId}/work`, {
      expectedRevision: 0,
      work: [
        {
          key: bindWork("duct-systems", DOC),
          doc: { ...ductsBase, velocitySupplyFpm: valued(ductsBase.velocitySupplyFpm, 900) },
        },
      ],
    }),
  };
  // Today: live Work moved on after the point.
  await apply("fans", ["equipmentFlows", FAN, "edit"], { value: 999 }, 1);
  await host.close();

  // ── 2. Host down: the beam sync, an identical one, and one whose capture was missed ──
  const s2 = spool(spoolRoot, {
    at: at(20),
    after: basis(10, DOC),
    digest: digestOf(AFTER, 10, DOC),
  });
  const s3 = spool(spoolRoot, {
    at: at(15),
    after: basis(11, DOC),
    digest: digestOf(AFTER, 11, DOC),
  });
  const s4 = spool(spoolRoot, {
    at: at(10),
    after: basis(12, DOC),
    capture: { id: "", outcome: "failed", reason: MISSED, schema: "pe.sync-capture/1" },
  });
  const s4capture = join(spoolRoot, `${s4}.capture.json`);
  writeFileSync(s4capture, readFileSync(s4capture, "utf8").replace('"id":""', `"id":"${s4}"`));
  host = await boot();
  await imported();
  // Revit captures the synchronized world at the beam sync's own basis.
  const obs10 = await observe(host, 10, AFTER, beam.elementId);
  await host.close();
  // A Fans tab the person left open on this document: with Revit closed, a Place can only be
  // reopened, never opened (a closed document's key is not on the roster).
  const place = randomUUID();
  updateKvJson(
    resolveDesktopHostConfig().stateTree(),
    "shell",
    "places",
    z.looseObject({ places: z.array(z.unknown()) }),
    (stored = { format: 2, places: [], lineage: {}, lineageThrough: {}, saveAs: [] }) => ({
      ...stored,
      places: [
        ...stored.places,
        { id: place, route: "fans", document: DOC, work: null, fields: {}, at: at(0) },
      ],
    }),
  );
  process.stdout.write(
    `${JSON.stringify({
      stateDir: desktopRoot,
      document: DOC,
      fan: FAN,
      place,
      point,
      pin: { id: pin.id, subject: pin.subject, verdict: pin.measurement.verdict, scene: pin.scene },
      alternatives: {
        A: { id: a.alternativeId, revision: revised.A.revision as number },
        B: { id: b.alternativeId, revision: revised.B.revision as number },
      },
      syncs: { s1, s2, s3, s4 },
      observations: { obs9, obs10 },
      crossing: CROSSING,
      obstruction: duct.uniqueId,
      beam: beam.uniqueId,
      pipe: PIPE.id,
      missed: MISSED,
    })}\n`,
  );
} finally {
  await host.close().catch(() => undefined);
  retireContext(human);
}
