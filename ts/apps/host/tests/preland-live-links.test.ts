/**
 * `w5-r25-chadds-ifc-link-breaks-live-reuse`: a linked model's captures stand for now on a real host.
 *
 * Live R25 (SDK `0.1.0-beta.248`): `pe-revit doc list` showed one row with `hosts: []` on Chadds (a
 * loaded IFC link) and on Cleremont (six loaded RVT links). The SDK inventory stream carries
 * top-level documents only, never a loaded link's row, yet live-state took a row's `hosts` field as
 * proof that the roster listed every link: so it attested "no links loaded", every capture that read
 * a link mismatched, and identical asks re-captured, History sealed `basisId: null` and Compare's
 * Live side gapped "with other linked models".
 *
 * Each drive here is a real desktop host (real HTTP, `pe.db`, CAS, the built Release
 * `Pe.Space.Runner`) whose scripted roster speaks exactly as beta.248 does; the links loaded in the
 * host are what Revit answers to `revit.detail.space-status`. Host-only, RVT-linked and IFC-linked
 * models reuse, seal and compare; a link that moves while the host revision stands never lets the
 * older capture stand (`own-cut-astra-live-link`). Nor does a link placement translated, or a second
 * placement of the same link document, while every revision stands; nor a link whose version GUID
 * alone changed; and a loaded row Revit reports without its basis attests nothing
 * (`preland-astra-01` #5).
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { IDENTITY, RUNNER_BINARY, type Aabb } from "./space-fixtures.ts";
import { bootSpaceHost, type RosterState } from "./space-host.ts";
import { DOC, FENCE, hostSource, snapshotOf, stage } from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });

interface Link {
  readonly key: string;
  readonly fence: { incarnationId: string; openId: string; keyEpoch: number };
  readonly revision: number;
  readonly placement: string;
  readonly kind: "RevitLink" | "IfcLink";
  readonly toHost?: number[];
  /** The link document's version GUID (`lv1` when omitted). */
  readonly version?: string;
  /** `false`: Revit reports this loaded placement without the basis a capture needs. */
  readonly basis?: false;
}
const linkFence = (openId: string) => ({ incarnationId: FENCE.incarnationId, openId, keyEpoch: 1 });
/** Cleremont: six loaded RVT links (a site and five cabin types, two placed twice). */
const CLEREMONT: Link[] = ["site", "2bed", "3bed-a", "3bed-b", "3bed-c", "4bed"].map((name, i) => ({
  key: `doc-cleremont-${name}`,
  fence: linkFence(`open-cl-${i}`),
  revision: 1,
  placement: `inst-cl-${i}`,
  kind: "RevitLink",
}));
/** Chadds: one loaded Global IFC link (Revit holds its `.ifc.RVT` cache as a linked document). */
const CHADDS_IFC: Link = {
  key: "doc-chadds-global-ifc",
  fence: linkFence("open-ch-ifc"),
  revision: 1,
  placement: "a3643175-ifc",
  kind: "IfcLink",
};

const linkSource = (link: Link) => ({
  placement: { hostDocumentKey: DOC, linkUniqueId: link.placement },
  documentKey: link.key,
  revision: {
    kind: "observed",
    changeRevision: link.revision,
    version: link.version ?? "lv1",
    opening: link.fence,
    basis: { key: link.key, source: link.key, fence: link.fence, revision: link.revision },
  },
  toHost: link.toHost ?? IDENTITY,
  availability: "loaded",
  openWorksets: "",
});
/** `link` translated by `dx` feet in the host: another placement transform, the same revisions. */
const moved = (link: Link, dx: number): Link => ({
  ...link,
  toHost: [...IDENTITY.slice(0, 12), dx, 0, 0, 1],
});

let clock = 0;
/** One capture of `reach` as Revit reads the model now: host revision 9 and `links` loaded. */
const captureOf = (reach: Aabb, links: ReadonlyArray<Link>) => {
  const snapshot = snapshotOf({
    token: "live-links",
    revision: 9,
    observedAt: new Date(Date.UTC(2026, 11, 18, 9, 0, ++clock)).toISOString(),
    reach,
    sources: [hostSource(9), ...links.map(linkSource)] as never,
    placed: [],
    chunks: [],
  });
  const kinds = ["Host", ...new Set(links.map((l) => l.kind))];
  return {
    snapshot: {
      ...snapshot,
      searchedBoxes: snapshot.searchedBoxes.map((b) => ({
        ...b,
        rules: { ...b.rules, sources: kinds },
      })),
      sources: snapshot.sources.map((s, i) => (i === 0 ? s : { ...s, kind: links[i - 1]!.kind })),
    },
    chunks: [],
  };
};

const probe = {
  kind: "clearance",
  clearance: {
    polyline: [
      [1, 1, 3],
      [1, 1, 6],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0,
  },
};

/** A booted host whose Revit reports host revision 9 and `model.links` loaded, read live. */
async function linkedHost(model: { links: Link[] | null }) {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const roster = (): RosterState => ({ revision: 9, links: model.links });
  const live = await bootSpaceHost({
    stateRoot: join(process.env.PE_TEST_HOME_ROOT!, randomUUID()),
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key !== "revit.detail.space-scene") return null;
      const bounds = (body as { bounds?: Aabb }).bounds!;
      const staged = stage(live.stateDir, captureOf(bounds, model.links ?? []));
      return { evidence: { documentKey: DOC, staging: staged.receipt } };
    },
    roster,
  });
  const ask = async (request: Record<string, unknown>, at?: string) => {
    const [before, reads] = [live.wire.count(), live.wire.linkReads()];
    const res = await live.http(
      "/call",
      { key: "space.query", request },
      human,
      at ? undefined : { document: DOC },
      at ? { "x-pe-history-point": at } : {},
    );
    return {
      ...res.json,
      http: res.status,
      captures: live.wire.count() - before,
      linkReads: live.wire.linkReads() - reads,
    };
  };
  const seal = async () => {
    const res = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
    expect(res.status, res.text).toBe(200);
    return res.json as { id: string };
  };
  const compareLive = async (point: string) => {
    const res = await live.http(
      "/call",
      {
        key: "decision.compare",
        request: {
          document: DOC,
          left: { kind: "point", pointId: point },
          right: { kind: "live", document: DOC },
          question: probe,
        },
      },
      human,
    );
    expect(res.status, res.text).toBe(200);
    return res.json;
  };
  return { live, ask, seal, compareLive };
}

const verdict = (r: any) => [r.http, r.status, r.answer?.verdict ?? r.gap?.kind];

for (const [name, links] of [
  ["host-only", []],
  ["Cleremont: six loaded RVT links", CLEREMONT],
  ["Chadds: a loaded Global IFC link", [CHADDS_IFC]],
] as const) {
  test(`w5-r25-chadds-ifc-link-breaks-live-reuse · ${name}: the same ask reuses its capture, History saves it and Compare's Live side answers`, async () => {
    const h = await linkedHost({ links: [...links] });
    try {
      const first = await h.ask({ documentKey: DOC, question: probe });
      expect([...verdict(first), first.captures]).toEqual([200, "answered", "full-clear", 1]);
      const linkRevisions = first.provenance.sources
        .filter((s: any) => s.placement.linkUniqueId)
        .map((s: any) => [s.basis.key, s.basis.revision]);
      expect(linkRevisions).toEqual(links.map((l) => [l.key, l.revision]));

      // Revit still has exactly those links loaded: one link read, no capture.
      const again = await h.ask({ documentKey: DOC, question: probe });
      expect([...verdict(again), again.captures, again.linkReads]).toEqual([
        200,
        "answered",
        "full-clear",
        0,
        1,
      ]);
      expect(again.provenance.observationIds).toEqual(first.provenance.observationIds);

      // History seals that model state and returns the live answer saved.
      const point = await h.seal();
      const saved = await h.ask({ documentKey: DOC, question: probe, intent: "saved" }, point.id);
      expect([...verdict(saved), saved.selection?.intent, saved.captures]).toEqual([
        200,
        "answered",
        "full-clear",
        "saved",
        0,
      ]);

      // Compare's Live side is the same model state: answered, never "with other linked models".
      const cmp = await h.compareLive(point.id);
      expect(cmp.left.side.basisId, "the point attests its model state").toEqual(
        expect.stringMatching(/^[0-9a-f]{64}$/),
      );
      expect(cmp.right.side.label).toBe("Live");
      expect(cmp.right.side.gaps).toEqual([]);
      expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
      expect(cmp.right.spatialAnswer.status).toBe("answered");
      expect(cmp.right.spatialAnswer.provenance.observationIds).toEqual(
        first.provenance.observationIds,
      );
    } finally {
      await h.live.close();
    }
  }, 120_000);
}

test("own-cut-astra-live-link · IFC: the link moves while the host revision stands, so the older capture never stands", async () => {
  const model = { links: [CHADDS_IFC] as Link[] | null };
  const h = await linkedHost(model);
  try {
    const first = await h.ask({ documentKey: DOC, question: probe });
    expect([...verdict(first), first.captures]).toEqual([200, "answered", "full-clear", 1]);
    const before = (await h.compareLive((await h.seal()).id)).left.side.basisId;
    expect(before).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));

    // Revit re-admits the IFC link at a new revision and opening; the host's roster row is unchanged.
    model.links = [{ ...CHADDS_IFC, revision: 2, fence: linkFence("open-ch-ifc-2") }];
    const again = await h.ask({ documentKey: DOC, question: probe });
    expect([...verdict(again), again.captures]).toEqual([200, "answered", "full-clear", 1]);
    expect(again.provenance.observationIds).not.toEqual(first.provenance.observationIds);
    expect(
      again.provenance.sources.find((s: any) => s.placement.linkUniqueId)?.basis.revision,
    ).toBe(2);

    // A seal now names the new state; Compare's Live side answers from the new capture alone.
    const cmp = await h.compareLive((await h.seal()).id);
    expect(cmp.left.side.basisId).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(cmp.left.side.basisId).not.toBe(before);
    expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
    expect(cmp.right.spatialAnswer.provenance.observationIds).toEqual(
      again.provenance.observationIds,
    );

    // Revit can no longer report its links: no capture stands for now, and Compare says why.
    model.links = null;
    const unread = await h.ask({ documentKey: DOC, question: probe });
    expect(unread.captures).toBeGreaterThan(0);
    const gapped = await h.compareLive((await h.seal()).id);
    expect(gapped.left.side.basisId, "a point sealed blind attests no model state").toBeNull();
    expect(gapped.right.side.gaps).toEqual([
      {
        subject: "Space evidence",
        reason: expect.stringMatching(/Revit could not report the links loaded/),
      },
    ]);
  } finally {
    await h.live.close();
  }
}, 120_000);

/** A first ask captures; the same ask then reuses it while Revit reads the same sources. */
async function capturedAndReused(h: Awaited<ReturnType<typeof linkedHost>>) {
  const first = await h.ask({ documentKey: DOC, question: probe });
  expect([...verdict(first), first.captures]).toEqual([200, "answered", "full-clear", 1]);
  const again = await h.ask({ documentKey: DOC, question: probe });
  expect([...verdict(again), again.captures]).toEqual([200, "answered", "full-clear", 0]);
  const basisId = (await h.compareLive((await h.seal()).id)).left.side.basisId;
  expect(basisId).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));
  return { first, basisId };
}

test("preland-astra-01 #5 · a link translated while host and link revisions stand never lets the older capture stand", async () => {
  const model = { links: [CHADDS_IFC] as Link[] | null };
  const h = await linkedHost(model);
  try {
    const { first, basisId } = await capturedAndReused(h);
    // Revit moves the IFC link 12 ft: no document revision changes, only its placement transform.
    model.links = [moved(CHADDS_IFC, 12)];
    const again = await h.ask({ documentKey: DOC, question: probe });
    expect([...verdict(again), again.captures], "the moved link is re-read").toEqual([
      200,
      "answered",
      "full-clear",
      1,
    ]);
    expect(again.provenance.observationIds).not.toEqual(first.provenance.observationIds);
    const cmp = await h.compareLive((await h.seal()).id);
    expect(cmp.left.side.basisId, "the seal names the moved state").not.toBe(basisId);
    expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
  } finally {
    await h.live.close();
  }
}, 120_000);

test("preland-astra-01 #5 · a second placement of the same link document never lets the one-placement capture stand", async () => {
  const model = { links: [CHADDS_IFC] as Link[] | null };
  const h = await linkedHost(model);
  try {
    const { first, basisId } = await capturedAndReused(h);
    // The same IFC document is placed again (a new instance, same document, revision and opening).
    model.links = [CHADDS_IFC, { ...moved(CHADDS_IFC, 40), placement: "a3643175-ifc-2" }];
    const again = await h.ask({ documentKey: DOC, question: probe });
    expect([...verdict(again), again.captures], "the second placement is read").toEqual([
      200,
      "answered",
      "full-clear",
      1,
    ]);
    expect(again.provenance.observationIds).not.toEqual(first.provenance.observationIds);
    expect(
      again.provenance.sources.filter((s: any) => s.placement.linkUniqueId).length,
      "both placements are recorded",
    ).toBe(2);
    const cmp = await h.compareLive((await h.seal()).id);
    expect(cmp.left.side.basisId).not.toBe(basisId);
    expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
  } finally {
    await h.live.close();
  }
}, 120_000);

test("preland-astra-01 #5 · a link whose version alone changes, every change count held, never lets the older capture stand", async () => {
  const at = (version: string): Link => ({ ...CHADDS_IFC, version });
  const model = { links: [at("10000000-0000-4000-8000-000000000001")] as Link[] | null };
  const h = await linkedHost(model);
  try {
    const { first, basisId } = await capturedAndReused(h);
    // Host and link stay at their revisions and openings; only the link's document version moves.
    model.links = [at("10000000-0000-4000-8000-000000000002")];
    const again = await h.ask({ documentKey: DOC, question: probe });
    expect([...verdict(again), again.captures], "the re-versioned link is re-read").toEqual([
      200,
      "answered",
      "full-clear",
      1,
    ]);
    expect(again.provenance.observationIds).not.toEqual(first.provenance.observationIds);
    const cmp = await h.compareLive((await h.seal()).id);
    expect(cmp.left.side.basisId, "the seal names the re-versioned state").not.toBe(basisId);
    expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
  } finally {
    await h.live.close();
  }
}, 120_000);

test("preland-astra-01 #5 · a loaded link Revit reports without its basis attests no capture", async () => {
  const model = { links: [CHADDS_IFC] as Link[] | null };
  const h = await linkedHost(model);
  try {
    await capturedAndReused(h);
    // Revit reads the link loaded but cannot say at which basis: the reading is incomplete.
    model.links = [{ ...CHADDS_IFC, basis: false }];
    const blind = await h.ask({ documentKey: DOC, question: probe });
    expect(blind.captures, "no older capture stands for an incomplete reading").toBeGreaterThan(0);
    const cmp = await h.compareLive((await h.seal()).id);
    expect(
      cmp.left.side.basisId,
      "a point sealed over an incomplete reading attests nothing",
    ).toBeNull();
    expect(cmp.right.side.gaps).toEqual([
      {
        subject: "Space evidence",
        reason: expect.stringMatching(/Revit could not report the links loaded/),
      },
    ]);
  } finally {
    await h.live.close();
  }
}, 120_000);
