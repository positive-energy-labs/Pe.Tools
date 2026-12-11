import { Fragment, useState } from "react";
import { DUCT_AIR_TYPES, type DuctAirType } from "@pe/ducts-contract/system-work";
import { Input, OutcomeLine } from "@pe/ui/write";
import { coloursOf } from "@pe/ducts-web/colours";
import type { LossesWork } from "@pe/ducts-web/work";
import { cellPatches } from "@pe/host-contracts/agent";
const AIR_WORDS: Record<DuctAirType, string> = {
  supply: "Supply air",
  return: "Return air",
  exhaust: "Exhaust air",
  fresh: "Fresh / outdoor air",
  unknown: "Unknown / mixed",
};

/** This ducts-owned palette never reaches Revit. */
export function SystemColours({ work }: { work: LossesWork }) {
  const colours = coloursOf(work.doc);
  const cell = work.doc?.systemColours ?? {};
  const [refusal, setRefusal] = useState<string | null>(null);
  const change = async (type: DuctAirType, ink: string) => {
    try {
      const result = await work.write(
        cellPatches([], "systemColours", cell, {
          kind: "set",
          rung: { value: { ...colours, [type]: ink } },
        }),
      );
      setRefusal(result?.message ?? null);
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <section
      className="flex flex-col gap-1 border-t border-line pt-2 text-small"
      aria-label="System colours"
      data-system-colours=""
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3>System colours</h3>
        <span className="text-ink-2">{cell.edit ? "yours" : "unproven defaults"}</span>
      </div>
      <div className="grid grid-cols-2 items-baseline gap-x-3 gap-y-1">
        {DUCT_AIR_TYPES.map((type) => (
          <Fragment key={type}>
            <label className="text-ink-2" htmlFor={`duct-colour-${type}`}>
              {AIR_WORDS[type]}
            </label>
            <span className="flex items-center gap-2">
              <span className="w-16 shrink-0">
                <Input
                  type="color"
                  id={`duct-colour-${type}`}
                  aria-label={`${AIR_WORDS[type]} colour`}
                  value={colours[type]}
                  onChange={(e) => void change(type, e.currentTarget.value)}
                />
              </span>
              <span className="font-mono">{colours[type]}</span>
            </span>
          </Fragment>
        ))}
      </div>
      {refusal && <OutcomeLine kind="refused" text={refusal} />}
    </section>
  );
}
