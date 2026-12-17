/**
 * J9 · the host's public `rehearsal.run` answer (`RehearsalAnswer`): created elements are re-spelled
 * at typed positions only, and the catalog row publishes a schema that answer satisfies.
 *
 * Pure: the answer is a function of the kept native outcome. The door, store and runner proofs are
 * `j9-rehearsal-outcomes.test.ts` here and `apps/host/tests/j9-rehearsal.test.ts`.
 */
import { generatedJsonSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { builtinLocalCatalog } from "@pe/host-contracts/operation-types";
import { expect, test } from "vite-plus/test";
import { decodeRehearsalOutcome, rehearsalAnswer, trialIdentity } from "../src/rehearsal/index.ts";
import { notReality } from "../src/rehearsal/trial.ts";
import { rehearsalOutcome } from "./j9-fixtures.ts";

const RUN = "0f3c8a52-6c41-4d8e-9f0b-7a2e1c5d9b10";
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
                how: `elbow ${CREATED_DUCT}`,
                outcome: "healed",
                reason: null,
                created: [HEALED],
                replaced: [REAL],
                check: null,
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
  const answer = rehearsalAnswer(RUN, outcome.data!);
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
    how: `elbow ${duct}`,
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
  const answer = rehearsalAnswer(RUN, outcome.data!);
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
  const unnamed = rehearsalAnswer(RUN, bare([CREATED_DUCT], [], { systems: [system(CREATED)] }));
  expect(unnamed.systems[0]!.id).toBe(CREATED);
  expect(unnamed.systems[0]!.sections[0]!.elementIds).toEqual([REAL, CREATED]);
  // A 64-bit ElementId Revit named created is re-spelled like any other.
  const wide = rehearsalAnswer(
    RUN,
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
  const answer = rehearsalAnswer(
    RUN,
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
  const answer = rehearsalAnswer(RUN, bare([CREATED_DUCT], [CREATED]));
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
  const answer = rehearsalAnswer(
    RUN,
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

test("a still-present residue element is created by its kind's own meaning, whatever the lists say", () => {
  const base = bare([], []).restoration;
  // A step created the duct, a later step threw, rollback left it: Revit's lists came back empty.
  const answer = rehearsalAnswer(
    RUN,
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
