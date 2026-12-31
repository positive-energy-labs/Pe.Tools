import { bindWork } from "@pe/host-contracts/agent";
import type { RevitApplyParameterLinks, TakeoffsPartition } from "@pe/host-contracts/generated";
import { expect, test } from "vite-plus/test";
import { DOC_KEY, jsonReply } from "./action-host.ts";
import { bootFans, fanWorld } from "./fans-put-back-world.ts";

const VIEW = "plan-1";
const REGIONS = [
  { elementId: 11, uniqueId: "region-north" },
  { elementId: 12, uniqueId: "region-south" },
];
const PARTITIONED: TakeoffsPartition.Res.Response = {
  levelName: "Level 1",
  elevation: 0,
  created: 0,
  held: 0,
  rebound: 0,
  orphaned: 0,
  promotion: { accepted: 0, held: 0, strict: false },
  domainSqft: 0,
  excludedSqft: 0,
  voidSqft: 0,
  totalSqft: 0,
  enclosureSource: "",
  failures: [],
  rooms: [],
  residues: [],
  regions: [],
};
const EMPTY_LINKS = {
  profile: null,
  evaluation: null,
  status: {
    hasStoredProfile: false,
    updaterRegistered: false,
    activeDefinitionCount: 0,
    activeAssignmentCount: 0,
  },
  profileChanged: false,
  appliedWriteCount: 0,
};

interface Covered {
  readonly product: string;
  readonly path: readonly string[];
  readonly preview: string;
  readonly write: string;
  readonly typed: unknown;
  readonly proposed: unknown;
  readonly native: Readonly<Record<string, (body: any) => unknown>>;
  readonly sends: string;
  readonly pick: (body: any) => unknown;
}

const zone = (index: number, zoneName: string) => ({
  zoneRegion: REGIONS[index]!.elementId,
  zoneUniqueId: REGIONS[index]!.uniqueId,
  zoneName,
  view: VIEW,
});
const partition: Covered = {
  product: "takeoffs",
  path: ["writeIntent", "takeoffs.partition", "edit"],
  preview: "takeoffs.partition.preview",
  write: "takeoffs.partition",
  typed: zone(0, "North"),
  proposed: zone(1, "South"),
  native: {
    "takeoffs.record-replacements": () => ({ regions: null, registry: null }),
    "takeoffs.candidates": () => ({ regions: REGIONS }),
    "takeoffs.partition": () => PARTITIONED,
  },
  sends: "takeoffs.partition",
  pick: ({ zoneRegion, zoneUniqueId, zoneName }) => ({ zoneRegion, zoneUniqueId, zoneName }),
};

const link = (target: string) => ({
  sourceCategoryId: -2001140,
  sourceParameter: { name: "Load" },
  sourceScope: "instance",
  relationship: "sameElement",
  targetParameter: { name: target },
  reducer: "first",
});
const links: Covered = {
  product: "parameter-links",
  path: ["definitions", "load", "edit"],
  preview: "parameter-links.apply.plan",
  write: "parameter-links.apply",
  typed: link("Typed target"),
  proposed: link("Pea's target"),
  native: {
    "revit.detail.parameter-links": () => EMPTY_LINKS,
    "revit.apply.parameter-links": ({ profile }) => ({ ...EMPTY_LINKS, profile }),
  },
  sends: "revit.apply.parameter-links",
  pick: ({ profile }: RevitApplyParameterLinks.Req.Request) =>
    profile!.definitions.map(({ id, targetParameter }) => ({ id, target: targetParameter.name })),
};

async function write(
  { product, path, preview, write, typed, proposed, native, sends, pick }: Covered,
  covered: boolean,
) {
  const world = fanWorld();
  const sent: unknown[] = [];
  const host = await bootFans({
    ...world,
    exchange: (session, request) => {
      const { requestId, key, body, target } = JSON.parse(request.body || "{}");
      if (key === sends) sent.push(pick(body));
      return native[key]
        ? jsonReply({
            requestId,
            key,
            verdict: "ok",
            touched: { kind: "none" },
            ranOn: target,
            result: native[key](body),
          })
        : world.exchange(session, request);
    },
  });
  try {
    await host.stage("Type a value", [{ path, value: { value: typed } }], product);
    if (covered) {
      const staged = await host.peaStages(
        "Propose another",
        [{ path, value: { value: proposed } }],
        product,
      );
      expect(staged.status, staged.text).toBe(200);
    }
    const act = async (key: string, extra: object = {}) => {
      const { revision } = await host.work(product);
      const { id, state, error, suggestionsWaiting } = await host.act(key, {
        work: { key: bindWork(product, DOC_KEY), revision },
        ...extra,
      });
      return { id, state, error, suggestionsWaiting };
    };
    const slot = async () =>
      path.slice(0, -1).reduce((at: any, name) => at?.[name], await host.doc(product));
    const before = await slot();
    const planned = await act(preview);
    const wrote = await act(write, planned.state === "succeeded" ? { previewRef: planned.id } : {});
    const firstSent = [...sent];
    const afterRefusal = await slot();
    let afterReject: {
      preview: Awaited<ReturnType<typeof act>>;
      write: Awaited<ReturnType<typeof act>>;
    } | null = null;
    if (covered) {
      await host.stage("Keep typed value", [{ path, value: { value: typed } }], product);
      const nextPreview = await act(preview);
      const nextWrite = await act(
        write,
        nextPreview.state === "succeeded" ? { previewRef: nextPreview.id } : {},
      );
      afterReject = { preview: nextPreview, write: nextWrite };
    }
    return {
      firstSent,
      sent,
      preview: planned,
      write: wrote,
      afterReject,
      cell: before,
      afterRefusal,
    };
  } finally {
    await host.close();
  }
}

async function sendsOnlyTyped(command: Covered) {
  const typed = await write(command, false);
  const covered = await write(command, true);
  const shown = JSON.stringify({ typed, covered }, null, 2);
  expect(typed.sent, shown).toHaveLength(1);
  expect(covered.cell, shown).toMatchObject({
    edit: { value: command.typed, by: "human" },
    suggestion: { value: command.proposed, by: "pea" },
  });
  expect(covered.preview, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.firstSent, shown).toEqual(typed.sent);
  expect(covered.afterRefusal, shown).toMatchObject({
    edit: { value: command.typed, by: "human" },
    suggestion: { value: command.proposed, by: "pea" },
  });
  expect(covered.afterReject?.write, shown).toMatchObject({ state: "succeeded" });
  expect(covered.afterReject?.write.suggestionsWaiting).toBeUndefined();
}

test.each([
  ["a zone", partition, { zoneRegion: 11, zoneUniqueId: "region-north", zoneName: "North" }],
  ["a parameter link", links, [{ id: "load", target: "Typed target" }]],
] as const)("%s a person typed alone is what the Write sends", async (_name, command, value) => {
  const typed = await write(command, false);
  expect(typed.sent, JSON.stringify(typed, null, 2)).toEqual([value]);
});

test("takeoffs.partition writes the person's zone while Pea's unreviewed zone waits, leaves Pea's suggestion waiting, and clears it once retyped", () =>
  sendsOnlyTyped(partition));

test("parameter-links.apply writes the person's definition while Pea's unreviewed definition waits, leaves Pea's suggestion waiting, and clears it once retyped", () =>
  sendsOnlyTyped(links));
