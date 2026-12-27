import type { RevitMatrixLoadedFamilies } from "@pe/host-contracts/generated";
import type { familiesViewData } from "@pe/host-contracts/agent/reads/families";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { bootRooms } from "./rooms-house-world.ts";

type Matrix = RevitMatrixLoadedFamilies.Res.Response;
type Request = RevitMatrixLoadedFamilies.Req.Request;
type Snapshot = NonNullable<Matrix["authoredSnapshots"]>[number];
type Issue = Snapshot["issues"][number];

const CATEGORY = "Air Terminals";
export const problem = (code: string, message: string): Issue => ({
  code,
  severity: "Error",
  message,
});
export const isOpen = (name: string) =>
  problem(
    "FamilySnapshotExtractionFailed",
    `'${name}' is open in Revit. Close it there, or release it if Pe holds a temporary copy, then try again.`,
  );

export async function bootFamilies({
  names,
  issues,
  ...options
}: {
  readonly names: readonly string[];
  readonly issues: Map<string, Issue[]>;
  readonly webRoot?: string;
}) {
  const snapshot = (familyName: string, index: number): Snapshot => {
    const found = issues.get(familyName) ?? [];
    const failed = found.some(({ severity }) => severity === "Error");
    return {
      familyId: index + 1,
      familyUniqueId: `uid-${index + 1}`,
      familyName,
      categoryName: CATEGORY,
      versionGuid: null,
      typeNames: failed ? [] : ["Standard"],
      authoredParameters: [],
      issues: found,
      isPartial: failed,
    };
  };
  const catalog = () =>
    names.map((familyName, index) => ({
      familyId: index + 1,
      familyUniqueId: `uid-${index + 1}`,
      familyName,
      categoryName: CATEGORY,
      typeCount: 1,
      placedInstanceCount: 1,
      types: [],
    }));
  const matrix = (input: Request): Matrix => {
    switch (input.phase) {
      case "Check":
        return {
          families: [],
          issues: [],
          relevance: {
            verdict: "Unaffected",
            familyIds: [],
            span: { before: input.since!, after: input.since! },
            reason: null,
          },
        } as Matrix;
      case "Prepare":
        return {
          families: [],
          issues: [],
          authoredSnapshots: [],
          source: {
            families: catalog(),
            revitVersion: "2026",
            version: "saved",
            copyPath: null,
            copyRefusal: null,
          },
        };
      case "Extract":
        return {
          families: [],
          issues: [],
          authoredSnapshots: [snapshot(names[input.familyId! - 1]!, input.familyId! - 1)],
          elapsedMs: 1,
        };
      default:
        return {
          families: (input.snapshots ?? []).map(({ authoredParameters, ...record }) => ({
            ...record,
            typeNames: ["Standard"],
            parameters: authoredParameters,
            placedInstanceCount: 1,
            scheduleNames: [],
          })),
          issues: [],
          page: { totalCount: names.length, returnedCount: names.length, isTruncated: false },
        };
    }
  };
  const world = await bootRooms({
    plans: [{ view: "view-1", level: "Level 1", name: "Level 1", rooms: ["Kitchen"] }],
    ...options,
    native: {
      "revit.catalog.loaded-families": () => ({
        summary: {
          totalFamilies: names.length,
          placedFamilies: names.length,
          unplacedFamilies: 0,
          totalTypes: names.length,
          totalPlacedInstances: names.length,
          truncated: false,
        },
        families: catalog(),
        issues: [],
      }),
      "revit.matrix.loaded-families": matrix,
    },
  });
  await world.stage("families", [
    {
      path: ["scope", "edit"],
      value: {
        value: { categoryNames: [CATEGORY], familyNames: [], placementScope: "AllLoaded" },
      },
    },
  ]);
  return {
    ...world,
    read: async () => {
      const said = await world.act("families.read", {
        work: await world.work("families"),
        readId: randomUUID(),
      });
      if (said.state !== "succeeded") throw Error(said.error);
    },
    outcomes: async () =>
      ((await world.value("families.view")) as z.output<typeof familiesViewData>).outcomes,
  };
}
