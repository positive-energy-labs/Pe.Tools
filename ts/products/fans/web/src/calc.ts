import { routeAddress, subjectCode } from "@pe/host-contracts/agent";
import { NO_SHARED_ROOT } from "@pe/host-contracts/agent/setting-owners";
import type { EnumChoice, SheetSlot } from "@pe/host-contracts/agent/slots";
import { ENGINE_DEFAULT_NO_SHARED_ROOT } from "@pe/ducts-contract/product";
import {
  createFansCalcSlot,
  snapshotOf,
  type FanCellDraws,
  type FansSlotRead,
} from "@pe/fans-contract/slots";
import { fanWriteCells } from "@pe/ducts-domain/staged";
import { suggestKind, suggestRole } from "@pe/ducts-domain/roster";
import { receiptDrift } from "@pe/ducts-domain/calc/inputs";
import { calcSystems } from "@pe/ducts-domain/calc/scoped-snapshot";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import type { DuctSnapshot } from "@pe/ducts-domain/types";

export type { FanCellDraws };

const scopeChoices = (read: FansSlotRead): readonly EnumChoice[] => {
  const snapshot = snapshotOf(read) as DuctSnapshot | null;
  const fan = read?.open?.overview.fan,
    standing = read?.fansWork.writeIntent.edit?.value?.walk;
  const mine = (walk: { unitId: number; portIndex: number }) =>
    !!fan &&
    walk.unitId === fan.unitId &&
    walk.portIndex === (fan as { portIndex?: number }).portIndex;
  return [
    ...(fan && "portIndex" in fan
      ? [
          {
            label: `${fan.mark || `unit ${fan.unitId}`} · ${snapshot ? fanWriteCells(read!.fansWork, snapshot).length : 0} staged`,
            value: { walk: { unitId: fan.unitId, portIndex: fan.portIndex } },
            description: "Write this fan's walk and its staged cells",
          },
        ]
      : []),
    ...(standing && !mine(standing)
      ? [
          {
            label: `unit ${standing.unitId}`,
            value: { walk: standing },
            description: "Another fan's scope, still standing",
          },
        ]
      : []),
    { value: null, label: "None", description: "Clear the write scope" },
  ];
};

const baseSlot = createFansCalcSlot({
  receiptDrift: (snapshot, segment, id) =>
    receiptDrift(snapshot as unknown as DuctSnapshot, segment, id),
  suggestRole: (node) =>
    suggestRole(
      node as unknown as DuctSnapshot["nodes"][number],
      suggestKind(node as unknown as DuctSnapshot["nodes"][number]).kind,
    ),
  rowLabel: (snapshot, id, word) =>
    `${elementLabeler(snapshot as unknown as DuctSnapshot)(id)} · ${word}`,
});

export const fansCalc = {
  ...baseSlot,
  // The design it depends on, read across routes: one line and a link that opens /ducts on it.
  from: (read: FansSlotRead, search) => {
    if (read?.ductSystemsRevision == null) return null;
    const firm = read.calcView.firm;
    const snapshot = snapshotOf(read) as DuctSnapshot | null;
    const systems = snapshot ? calcSystems(snapshot) : [];
    return {
      says: `Priced with the /ducts design, Work r${read.ductSystemsRevision}${
        !firm
          ? ""
          : "refused" in firm
            ? `: ${ENGINE_DEFAULT_NO_SHARED_ROOT}. ${NO_SHARED_ROOT}`
            : !firm.present
              ? " over defaults where no home states a value"
              : ` over firm ${firm.version} · ${firm.path.split(/[\\/]/).at(-1)}`
      }`,
      href: routeAddress("duct-systems").link(
        systems.length
          ? {
              system: {
                kind: "ids",
                ids: systems.map((name) => subjectCode({ keyKind: "system-name", key: name })),
              },
            }
          : {},
        Object.fromEntries(
          ["target", "fixture", "thread"].flatMap((key) =>
            typeof search[key] === "string" ? [[key, search[key]]] : [],
          ),
        ),
      ),
    };
  },
  bindings: {
    ...baseSlot.bindings,
    writeIntent: {
      ...baseSlot.bindings.writeIntent!,
      domain:
        baseSlot.bindings.writeIntent!.domain.kind === "value"
          ? {
              ...baseSlot.bindings.writeIntent!.domain,
              kind: "enum" as const,
              choices: scopeChoices,
            }
          : baseSlot.bindings.writeIntent!.domain,
    },
  },
} as const satisfies SheetSlot;
