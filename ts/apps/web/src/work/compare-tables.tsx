/**
 * What one `decision.compare` answer holds, drawn as it is: each side's own Work values beside the
 * other's, marked where the host's diff says they differ, and each side's own measurements (kept
 * crossing pins, rehearsal standing, the offline spatial answer). Nothing here reads anything else.
 */
import { z } from "zod";
import { Chip } from "@pe/ui/write";
import {
  clearanceOf,
  crossingHref,
  feet,
  isUnset,
  obstructionNames,
  pathText,
  pinOf,
  valueText,
  workLeaves,
  workName,
  type CompareResult,
  type SideView,
} from "./decision";

type WorkKey = SideView["work"][number]["key"];
type WorkChange = CompareResult["diff"]["workChanges"][number];
type Status = "same" | "changed" | "left-only" | "right-only";

const keyOf = (key: WorkKey) => JSON.stringify(key);
const statusWords: Record<Status, string> = {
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

/** One side's identity: what it is, when it was sealed or read, and what it cannot show. */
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

type Row = { path: readonly (string | number)[]; left: unknown; right: unknown; status: Status };

/** Every value of one Work on both sides; the host's diff decides which rows differ. */
function rowsOf(left: unknown, right: unknown, change: WorkChange | undefined): Row[] {
  const changed = new Map<string, Status>();
  for (const c of change?.changed ?? []) changed.set(JSON.stringify(c.path), "changed");
  for (const c of change?.added ?? []) changed.set(JSON.stringify(c.path), "right-only");
  for (const c of change?.removed ?? []) changed.set(JSON.stringify(c.path), "left-only");
  const rows = new Map<string, Row>();
  const put = (path: readonly (string | number)[], side: "left" | "right", value: unknown) => {
    const id = JSON.stringify(path);
    const row = rows.get(id) ?? {
      path,
      left: undefined,
      right: undefined,
      status: changed.get(id) ?? "same",
    };
    rows.set(id, { ...row, [side]: value });
  };
  for (const leaf of left === undefined ? [] : workLeaves(left)) put(leaf.path, "left", leaf.value);
  for (const leaf of right === undefined ? [] : workLeaves(right))
    put(leaf.path, "right", leaf.value);
  // A difference the leaf list folds away (a stamp, a whole subtree) still shows, as the host said.
  // A path the leaves already list at or under it (a whole Work or subtree) is not drawn twice.
  const folded = (path: readonly (string | number)[]) =>
    ![...rows.values()].some(
      (row) => row.path.length >= path.length && path.every((part, i) => row.path[i] === part),
    );
  for (const c of (change?.changed ?? []).filter((c) => folded(c.path))) {
    put(c.path, "left", c.left);
    put(c.path, "right", c.right);
  }
  for (const c of (change?.added ?? []).filter((c) => folded(c.path)))
    put(c.path, "right", c.right);
  for (const c of (change?.removed ?? []).filter((c) => folded(c.path)))
    put(c.path, "left", c.left);
  // A leaf held on one side only is that side's, even when the host names only its parent path
  // (a whole Work or subtree added or removed): never "same" beside an absent side.
  return [...rows.values()].map((row) =>
    row.status !== "same"
      ? row
      : row.right === undefined
        ? { ...row, status: "left-only" }
        : row.left === undefined
          ? { ...row, status: "right-only" }
          : row,
  );
}

const cell = (present: boolean, value: unknown) => (present ? valueText(value) : "absent");

/** The Work both sides hold, one table per Work address. */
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
          const change = result.diff.workChanges.find((c) => keyOf(c.key) === id);
          const all = rowsOf(l?.doc, r?.doc, change);
          // Unset on both sides says nothing; only the count is kept.
          const rows = all.filter(
            (row) => !(row.status === "same" && isUnset(row.left) && isUnset(row.right)),
          );
          const unset = all.length - rows.length;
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
                  left {revision(l)} · right {revision(r)} ·{" "}
                  {change ? `${rows.filter((row) => row.status !== "same").length} differ` : "same"}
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
                      <td className="px-2">{pathText(row.path)}</td>
                      <td className="px-2 font-mono" data-side="left">
                        {cell(!!l && row.status !== "right-only", row.left)}
                      </td>
                      <td className="px-2 font-mono" data-side="right">
                        {cell(!!r && row.status !== "left-only", row.right)}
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
/** The spatial side as measured: the whole answer of the question's kind, or its gap. */
const spatial = z.object({ status: z.string(), gap: z.unknown(), answer: z.unknown() });

/** A pin measured at a model state this side does not read: its own provenance, not a value. */
const staleGap = z.object({ role: z.literal("model-state"), reason: z.string() });
const staleReason = (gaps: readonly unknown[]) =>
  gaps.map((g) => staleGap.safeParse(g).data?.reason).find((r) => r !== undefined);

/** Each side's stale pins, by pin id: why that side's pin is not its measurement. */
function staleBySide(result: CompareResult, side: "left" | "right") {
  const stale = new Map<string, string>();
  for (const held of result[side].pins) {
    const pin = pinOf(held.pin);
    const reason = staleReason(held.gaps);
    if (pin && reason) stale.set(pin.id, reason);
  }
  return stale;
}

/** One measured value in words; a side that does not hold it says so, never "clear". */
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

/** Each kept pin of either side, by id: its subject and where to open it. */
function pinsById(result: CompareResult) {
  const pins = new Map<string, NonNullable<ReturnType<typeof pinOf>>>();
  for (const held of [...result.left.pins, ...result.right.pins]) {
    const pin = pinOf(held.pin);
    if (pin) pins.set(pin.id, pin);
  }
  return pins;
}

/** Every measurement either side holds, each side as it was measured. */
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

/** The obstruction names a side's offline sweep answered with, for the sweep picker's caption. */
export const sweepCaption = (pinId: string, result: CompareResult) => {
  const pin = pinsById(result).get(pinId);
  if (!pin || pin.measurement.by !== "host") return null;
  return `${pin.subject} · pinned ${pin.measurement.verdict}${
    pin.measurement.obstructions.length
      ? ` by ${obstructionNames(pin.measurement.obstructions).join(", ")}`
      : ""
  }`;
};
