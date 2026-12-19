/**
 * Scene seam Slice 1: the six ownership-review counterexamples on the merged Wave 2 host, each a
 * real host (`bootSpaceHost`: real HTTP, `pe.db`, blob store and the built Release
 * `Pe.Space.Runner`) driven by a scripted Revit transport that counts every native exchange.
 *
 * 1. Live links: a capture of an older linked model never answers once a newer one is retained.
 * 2. Analysis subset: later evidence at a point must be the point's own model state, whole.
 * 3. Single capture: adjacent captures of one model state answer together, with no native call.
 * 4. History standing: what a point saves survives a restart, and a live gap withdraws it.
 * 5. Saved replays: intent saved returns the recorded answer or refuses; it never replays.
 * 6. Point without basis: a point sealed with no attested model state answers nothing implicitly.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost, type RosterState } from "./space-host.ts";
import { IDENTITY, type Aabb } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  LINK,
  LINK_FENCE,
  beam,
  hostSource,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const BEAM_BOX: Aabb = { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 };
const box = (minX: number, maxX: number): Aabb => ({
  minX,
  minY: 0,
  minZ: 0,
  maxX,
  maxY: 20,
  maxZ: 14,
});
const overlaps = (a: Aabb, b: Aabb) =>
  a.minX < b.maxX &&
  b.minX < a.maxX &&
  a.minY < b.maxY &&
  b.minY < a.maxY &&
  a.minZ < b.maxZ &&
  b.minZ < a.maxZ;

/** A host-only model: the roster reports no link loaded. */
const HOST_ONLY = { roster: () => ({ revision: 9, links: [] }) };
/** The sources Revit reports: host revision 9 and the link placement (`inst-a`) loaded at
 * `state.link`, or still placed but unloaded (as a capture records it) when null. */
const linkRoster = (state: { link: number | null }) => (): RosterState => ({
  revision: 9,
  links: [
    state.link === null
      ? { key: LINK, fence: LINK_FENCE, revision: 5, unloaded: true }
      : { key: LINK, fence: LINK_FENCE, revision: state.link },
  ],
});
/** The one link placement, at a given link revision, loaded or left unloaded. */
const linkAt = (revision: number, loaded = true) => ({
  placement: { hostDocumentKey: DOC, linkUniqueId: "inst-a" },
  documentKey: LINK,
  revision: loaded
    ? {
        kind: "observed",
        changeRevision: revision,
        version: "lv1",
        opening: LINK_FENCE,
        basis: { key: LINK, source: LINK, fence: LINK_FENCE, revision },
      }
    : { kind: "unavailable", reason: "source-unread" },
  toHost: IDENTITY,
  availability: loaded ? "loaded" : "unloaded",
  openWorksets: "",
});
const beamPlaced = {
  sourceIndex: 1,
  elements: [
    {
      elementId: 501,
      subjectUniqueId: "beam-shared",
      chunkSha256: beam.ref.sha256,
      outcome: "acquired",
      reason: "none",
    },
  ],
};

let clock = 0;
/** One capture of `reach`, the beam placed in the link when asked; Revit's clock always advances. */
const capture = (reach: Aabb, sources: unknown[], withBeam = false) => ({
  snapshot: snapshotOf({
    token: "s1",
    revision: 9,
    observedAt: new Date(Date.UTC(2026, 11, 17, 9, 0, ++clock)).toISOString(),
    reach,
    sources: sources as never,
    placed: withBeam ? [beamPlaced] : [],
    chunks: withBeam ? [beam.ref] : [],
  }),
  chunks: withBeam ? [beam.chunk.bytes] : [],
});

const sweep = (x0: number, x1: number, y = 10, z = 7) => ({
  kind: "clearance",
  clearance: {
    polyline: [
      [x0, y, z],
      [x1, y, z],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0.25,
  },
});
/** Fable's vertical probe through the beam's foot at x+1. */
const probeAt = (x: number) => ({
  kind: "clearance",
  clearance: {
    polyline: [
      [x + 1, 1, 3],
      [x + 1, 1, 6],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0,
  },
});

/**
 * A booted host. `acquire` answers a live acquisition for the engine's bounds; otherwise the next
 * `capture` is what the direct `revit.detail.space-scene` call returns, as the web's first capture.
 */
async function host(
  stateRoot: string,
  options: {
    fence?: typeof FENCE;
    acquire?: (bounds: Aabb) => ReturnType<typeof capture>;
    roster?: () => RosterState;
  } = {},
) {
  let pending: unknown = null;
  const live = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: options.fence ?? FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key !== "revit.detail.space-scene") return null;
      const bounds = (body as { bounds?: Aabb }).bounds;
      if (!bounds || !options.acquire) return pending;
      const staged = stage(live.stateDir, options.acquire(bounds));
      return { evidence: { documentKey: DOC, staging: staged.receipt } };
    },
    roster: options.roster ?? linkRoster({ link: 5 }),
  });
  return {
    live,
    capture: async (files: ReturnType<typeof capture>) => {
      const staged = stage(live.stateDir, files);
      pending = { evidence: { documentKey: DOC, staging: staged.receipt } };
      const res = await live.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [1] } },
        human,
        { document: DOC },
      );
      expect(res.status, res.text).toBe(200);
      return res.json.evidence.observationId as string;
    },
    /** A space.query, live (document only), dated (`basis`/`observationId`) or at a point. */
    ask: async (request: Record<string, unknown>, at?: string) => {
      const before = live.wire.count();
      const res = await live.http(
        "/call",
        { key: "space.query", request },
        human,
        at ? undefined : { document: DOC },
        at ? { "x-pe-history-point": at } : {},
      );
      return { ...res.json, http: res.status, nativeCalls: live.wire.count() - before };
    },
    point: async () => {
      const res = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(res.status, res.text).toBe(200);
      return res.json.id as string;
    },
  };
}
type Host = Awaited<ReturnType<typeof host>>;
const fresh = () => join(process.env.PE_TEST_HOME_ROOT!, randomUUID());
const withHost = async (run: (h: Host) => Promise<void>, options?: Parameters<typeof host>[1]) => {
  const h = await host(fresh(), options);
  try {
    await run(h);
  } finally {
    await h.live.close();
  }
};
const linkRevisionOf = (result: any) =>
  result.provenance?.sources?.find((s: any) => s.placement?.linkUniqueId)?.basis?.revision;
const outcome = (result: any) => [
  result.http,
  result.status,
  result.answer?.verdict ?? result.gap?.kind,
];

test("own-astra-live-links / Fable A: an older link capture never answers after a newer one", async () => {
  let linkRevision = 5;
  await withHost(
    async (h) => {
      const live = (question: unknown) => h.ask({ documentKey: DOC, question });
      const first = await live(probeAt(0));
      expect([...outcome(first), first.nativeCalls, linkRevisionOf(first)]).toEqual([
        200,
        "answered",
        "full-clear",
        1,
        5,
      ]);
      // The link moves to revision 6 and now holds a beam where the first probe stands.
      linkRevision = 6;
      await h.live.rosterChanged();
      const elsewhere = await live(probeAt(100));
      expect([...outcome(elsewhere), linkRevisionOf(elsewhere)]).toEqual([
        200,
        "answered",
        "full-clear",
        6,
      ]);
      // The first probe again: the link-5 capture covers it, but it is no longer the model state.
      const again = await live(probeAt(0));
      expect([...outcome(again), again.nativeCalls, linkRevisionOf(again)]).toEqual([
        200,
        "answered",
        "full-blocked",
        1,
        6,
      ]);
    },
    {
      roster: () => linkRoster({ link: linkRevision })(),
      acquire: (bounds) =>
        capture(
          bounds,
          [hostSource(9), linkAt(linkRevision)],
          linkRevision === 6 && overlaps(bounds, BEAM_BOX),
        ),
    },
  );
});

/**
 * `own-cut-astra-live-link`: host revision 9 stands while the link moves from 5 (clear) to 6 (a beam
 * where the probe stands). Repeating the same question must not reuse the link-5 capture as live, and
 * History must not seal it as `saved`: a capture is reused only while the roster attests the links it
 * was read with (each loaded link's key, opening and revision).
 */
const linkChange = (roster: (revision: number) => RosterState) => {
  let linkRevision = 5;
  return {
    set: (revision: number) => void (linkRevision = revision),
    options: {
      roster: () => roster(linkRevision),
      acquire: (bounds: Aabb) =>
        capture(
          bounds,
          [hostSource(9), linkAt(linkRevision)],
          linkRevision === 6 && overlaps(bounds, BEAM_BOX),
        ),
    },
  };
};
const sealed = async (h: Host) => {
  const res = await h.live.http("/pe/history", { kind: "captured", document: DOC }, human);
  expect(res.status, res.text).toBe(200);
  return res.json as { id: string };
};

test("own-cut-astra-live-link: a roster that reports no link membership never lets a capture stand as live or saved", async () => {
  const link = linkChange(() => ({ revision: 9, links: null }));
  await withHost(async (h) => {
    const live = (question: unknown) => h.ask({ documentKey: DOC, question });
    const first = await live(probeAt(0));
    expect([...outcome(first), first.nativeCalls, linkRevisionOf(first)]).toEqual([
      200,
      "answered",
      "full-clear",
      1,
      5,
    ]);
    // Astra's sequence: the link is now 6 with a beam; nothing the host knows says so.
    link.set(6);
    const again = await live(probeAt(0));
    expect([...outcome(again), again.nativeCalls > 0, linkRevisionOf(again)]).toEqual([
      200,
      "answered",
      "full-blocked",
      true,
      6,
    ]);
    // Sealed with no attested model state: nothing is saved as the point's answer.
    const point = await sealed(h);
    const saved = await h.ask(
      { documentKey: DOC, question: probeAt(0), intent: "saved" },
      point.id,
    );
    expect([saved.http, saved.error?.code ?? saved.status]).toEqual([409, "history.unavailable"]);
  }, link.options);
});

test("own-cut-astra-live-link: the roster's link revision moves, so the link-5 capture is not live and not saved", async () => {
  const link = linkChange((revision) => ({
    revision: 9,
    links: [{ key: LINK, fence: LINK_FENCE, revision }],
  }));
  await withHost(async (h) => {
    const live = (question: unknown) => h.ask({ documentKey: DOC, question });
    const first = await live(probeAt(0));
    expect([...outcome(first), first.nativeCalls, linkRevisionOf(first)]).toEqual([
      200,
      "answered",
      "full-clear",
      1,
      5,
    ]);
    // Control: unchanged and attested, the same question reuses its capture.
    const hit = await live(probeAt(0));
    expect([...outcome(hit), hit.nativeCalls, linkRevisionOf(hit)]).toEqual([
      200,
      "answered",
      "full-clear",
      0,
      5,
    ]);
    // Host revision 9 stands; the roster reports the link at revision 6.
    link.set(6);
    await h.live.rosterChanged();
    const again = await live(probeAt(0));
    expect([...outcome(again), again.nativeCalls > 0, linkRevisionOf(again)]).toEqual([
      200,
      "answered",
      "full-blocked",
      true,
      6,
    ]);
    const point = await sealed(h);
    const saved = await h.ask(
      { documentKey: DOC, question: probeAt(0), intent: "saved" },
      point.id,
    );
    expect([...outcome(saved), saved.selection?.intent, linkRevisionOf(saved)]).toEqual([
      200,
      "answered",
      "full-blocked",
      "saved",
      6,
    ]);
  }, link.options);
});

test("own-astra-analysis-subset: later analysis at a point needs the point's own model state", async () => {
  await withHost(async (h) => {
    await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5)]));
    expect(outcome(await h.ask({ documentKey: DOC, question: sweep(5, 35) }))).toEqual([
      200,
      "answered",
      "full-clear",
    ]);
    const point = await h.point();
    // Same host revision, the link missing: a different model state, never a stand-in.
    const hostOnly = await h.capture(capture(box(0, 40), [hostSource(9)]));
    const subset = await h.ask(
      { documentKey: DOC, observationId: hostOnly, intent: "analysis", question: sweep(10, 30) },
      point,
    );
    expect([...outcome(subset), subset.answer]).toEqual([
      200,
      "gap",
      "incompatible-evidence",
      null,
    ]);
    // Control: a later capture of the very same sources crosses, and says it did.
    const same = await h.capture(capture(box(100, 140), [hostSource(9), linkAt(5)]));
    const later = await h.ask(
      { documentKey: DOC, observationId: same, intent: "analysis", question: sweep(105, 135) },
      point,
    );
    expect([...outcome(later), later.selection]).toEqual([
      200,
      "answered",
      "full-clear",
      { intent: "analysis", point, origin: "observed", alternative: null, laterEvidence: [same] },
    ]);
  });
});

test("own-astra-single-capture / Fable E: adjacent captures of one model state answer together", async () => {
  await withHost(async (h) => {
    const older = await h.capture(capture(box(0, 40), [hostSource(9)]));
    const newer = await h.capture(capture(box(40, 80), [hostSource(9)]));
    const both = [older, newer].toSorted();
    for (const [x0, x1] of [
      [5, 35],
      [45, 75],
      [30, 50],
    ] as const) {
      const dated = await h.ask({ documentKey: DOC, basis: BASIS, question: sweep(x0, x1) });
      expect(
        [...outcome(dated), dated.nativeCalls, dated.provenance.observationIds],
        `x ${x0}..${x1}`,
      ).toEqual([200, "answered", "full-clear", 0, both]);
    }
    const point = await h.point();
    const atPoint = await h.ask({ documentKey: DOC, question: sweep(30, 50) }, point);
    expect([...outcome(atPoint), atPoint.nativeCalls, atPoint.selection.intent]).toEqual([
      200,
      "answered",
      "full-clear",
      0,
      "analysis",
    ]);
    const live = await h.ask({ documentKey: DOC, question: sweep(30, 50) });
    expect([...outcome(live), live.nativeCalls]).toEqual([200, "answered", "full-clear", 0]);
  }, HOST_ONLY);
  // A 0.001 ft strip nobody searched: the same span is outside the retained reach.
  await withHost(async (h) => {
    await h.capture(capture(box(0, 40), [hostSource(9)]));
    await h.capture(capture(box(40.001, 80), [hostSource(9)]));
    const dated = await h.ask({ documentKey: DOC, basis: BASIS, question: sweep(30, 50) });
    expect([...outcome(dated), dated.nativeCalls]).toEqual([200, "gap", "outside-reach", 0]);
  }, HOST_ONLY);
});

for (const restart of [false, true]) {
  test(`own-astra-history-standing / Fable C: a re-asked question seals its new answer (${restart ? "restart" : "no restart"})`, async () => {
    const stateRoot = fresh();
    const state = { link: 5 };
    let h = await host(stateRoot, { roster: linkRoster(state) });
    try {
      const blocked = await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5)], true));
      const ask = (at?: string) => h.ask({ documentKey: DOC, question: probeAt(0) }, at);
      expect(outcome(await ask())).toEqual([200, "answered", "full-blocked"]);
      const p1 = await h.point();
      // The beam is gone in a newer model state (the roster reports the link at 6): the same live
      // question now answers clear.
      state.link = 6;
      await h.live.rosterChanged();
      const clear = await h.capture(capture(box(0, 40), [hostSource(9), linkAt(6)]));
      expect(outcome(await ask())).toEqual([200, "answered", "full-clear"]);
      if (restart) {
        await h.live.close();
        h = await host(stateRoot, { roster: linkRoster(state) });
      }
      const p2 = await h.point();
      const [atP1, atP2] = [await ask(p1), await ask(p2)];
      expect([...outcome(atP1), atP1.selection.intent, atP1.provenance.observationId]).toEqual([
        200,
        "answered",
        "full-blocked",
        "saved",
        blocked,
      ]);
      expect([...outcome(atP2), atP2.selection.intent, atP2.provenance.observationId]).toEqual([
        200,
        "answered",
        "full-clear",
        "saved",
        clear,
      ]);
    } finally {
      await h.live.close();
    }
  });
}

test("own-astra-history-standing / Fable C: a live gap withdraws the saved answer before the next point", async () => {
  const state: { link: number | null } = { link: 5 };
  await withHost(
    async (h) => {
      const ask = (at?: string, extra: object = {}) =>
        h.ask({ documentKey: DOC, question: probeAt(0), ...extra }, at);
      await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5)]));
      expect(outcome(await ask())).toEqual([200, "answered", "full-clear"]);
      const p1 = await h.point();
      // The link is unloaded now (still placed, no document read): the live question can only name that gap.
      state.link = null;
      await h.live.rosterChanged();
      await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5, false)]));
      expect(outcome(await ask())).toEqual([200, "gap", "unloaded-source"]);
      const p2 = await h.point();
      const atP2 = await ask(p2);
      expect([...outcome(atP2), atP2.selection.intent]).toEqual([
        200,
        "gap",
        "unloaded-source",
        "analysis",
      ]);
      const savedAtP2 = await ask(p2, { intent: "saved" });
      expect([savedAtP2.http, savedAtP2.error?.code]).toEqual([409, "history.unavailable"]);
      const atP1 = await ask(p1);
      expect([...outcome(atP1), atP1.selection.intent]).toEqual([
        200,
        "answered",
        "full-clear",
        "saved",
      ]);
    },
    { roster: linkRoster(state) },
  );
});

test("own-astra-saved-replays: intent saved returns the recorded answer or refuses", async () => {
  await withHost(async (h) => {
    const recorded = await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5)]));
    expect(outcome(await h.ask({ documentKey: DOC, question: probeAt(0) }))).toEqual([
      200,
      "answered",
      "full-clear",
    ]);
    // The same model state captured again, now with the beam: same sources, a different answer.
    const other = await h.capture(capture(box(0, 2), [hostSource(9), linkAt(5)], true));
    const point = await h.point();
    const saved = (request: Record<string, unknown>) =>
      h.ask({ intent: "saved", ...request }, point);
    const refusals = [
      // The recorded question, but naming evidence it was not answered from.
      { documentKey: DOC, observationId: other, question: probeAt(0) },
      { observationId: other, question: probeAt(0) },
      // A question never asked before the point, naming only the exact recorded evidence.
      { documentKey: DOC, observationId: recorded, question: probeAt(10) },
      { observationId: recorded, question: probeAt(10) },
    ];
    for (const request of refusals) {
      const refused = await saved(request);
      expect([refused.http, refused.error?.code], JSON.stringify(request)).toEqual([
        409,
        "history.unavailable",
      ]);
    }
    const kept = await saved({ observationId: recorded, question: probeAt(0) });
    expect([...outcome(kept), kept.selection.intent, kept.nativeCalls]).toEqual([
      200,
      "answered",
      "full-clear",
      "saved",
      0,
    ]);
  });
});

test("own-fable-point-no-basis / Fable D: a point in a new opening has no implicit evidence", async () => {
  const stateRoot = fresh();
  let h = await host(stateRoot);
  try {
    const previous = await h.capture(capture(box(0, 40), [hostSource(9), linkAt(5)], true));
    await h.live.close();
    h = await host(stateRoot, { fence: { ...FENCE, openId: "reopened" } });
    const point = await h.point();
    const implicit = await h.ask({ documentKey: DOC, question: probeAt(0) }, point);
    expect([...outcome(implicit), implicit.nativeCalls, implicit.answer]).toEqual([
      200,
      "gap",
      "point-without-basis",
      0,
      null,
    ]);
    // Naming the previous opening's capture is an explicit, labelled analysis.
    const named = await h.ask(
      { documentKey: DOC, observationId: previous, question: probeAt(0) },
      point,
    );
    expect([...outcome(named), named.selection.intent, named.provenance.observationId]).toEqual([
      200,
      "answered",
      "full-blocked",
      "analysis",
      previous,
    ]);
  } finally {
    await h.live.close();
  }
});
