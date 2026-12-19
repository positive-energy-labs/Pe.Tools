/**
 * J9 · the host's public `rehearsal.run` answer (`RehearsalAnswer`): created elements are re-spelled
 * at typed positions only, and the catalog row publishes a schema that answer satisfies.
 *
 * Pure: the answer is the native outcome as ingest spells it, once, before anything is stored. The door, store and runner proofs are
 * `j9-rehearsal-outcomes.test.ts` here and `apps/host/tests/j9-rehearsal.test.ts`.
 */
import { generatedJsonSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { builtinLocalCatalog } from "@pe/host-contracts/operation-types";
import { expect, test } from "vite-plus/test";
import { decodeRehearsalOutcome, trialIdentity } from "../src/rehearsal/index.ts";
import type { RehearsalOutcome } from "../src/rehearsal/outcome.ts";
import { notReality, spelledOutcome } from "../src/rehearsal/trial.ts";
import { rehearsalOutcome } from "./j9-fixtures.ts";

const RUN = "0f3c8a52-6c41-4d8e-9f0b-7a2e1c5d9b10";
/** The answer the run row keeps: the outcome spelled once, as ingest stores it. */
const spelled = (outcome: RehearsalOutcome) => spelledOutcome(outcome).answer;
/** Created inside the trial; Revit reports its ElementId beside it (`createdElementIds`). */
const CREATED_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
const CREATED = 900001;
/** A 64-bit ElementId (Revit 2024+): nine hex digits in a UniqueId's suffix. */
const CREATED_64 = 4294967297;
const CREATED_64_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-100000001";
/** Created by the heal itself, named only by ElementId. */
const HEALED = 900002;
const REAL = 11620957;
const REAL_UNIT = 9668311;

const system = (id: number) => ({
  id,
  name: "EX 1",
  classification: "ExhaustAir",
  isWellConnected: true,
  baseEquipmentId: REAL_UNIT,
  baseEquipmentConnector: 1,
  criticalPathLossInWg: 0.1,
  // Section numbers, not ElementIds: one equal to a created ElementId still answers as a number.
  criticalPath: [1, CREATED],
  sections: [
    { number: CREATED, flowCfm: 444, totalPressureLossInWg: 0.05, elementIds: [REAL, CREATED] },
    { number: 2, flowCfm: 444, totalPressureLossInWg: 0.01, elementIds: [HEALED] },
  ],
});

const outcome = decodeRehearsalOutcome(
  rehearsalOutcome(
    {
      run: RUN,
      recipeSha256: "a".repeat(64),
      alternative: { id: "5b0b4c7e-2f7d-4f43-9a55-3f4b8f7a6c21", revision: 0 },
      documentKey: "doc",
      openingFence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
      createdUniqueIds: [CREATED_DUCT],
      createdElementIds: [CREATED],
    },
    {
      reason: `Joined through ${CREATED_DUCT}.`,
      systems: [system(10163824)],
      restoration: {
        ...rehearsalOutcome({
          run: RUN,
          recipeSha256: "",
          alternative: { id: "5b0b4c7e-2f7d-4f43-9a55-3f4b8f7a6c21", revision: 0 },
          documentKey: "doc",
          openingFence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
          createdUniqueIds: [],
        }).restoration,
        residue: [
          { elementId: CREATED, uniqueId: CREATED_DUCT, kind: "added", detail: CREATED_DUCT },
          { elementId: REAL, uniqueId: null, kind: "modified", detail: "Duct" },
        ],
      },
      ductHeal: {
        previewOnly: true,
        counts: { planned: 1, healed: 1, refused: 0 },
        groups: [
          {
            group: "g11620957",
            outcome: "healed",
            reason: null,
            items: [
              {
                key: "j1",
                kind: "join",
                how: "elbow",
                outcome: "healed",
                reason: null,
                created: [HEALED],
                replaced: [REAL],
                check: `elbow joins ${CREATED_DUCT}`,
              },
            ],
            systemsBefore: [system(10163824)],
            systemsAfter: [system(CREATED)],
          },
        ],
      },
      ductAssignFan: {
        previewOnly: true,
        systemId: 10163824,
        unitId: CREATED,
        outcome: "assigned",
        reason: null,
        connector: CREATED,
        check: null,
        before: system(10163824),
        after: null,
      },
    },
  ),
);

test("rehearsal.run answers created elements at typed positions only", () => {
  expect(outcome.success, outcome.error?.message).toBe(true);
  const answer = spelled(outcome.data!);
  const created = trialIdentity(RUN, CREATED);
  const healed = trialIdentity(RUN, HEALED);
  const duct = trialIdentity(RUN, CREATED_DUCT);
  const respelled = {
    ...system(10163824),
    sections: [
      { ...system(0).sections[0], elementIds: [REAL, created] },
      { ...system(0).sections[1], elementIds: [healed] },
    ],
  };
  expect(answer.createdUniqueIds).toEqual([duct]);
  expect(answer.createdElementIds).toEqual([created]);
  expect(answer.reason).toBe(`Joined through ${duct}.`);
  expect(answer.region).toBeNull();
  expect(answer.systems).toEqual([respelled]);
  expect(answer.restoration.residue).toEqual([
    { elementId: created, uniqueId: duct, kind: "added", detail: duct },
    { elementId: REAL, uniqueId: null, kind: "modified", detail: "Duct" },
  ]);
  const group = answer.ductHeal!.groups[0]!;
  expect(group.items[0]).toMatchObject({
    how: "elbow",
    check: `elbow joins ${duct}`,
    created: [healed],
    replaced: [REAL],
  });
  expect(group.systemsAfter[0]!.id).toBe(created);
  expect(answer.ductAssignFan).toMatchObject({
    systemId: 10163824,
    unitId: created,
    connector: CREATED,
    before: respelled,
  });
  // Section numbers, connector indexes and real ids stay numbers.
  expect(answer.systems[0]!.criticalPath).toEqual([1, CREATED]);
  expect(answer.systems[0]!.sections[0]!.number).toBe(CREATED);
  expect(answer.systems[0]!.baseEquipmentId).toBe(REAL_UNIT);
});

test("the catalog's rehearsal.run row publishes RehearsalAnswer, which the native wire is not", () => {
  const answer = spelled(outcome.data!);
  const row = builtinLocalCatalog.find((r) => r.key === "rehearsal.run")!;
  expect(row).toMatchObject({
    origin: "host-local",
    responseTypeName: "RehearsalAnswer",
    effect: "TransactRead",
    needs: "project-document",
  });
  const published = generatedJsonSchema(JSON.parse(row.responseSchemaJson!));
  expect(published.safeParse(answer).error?.message).toBeUndefined();
  // The native outcome's schema refuses the answer: its ElementIds are integers there.
  expect(nativeResponseSchema("rehearsal.native-run").safeParse(answer).success).toBe(false);
  // A bare id where the answer declares a trial identity is refused by the published schema.
  expect(published.safeParse({ ...answer, createdUniqueIds: [CREATED_DUCT] }).success).toBe(false);
  expect(published.safeParse({ ...answer, region: { token: "t", chunks: [] } }).success).toBe(
    false,
  );
});

/** A native outcome naming created elements however a case needs; absent optionals stay absent. */
const bare = (createdUniqueIds: string[], createdElementIds: number[], over = {}) =>
  decodeRehearsalOutcome(
    rehearsalOutcome(
      {
        run: RUN,
        recipeSha256: "a".repeat(64),
        alternative: { id: "5b0b4c7e-2f7d-4f43-9a55-3f4b8f7a6c21", revision: 0 },
        documentKey: "doc",
        openingFence: { incarnationId: "i", openId: "o", keyEpoch: 1 },
        createdUniqueIds,
        createdElementIds,
      },
      over,
    ),
  ).data!;

test("an ElementId is re-spelled because Revit named it created, never read off a UniqueId", () => {
  // The UniqueId's suffix spells 900001, but Revit created nothing with that ElementId: it stays real.
  const unnamed = spelled(bare([CREATED_DUCT], [], { systems: [system(CREATED)] }));
  expect(unnamed.systems[0]!.id).toBe(CREATED);
  expect(unnamed.systems[0]!.sections[0]!.elementIds).toEqual([REAL, CREATED]);
  // A 64-bit ElementId Revit named created is re-spelled like any other.
  const wide = spelled(
    bare([CREATED_64_DUCT], [CREATED_64], {
      systems: [
        { ...system(10163824), sections: [{ ...system(0).sections[0], elementIds: [CREATED_64] }] },
      ],
    }),
  );
  expect(wide.systems[0]!.sections[0]!.elementIds).toEqual([trialIdentity(RUN, CREATED_64)]);
  expect(wide.createdElementIds).toEqual([trialIdentity(RUN, CREATED_64)]);
});

test("a residue record's own UniqueId decides its ElementId; its text names the UniqueId", () => {
  const residue = {
    elementId: CREATED_64,
    uniqueId: CREATED_64_DUCT,
    kind: "still-present",
    detail: `Element ${CREATED_64_DUCT} created during rehearsal still exists after rollback.`,
  };
  const base = bare([], []).restoration;
  // Not in `createdElementIds`, yet the record names the element by a created UniqueId.
  const answer = spelled(
    bare([CREATED_64_DUCT], [], { restoration: { ...base, residue: [residue] } }),
  );
  const uid = trialIdentity(RUN, CREATED_64_DUCT);
  expect(answer.restoration.residue).toEqual([
    {
      elementId: trialIdentity(RUN, CREATED_64),
      uniqueId: uid,
      kind: "still-present",
      detail: `Element ${uid} created during rehearsal still exists after rollback.`,
    },
  ]);
  // Nowhere a bare id: every mention is inside its trial spelling.
  expect(JSON.stringify(answer).replace(/trial:[^"\s]+/g, "")).not.toContain(String(CREATED_64));
});

test("an answer omits what Revit omitted: no member is present and undefined", () => {
  const answer = spelled(bare([CREATED_DUCT], [CREATED]));
  const undefinedAt: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (value === null || typeof value !== "object") return;
    for (const [key, inner] of Object.entries(value)) {
      if (inner === undefined) undefinedAt.push(`${path}.${key}`);
      walk(inner, `${path}.${key}`);
    }
  };
  walk(answer, "answer");
  expect(undefinedAt).toEqual([]);
  expect(Object.hasOwn(answer, "ductHeal")).toBe(false);
});

test("every free-text field re-spells exact created ElementId tokens; unrelated numbers stay", () => {
  const FITTING = 900002;
  const placementReport = [
    "COMMIT 'supply-branch' (solved 2026-12-17, source=intent): 1 paths",
    `  takeoff 1: tap emitted by conversion (fitting ${FITTING})`,
    "PLACED: 2 elements [Ducts 1, Duct Fittings 1]",
    `IDS: ${CREATED},${FITTING}`,
    `Not ours: 9000011, 90000, ${CREATED}.5, #${CREATED}.`,
    "COMMITTED.",
  ].join("\n");
  const answer = spelled(
    bare([CREATED_DUCT], [CREATED, FITTING], {
      placementReport,
      reason: `Placed ${CREATED} and ${trialIdentity(RUN, FITTING)}.`,
    }),
  );
  const [created, fitting] = [trialIdentity(RUN, CREATED), trialIdentity(RUN, FITTING)];
  expect(answer.placementReport).toBe(
    [
      "COMMIT 'supply-branch' (solved 2026-12-17, source=intent): 1 paths",
      `  takeoff 1: tap emitted by conversion (fitting ${fitting})`,
      "PLACED: 2 elements [Ducts 1, Duct Fittings 1]",
      `IDS: ${created},${fitting}`,
      `Not ours: 9000011, 90000, ${CREATED}.5, #${CREATED}.`,
      "COMMITTED.",
    ].join("\n"),
  );
  // Already in its trial spelling, an identity passes through whole (never spelled twice).
  expect(answer.reason).toBe(`Placed ${created} and ${fitting}.`);
});

test("(K2) the text pass reads free text only: keys, labels and names keep their spelling", () => {
  const PATH_ID = 1234567;
  const documentKey = `file:project:C:\\Projects\\${PATH_ID}\\Tower.rvt`;
  const answer = spelled(
    bare([CREATED_DUCT], [CREATED, PATH_ID], {
      documentKey,
      systems: [{ ...system(10163824), name: `EX ${CREATED}` }],
      placementReport: [
        `duct length ${CREATED} mm`,
        `ENDPOINT to -> #${CREATED} (Duct)`,
        `ids ${CREATED}-${PATH_ID}`,
        `already trial:${RUN}:#${CREATED} and TRIAL:${RUN.toUpperCase()}:${CREATED_DUCT.toUpperCase()}`,
      ].join("\n"),
      ductHeal: {
        previewOnly: true,
        counts: { planned: 1, healed: 1, refused: 0 },
        groups: [
          {
            group: String(PATH_ID),
            outcome: "healed",
            reason: `group joined ${CREATED}`,
            items: [
              {
                key: String(CREATED),
                kind: "join",
                how: "elbow",
                outcome: "healed",
                reason: null,
                created: [],
                replaced: [],
                check: null,
              },
            ],
            systemsBefore: [],
            systemsAfter: [],
          },
        ],
      },
    }),
  );
  // Identity strings, never touched: the document key, Revit's system name, the caller's own keys.
  expect(answer.documentKey).toBe(documentKey);
  expect(answer.systems[0]!.name).toBe(`EX ${CREATED}`);
  expect(answer.ductHeal!.groups[0]!.group).toBe(String(PATH_ID));
  expect(answer.ductHeal!.groups[0]!.items[0]!.key).toBe(String(CREATED));
  // Free text: exact tokens re-spelled; `#`-prefixed and ranged digits are other tokens.
  expect(answer.ductHeal!.groups[0]!.reason).toBe(`group joined ${trialIdentity(RUN, CREATED)}`);
  expect(answer.placementReport!.split("\n")).toEqual([
    `duct length ${trialIdentity(RUN, CREATED)} mm`,
    `ENDPOINT to -> #${CREATED} (Duct)`,
    `ids ${CREATED}-${PATH_ID}`,
    `already trial:${RUN}:#${CREATED} and TRIAL:${RUN.toUpperCase()}:${CREATED_DUCT.toUpperCase()}`,
  ]);
});

test("the private created set is everything the trial made; the answer holds none of it bare", () => {
  const { answer, created } = spelledOutcome(
    bare([CREATED_DUCT], [CREATED], {
      reason: `Placed ${CREATED}.`,
      ductHeal: {
        previewOnly: true,
        counts: { planned: 1, healed: 1, refused: 0 },
        groups: [
          {
            group: "g",
            outcome: "healed",
            reason: null,
            items: [
              {
                key: "j1",
                kind: "join",
                how: "elbow",
                outcome: "healed",
                reason: null,
                created: [HEALED],
                replaced: [],
                check: `joined ${HEALED}`,
              },
            ],
            systemsBefore: [],
            systemsAfter: [],
          },
        ],
      },
    }),
  );
  expect(created).toEqual({ uniqueIds: [CREATED_DUCT], elementIds: [CREATED, HEALED] });
  const outside = JSON.stringify(answer).replace(/trial:[^"\s]+/g, "");
  for (const bareId of [CREATED_DUCT, String(CREATED), String(HEALED)])
    expect(outside).not.toContain(bareId);
});

test("a still-present residue element is created by its kind's own meaning, whatever the lists say", () => {
  const base = bare([], []).restoration;
  // A step created the duct, a later step threw, rollback left it: Revit's lists came back empty.
  const answer = spelled(
    bare([], [], {
      reason: `Rehearsal restoration failed: still-present ${CREATED_DUCT} (${CREATED}).`,
      restoration: {
        ...base,
        rollbackSucceeded: false,
        confirmed: false,
        residue: [
          {
            elementId: CREATED,
            uniqueId: CREATED_DUCT,
            kind: "still-present",
            detail: `Element ${CREATED_DUCT} created during rehearsal still exists after rollback.`,
          },
          { elementId: REAL, uniqueId: null, kind: "modified", detail: `Duct ${REAL}` },
        ],
      },
    }),
  );
  const [uid, id] = [trialIdentity(RUN, CREATED_DUCT), trialIdentity(RUN, CREATED)];
  expect(answer.restoration.residue[0]).toMatchObject({ elementId: id, uniqueId: uid });
  expect(answer.restoration.residue[0]!.detail).toContain(uid);
  expect(answer.restoration.residue[1]).toMatchObject({ elementId: REAL, detail: `Duct ${REAL}` });
  expect(answer.reason).toBe(`Rehearsal restoration failed: still-present ${uid} (${id}).`);
});

/** `text` in each encoding `ScriptPodSourceNormalizer.Text()` reads, keyed by name. */
const encodings = (text: string): Record<string, Uint8Array> => {
  const units = (width: 2 | 4, littleEndian: boolean) =>
    [...text].flatMap((ch) => {
      const code = width === 2 ? ch.charCodeAt(0) : ch.codePointAt(0)!;
      const be =
        width === 2
          ? [code >> 8, code & 0xff]
          : [code >>> 24, (code >>> 16) & 0xff, (code >>> 8) & 0xff, code & 0xff];
      return littleEndian ? be.reverse() : be;
    });
  const utf8 = [...new TextEncoder().encode(text)];
  return {
    "utf-8": Uint8Array.from(utf8),
    "utf-8 bom": Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8]),
    "utf-16le bom": Uint8Array.from([0xff, 0xfe, ...units(2, true)]),
    "utf-16be bom": Uint8Array.from([0xfe, 0xff, ...units(2, false)]),
    "utf-32le bom": Uint8Array.from([0xff, 0xfe, 0, 0, ...units(4, true)]),
    "utf-32be bom": Uint8Array.from([0, 0, 0xfe, 0xff, ...units(4, false)]),
  };
};
/** A Pod script run whose one source file is `bytes`. */
const podRun = (bytes: Uint8Array) => ({
  sourcePath: "run.csx",
  sourceBundle: { files: [{ path: "run.csx", bytesBase64: btoa(String.fromCharCode(...bytes)) }] },
});
const barred = (text: string) =>
  Object.fromEntries(
    Object.entries(encodings(text)).map(([name, bytes]) => [
      name,
      notReality(podRun(bytes))?.problem ?? null,
    ]),
  );

test("the reality bar reads Pod source bytes as Revit does: every byte-order mark, else UTF-8", () => {
  const names = Object.keys(encodings(""));
  expect(barred(`var id = "${trialIdentity(RUN, CREATED_DUCT)}";`)).toEqual(
    Object.fromEntries(names.map((name) => [name, "rehearsal.not-reality"])),
  );
  // The same source naming a real element passes, in every encoding.
  expect(barred(`var id = "${CREATED_DUCT}";`)).toEqual(
    Object.fromEntries(names.map((name) => [name, null])),
  );
});

test("(B1) the reality bar reads a Pod source under any letter case of bytesBase64, in any order", () => {
  const b64 = (text: string) => btoa(text);
  const evil = b64(`var uid = "${trialIdentity(RUN, CREATED_DUCT)}";`);
  const benign = b64('var uid = "real";');
  const file = (entries: [string, string][]) => ({
    sourcePath: "run.csx",
    sourceBundle: { files: [{ path: "run.csx", ...Object.fromEntries(entries) }] },
  });
  // The SDK binder (Newtonsoft) matches `BytesBase64` to `bytesBase64` ignoring case, and keeps the
  // last of two keys that differ only by case: the bar reads every one, so it reads that one.
  const refusedFor = (entries: [string, string][]) => notReality(file(entries))?.problem ?? null;
  expect(refusedFor([["BytesBase64", evil]])).toBe("rehearsal.not-reality");
  expect(refusedFor([["BYTESBASE64", evil]])).toBe("rehearsal.not-reality");
  expect(
    refusedFor([
      ["bytesBase64", benign],
      ["BytesBase64", evil],
    ]),
  ).toBe("rehearsal.not-reality");
  expect(
    refusedFor([
      ["BytesBase64", evil],
      ["bytesBase64", benign],
    ]),
  ).toBe("rehearsal.not-reality");
  // Benign under every case passes; a key that only resembles it is not a Pod source.
  expect(
    refusedFor([
      ["bytesBase64", benign],
      ["BytesBase64", benign],
    ]),
  ).toBeNull();
  expect(refusedFor([["bytesBase64x", evil]])).toBeNull();
});
