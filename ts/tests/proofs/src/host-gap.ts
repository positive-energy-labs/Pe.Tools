import { setTimeout as delay } from "node:timers/promises";
import { ProofError } from "./outcome.ts";

const HOST_GAP_LIMIT_MS = 180_000;

type Held = Readonly<Record<"host" | "revit" | "document", string>>;
export interface Restart {
  readonly was: Held;
  hostId(): string | null;
  back(signal: AbortSignal): Promise<Held>;
}

export function rideRestarts<T>(
  { was, hostId, back }: Restart,
  look: () => Promise<T>,
  record: (gaps: object[]) => void,
  signal: AbortSignal,
  limitMs = HOST_GAP_LIMIT_MS,
) {
  const gaps: object[] = [];
  let { host } = was;
  let answered = Date.now();
  const ride = async (lost: string) => {
    const late = AbortSignal.any([signal, AbortSignal.timeout(limitMs)]);
    let last = lost;
    let now: Held | undefined;
    while (!now && !late.aborted) {
      now = await back(late).catch((error: unknown) => {
        if (!late.aborted) last = String(error);
        return undefined;
      });
      if (!now) await delay(500, undefined, { signal: late }).catch(() => {});
    }
    const other = (["revit", "document"] as const)
      .filter((what) => now && now[what] !== was[what])
      .map((what) => `${what} ${now?.[what]}, not ${was[what]}`);
    const why = signal.aborted ? "The hold was stopped" : `No Host in ${limitMs / 1000} s`;
    const ended = now ? `Back to ${other.join("; ") || "the same Revit"}` : `${why}. Last: ${last}`;
    const seconds = (Date.now() - answered) / 1000;
    const lastAnswerAt = new Date(answered).toISOString();
    gaps.push({ from: host, to: now?.host ?? null, lastAnswerAt, seconds, lost, ended });
    record(gaps);
    if (!now || other.length) throw new ProofError("assertion-failed", ended);
    host = now.host;
    answered = Date.now();
  };
  return async () => {
    const asked = Date.now();
    try {
      const seen = await look();
      if ([null, host].includes(hostId())) {
        answered = asked;
        return seen;
      }
      await ride("The Host was replaced between two looks");
    } catch (error) {
      const refused = error instanceof Error && error.name === "AssertionError";
      if (error instanceof ProofError || signal.aborted || (refused && hostId() === host))
        throw error;
      await ride(String(error));
    }
    return look();
  };
}
