import { z } from "zod";
import { Chip } from "@pe/ui/write";
import {
  clearanceOf,
  crossingHref,
  feet,
  obstructionNames,
  pinOf,
  valueText,
  workName,
  type CompareResult,
  type SideView,
} from "./decision";
import { cellWords, workRows, type WorkRow } from "./cell-words";

type WorkKey = SideView["work"][number]["key"];

const keyOf = (key: WorkKey) => JSON.stringify(key);
const statusWords: Record<WorkRow["status"], string> = {
  same: "same",
  changed: "changed",
  "left-only": "left only",
  "right-only": "right only",
};
const originWords = { observed: "Observed", proposed: "Proposed · unbuilt" } as const;
const standingTone = {
  confirmed: "done",
  cancelled: "caution",
  refused: "alarm",
  incident: "alarm",
} as const;

export function SideHeading({ view, place }: { view: SideView; place: "left" | "right" }) {
  const { side, rehearsals, scheduleReadings } = view;
  const unverified = scheduleReadings.filter((r) => r.state !== "verified");
  return (
    <section
      aria-label={`${place === "left" ? "Left" : "Right"} side`}
      data-compare-side={place}
      className="grid min-w-0 content-start gap-1"
    >
      <h2 className="m-0 font-strong">{side.label}</h2>
      <div className="flex flex-wrap items-baseline gap-1">
        <Chip dashed={side.origin !== "observed"}>{originWords[side.origin]}</Chip>
        {side.rehearsalStanding && (
          <Chip tone={standingTone[side.rehearsalStanding]}>
            Rehearsal {side.rehearsalStanding}
          </Chip>
        )}
        <span className="text-ink-2">
          {side.selection.kind === "live" ? "Read" : "Sealed"}{" "}
          {new Date(side.atMs).toLocaleString()}
        </span>
      </div>
      {side.alternative && (
        <span className="text-ink-2">
          Revision {side.alternative.revision} of {side.alternative.latest} · forked from point{" "}
          {side.alternative.basePointId.slice(0, 8)}
        </span>
      )}
      <span className="text-ink-2">
        Space state{" "}
        {side.basisId ? <span className="font-mono">{side.basisId}</span> : "none attested"}
      </span>
      {rehearsals.map((r) => (
        <span key={r.run} data-compare-rehearsal={r.state}>
          Rehearsal {r.state}
          {r.answering ? " (answers this revision)" : ""}
          {r.reason ? `: ${r.reason}` : ""} · {r.systems.length} systems ·{" "}
          {r.restorationConfirmed ? "restoration confirmed" : "restoration unconfirmed"}
        </span>
      ))}
      {scheduleReadings.length > 0 && (
        <span className="text-ink-2" data-compare-readings={scheduleReadings.length}>
          Schedule readings kept: {scheduleReadings.length - unverified.length} verified
          {unverified.map((r) => ` · ${r.id} ${r.state}`).join("")}
        </span>
      )}
      {side.gaps.map((gap) => (
        <span key={`${gap.subject}:${gap.reason}`} role="status" data-tone="caution">
          Gap · {gap.subject}: {gap.reason}
        </span>
      ))}
    </section>
  );
}

export function WorkTables({ result }: { result: CompareResult }) {
  const keys = new Map<string, WorkKey>();
  for (const w of [...result.left.work, ...result.right.work]) keys.set(keyOf(w.key), w.key);
  if (!keys.size)
    return (
      <p role="status" className="text-ink-2">
        Neither side holds any Work.
      </p>
    );
  return (
    <>
      {[...keys.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, key]) => {
          const l = result.left.work.find((w) => keyOf(w.key) === id);
          const r = result.right.work.find((w) => keyOf(w.key) === id);
          const { rows, unset } = workRows(cellWords(key.route), l?.doc, r?.doc);
          const differ = rows.filter((row) => row.status !== "same").length;
          const revision = (w: typeof l) =>
            !w ? "absent" : w.revision === null ? "own" : `r${w.revision}`;
          return (
            <section
              key={id}
              aria-label={`Work ${workName(key)}`}
              data-compare-work={key.route}
              className="grid gap-1"
            >
              <h3 className="m-0 font-strong">
                {workName(key)}{" "}
                <span className="text-ink-2">
                  left {revision(l)} · right {revision(r)} · {differ ? `${differ} differ` : "same"}
                  {unset ? ` · ${unset} fields unset on both sides` : ""}
                </span>
              </h3>
              <table className="w-full text-small">
                <thead>
                  <tr>
                    <th scope="col" className="px-2">
                      Field
                    </th>
                    <th scope="col" className="px-2">
                      Left
                    </th>
                    <th scope="col" className="px-2">
                      Right
                    </th>
                    <th scope="col" className="px-2">
                      Difference
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={JSON.stringify(row.path)}
                      data-change={row.status}
                      data-path={JSON.stringify(row.path)}
                    >
                      <td className="px-2">{row.label}</td>
                      <td className="px-2 font-mono" data-side="left">
                        {row.before ?? (l ? "none" : "absent")}
                      </td>
                      <td className="px-2 font-mono" data-side="right">
                        {row.after ?? (r ? "none" : "absent")}
                      </td>
                      <td
                        className="px-2"
                        data-tone={row.status === "same" ? undefined : "caution"}
                      >
                        {statusWords[row.status]}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          );
        })}
    </>
  );
}

const pinMeasured = z.object({
  verdict: z.string(),
  valueFt: z.number().nullable(),
  obstructions: z.array(z.string()),
});
const standing = z.object({
  run: z.string().nullable(),
  state: z.string(),
  reason: z.string().nullable(),
});
const spatial = z.object({ status: z.string(), gap: z.unknown(), answer: z.unknown() });

const staleGap = z.object({ role: z.literal("model-state"), reason: z.string() });
const staleReason = (gaps: readonly unknown[]) =>
  gaps.map((g) => staleGap.safeParse(g).data?.reason).find((r) => r !== undefined);

function staleBySide(result: CompareResult, side: "left" | "right") {
  const stale = new Map<string, string>();
  for (const held of result[side].pins) {
    const pin = pinOf(held.pin);
    const reason = staleReason(held.gaps);
    if (pin && reason) stale.set(pin.id, reason);
  }
  return stale;
}

function measuredText(
  kind: "pin" | "rehearsal" | "spatial",
  value: unknown,
  stale?: string,
): string {
  if (value === null || value === undefined)
    return kind === "rehearsal" ? "not an alternative" : (stale ?? "not held on this side");
  if (kind === "pin") {
    const pin = pinMeasured.safeParse(value).data;
    return pin
      ? [
          pin.verdict,
          feet(pin.valueFt),
          pin.obstructions.length ? `blocked by ${pin.obstructions.join(", ")}` : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : valueText(value);
  }
  if (kind === "rehearsal") {
    const s = standing.safeParse(value).data;
    if (!s) return valueText(value);
    return s.state === "none" ? "never rehearsed" : `${s.state}${s.reason ? `: ${s.reason}` : ""}`;
  }
  const measured = spatial.safeParse(value).data;
  if (!measured) return valueText(value);
  if (measured.status !== "answered") return `${measured.status} · ${valueText(measured.gap)}`;
  const clearance = clearanceOf(measured.answer);
  if (!clearance) return valueText(measured.answer);
  const blockers = obstructionNames(clearance.obstructions);
  return [
    clearance.verdict,
    feet(clearance.minClearanceFt),
    blockers.length ? `blocked by ${blockers.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function pinsById(result: CompareResult) {
  const pins = new Map<string, NonNullable<ReturnType<typeof pinOf>>>();
  for (const held of [...result.left.pins, ...result.right.pins]) {
    const pin = pinOf(held.pin);
    if (pin) pins.set(pin.id, pin);
  }
  return pins;
}

export function MeasureTable({ result }: { result: CompareResult }) {
  const pins = pinsById(result);
  const changes = result.diff.measurementChanges;
  const stale = { left: staleBySide(result, "left"), right: staleBySide(result, "right") };
  const unreadable = [...result.left.pins, ...result.right.pins]
    .map((p) => p.gaps.filter((g) => !staleGap.safeParse(g).success))
    .filter((gaps) => gaps.length);
  return (
    <section aria-label="Measurements" data-compare-measurements className="grid gap-1">
      <h3 className="m-0 font-strong">Measurements</h3>
      {changes.length ? (
        <table className="w-full text-small">
          <thead>
            <tr>
              <th scope="col" className="px-2">
                Measured
              </th>
              <th scope="col" className="px-2">
                Left
              </th>
              <th scope="col" className="px-2">
                Right
              </th>
              <th scope="col" className="px-2">
                Difference
              </th>
            </tr>
          </thead>
          <tbody>
            {changes.map((m) => {
              const pin = m.kind === "pin" ? pins.get(m.subject) : undefined;
              return (
                <tr key={`${m.kind}:${m.subject}`} data-measure={m.kind} data-subject={m.subject}>
                  <td className="px-2">
                    {m.kind === "pin" ? (
                      <a href={crossingHref(m.subject)}>
                        Crossing {pin ? pin.subject : m.subject.slice(0, 8)}
                      </a>
                    ) : m.kind === "rehearsal" ? (
                      "Rehearsal standing"
                    ) : (
                      `Offline ${m.subject} check`
                    )}
                  </td>
                  {(["left", "right"] as const).map((side) => {
                    const why = m.kind === "pin" ? stale[side].get(m.subject) : undefined;
                    return (
                      <td
                        key={side}
                        className="px-2"
                        data-side={side}
                        data-stale-pin={why ? "" : undefined}
                        data-tone={why ? "caution" : undefined}
                      >
                        {measuredText(m.kind, m[side], why)}
                      </td>
                    );
                  })}
                  <td className="px-2" data-tone={m.changed ? "caution" : undefined}>
                    {m.changed ? "changed" : "same"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p role="status" className="text-ink-2">
          Neither side keeps a crossing pin or a rehearsal, and no spatial check was asked.
        </p>
      )}
      {unreadable.map((gaps, i) => (
        <span key={i} role="status" data-tone="caution">
          Pin evidence unreadable: {valueText(gaps)}
        </span>
      ))}
    </section>
  );
}

export const sweepCaption = (pinId: string, result: CompareResult) => {
  const pin = pinsById(result).get(pinId);
  if (!pin || pin.measurement.by !== "host") return null;
  return `${pin.subject} · pinned ${pin.measurement.verdict}${
    pin.measurement.obstructions.length
      ? ` by ${obstructionNames(pin.measurement.obstructions).join(", ")}`
      : ""
  }`;
};
