import { useMention } from "@pe/web-kernel/attention";
import { useElementIndex } from "@pe/web-kernel/element-index";
import { observedElements, useNativeObservation } from "@pe/web-kernel/revit/observation";
import { hint, revit } from "./words.tsx";
import { runsOf, type Row } from "@pe/ducts-domain/calc-runs";

import type { Priced } from "./priced.ts";

import { fmt, fmtFt } from "./bar.tsx";

interface RunPart {
  id: number;
  kind: Row["kind"];
  eqFt: number | null;
  dp: number | null;
  stated: boolean;
  desc: string;
}

export interface RunData {
  ductId: number;
  terminal: number | null;
  lengthFt: number;
  rate: number | null;
  frictionDp: number | null;
  roughnessFt: number | null;
  roughness: string | null;
  size: string | null;
  additionalDp: number;
  parts: RunPart[];
}

export function runOf(priced: Priced, selected: number): RunData | null {
  for (const { rows, terminal } of runsOf(priced.calcs)) {
    const at = rows.findIndex((r) => r.id === selected);
    if (at < 0) continue;
    let anchor = at;
    while (anchor >= 0 && rows[anchor]!.kind !== "friction") anchor--;
    if (anchor < 0) continue;
    const ductId = rows[anchor]!.id;
    const own = rows.filter((r) => r.kind === "friction" && r.id === ductId);
    const first = rows.indexOf(own[0]!);
    const parts: RunPart[] = [];
    for (const row of rows.slice(first + 1)) {
      if (row.kind === "friction") {
        if (row.id === ductId) continue;
        break;
      }
      parts.push({
        id: row.id,
        kind: row.kind,
        eqFt: row.eqFt ?? null,
        dp: row.dp,
        stated: row.kind !== "terminal" && row.rule == null && row.error == null,
        desc: row.desc,
      });
    }
    const lengthFt = own.reduce((a, r) => a + (r.lengthFt ?? 0), 0);
    const frictionDp = own.reduce<number | null>(
      (a, r) => (a == null || r.dp == null ? null : a + r.dp),
      0,
    );
    const segment = priced.snapshot.segments.find((s) => s.id === ductId);
    return {
      ductId,
      terminal,
      lengthFt,
      rate:
        lengthFt > 1e-9 && frictionDp != null && frictionDp > 0
          ? (frictionDp / lengthFt) * 100
          : null,
      frictionDp,
      roughnessFt: own[0]!.roughnessFt ?? null,
      roughness: segment?.roughness.provenance ?? null,
      size: segment?.size ?? null,
      additionalDp: parts.filter((p) => p.stated).reduce((a, p) => a + (p.dp ?? 0), 0),
      parts,
    };
  }
  return null;
}

export function RunDetail({
  run,
  designRate,
  nameOf,
}: {
  run: RunData;
  designRate: number;
  nameOf: (id: number) => string;
}) {
  const observation = useNativeObservation();
  const mark = useMention();
  const elements = useElementIndex();
  const over = run.rate != null && run.rate > designRate;
  return (
    <section
      className="max-h-80 shrink-0 overflow-y-auto border-t border-line px-2 py-1.5 text-small"
      {...revit(observedElements(observation, [run.ductId]))}
      data-e-run-detail={run.ductId}
      aria-label="run detail"
      {...mark(elements.keyOf(run.ductId))}
    >
      <dl className="grid gap-x-3" style={{ gridTemplateColumns: "auto 1fr auto" }}>
        <dt className="text-ink-2">length</dt>
        <dd className="font-mono">{run.lengthFt.toFixed(1)} ft</dd>
        <dd />
        <dt className="text-ink-2">design loss/100</dt>
        <dd className="font-mono">{fmt(designRate, 3)} in-wg</dd>
        <dd className="text-ink-mute">settings</dd>
        <dt className="text-ink-2">actual loss/100</dt>
        <dd className="font-mono" data-e-rate={run.rate ?? ""}>
          {run.rate == null ? "—" : `${run.rate.toFixed(3)} in-wg`}
        </dd>
        <dd className="text-ink-mute">{over ? "over the design rate" : ""}</dd>
        <dt className="text-ink-2">roughness</dt>
        <dd className="font-mono">
          {run.roughnessFt == null ? "—" : `${run.roughnessFt.toFixed(4)} ft`}
        </dd>
        <dd className="text-ink-mute">{run.roughness ?? ""}</dd>
        <dt className="text-ink-2">friction loss</dt>
        <dd className="font-mono">{fmt(run.frictionDp, 4)} in-wg</dd>
        <dd />
        <dt className="text-ink-2">additional SP loss</dt>
        <dd className="font-mono" data-e-additional={run.additionalDp}>
          {fmt(run.additionalDp, 4)} in-wg
        </dd>
        <dd className="text-ink-mute">stated drops</dd>
      </dl>
      <ul aria-label="run fittings" data-e-parts="">
        <li className="flex justify-between text-ink-2">
          <span>fittings</span>
          <span>eq ft · SP loss</span>
        </li>
        {run.parts.map((part, i) => (
          <li
            key={`${part.id}:${i}`}
            className="flex min-h-row items-center gap-2"
            {...revit(observedElements(observation, [part.id]))}
            {...hint(part.desc)}
          >
            <span className="min-w-0 flex-1 truncate">{nameOf(part.id)}</span>
            {part.stated && <span className="text-ink-2">stated</span>}
            <span className="font-mono">{`${fmtFt(part.eqFt)} · ${fmt(part.dp, 4)}`}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
