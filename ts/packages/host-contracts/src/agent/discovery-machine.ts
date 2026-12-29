import { z } from "zod";
import { DocumentHoldingsSchema } from "../sdk-contract.ts";
import { documentKeySchema } from "./document-key.ts";
import { holdingsReadingSchema } from "./holdings-reading.ts";
import { machineSchema, machineSessionSchema, type Machine } from "./machine.ts";

const discoveryHoldingsSchema = z.lazy(() =>
  z
    .object({
      key: documentKeySchema.nullable(),
      title: z.string(),
      detail: z.discriminatedUnion("state", [
        z
          .object({
            state: z.literal("available"),
            request: holdingsReadingSchema.omit({ kind: true, cursor: true }),
          })
          .readonly(),
        z.object({ state: z.literal("unavailable"), reason: z.string() }).readonly(),
      ]),
      holdings: z
        .object({
          isWorkshared: z.boolean(),
          isModified: z.boolean(),
          hasUnsavedChanges: z.boolean(),
          hasSavedNotSyncedChanges: z.boolean(),
          isDetached: z.boolean(),
          elementCount: z.number().int().nonnegative(),
          worksetCount: z.number().int().nonnegative(),
        })
        .readonly(),
    })
    .readonly(),
);

export const discoveryMachineSchema = z.lazy(() =>
  machineSchema
    .unwrap()
    .extend({
      revit: machineSchema
        .unwrap()
        .shape.revit.unwrap()
        .extend({
          sessions: z
            .array(
              machineSessionSchema
                .unwrap()
                .extend({
                  holdings: z.array(discoveryHoldingsSchema).readonly().nullable(),
                })
                .readonly(),
            )
            .readonly()
            .nullable(),
        })
        .readonly(),
    })
    .readonly(),
);

type DiscoveryHoldings = z.infer<typeof discoveryHoldingsSchema>;
export type DiscoveryMachine = z.infer<typeof discoveryMachineSchema>;
export type DiscoverySession = NonNullable<DiscoveryMachine["revit"]["sessions"]>[number];

export function discoveryMachine(machine: Machine | DiscoveryMachine): DiscoveryMachine {
  return {
    ...machine,
    revit: {
      ...machine.revit,
      sessions: machine.revit.sessions?.map((session) => boundedSession(session, 65536)) ?? null,
    },
  };
}

function boundedSession(
  session: NonNullable<Machine["revit"]["sessions"]>[number] | DiscoverySession,
  budget: number,
): DiscoverySession {
  try {
    const summary = {
      ...session,
      holdings:
        session.holdings?.map((entry): DiscoveryHoldings => {
          if ("detail" in entry) return entry;
          const doc = DocumentHoldingsSchema.parse(entry);
          const key = documentKeySchema.safeParse(doc.documentKeyId).data ?? null;
          const matched = session.documents?.find((row) => row.key.id === doc.documentKeyId);
          const title = matched?.key.title ?? doc.documentKeyId;
          return {
            key,
            title,
            detail:
              key &&
              session.row.process &&
              session.row.execution?.allowed === true &&
              !session.holdingsLeg.error &&
              !!session.holdingsLeg.observedAtUtc
                ? {
                    state: "available",
                    request: {
                      read: "holdings",
                      section: "elements",
                      key,
                      limit: 50,
                    },
                  }
                : {
                    state: "unavailable",
                    reason:
                      session.holdingsLeg.error ??
                      session.row.execution?.detail ??
                      "Holdings detail has not been observed in an eligible process",
                  },
            holdings: {
              isWorkshared: doc.isWorkshared,
              isModified: doc.isModified,
              hasUnsavedChanges: doc.hasUnsavedChanges,
              hasSavedNotSyncedChanges: doc.hasSavedNotSyncedChanges,
              isDetached: doc.isDetached,
              elementCount: doc.borrowedElementIds.length,
              worksetCount: doc.checkedOutWorksetIds.length,
            },
          };
        }) ?? null,
    };
    if (new TextEncoder().encode(JSON.stringify(summary)).byteLength <= budget) return summary;
  } catch (error) {
    console.warn(
      "ts/packages/host-contracts/src/agent/discovery-machine.ts: fallback after failure",
      error,
    );
  }
  const label = session.row.launchId || `pid ${session.row.process?.pid ?? "unknown"}`;
  const error = `session ${label}: holdings too large or cannot be serialized. Choose another session, or read holdings for one document with a smaller page limit.`;
  return {
    ...session,
    holdings: null,
    holdingsLeg: { ...session.holdingsLeg, error },
  };
}
