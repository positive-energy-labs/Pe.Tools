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
import { rehearsalOutcome } from "./j9-fixtures.ts";

const RUN = "0f3c8a52-6c41-4d8e-9f0b-7a2e1c5d9b10";
/** Created inside the trial: the UniqueId ends in its ElementId (900001 = 0xdbba1). */
const CREATED_DUCT = "6f1d2c3b-aaaa-4bbb-8ccc-0123456789ab-000dbba1";
const CREATED = 900001;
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
  expect(nativeResponseSchema("rehearsal.run").safeParse(answer).success).toBe(false);
  // A bare id where the answer declares a trial identity is refused by the published schema.
  expect(published.safeParse({ ...answer, createdUniqueIds: [CREATED_DUCT] }).success).toBe(false);
  expect(published.safeParse({ ...answer, region: { token: "t", chunks: [] } }).success).toBe(
    false,
  );
});
