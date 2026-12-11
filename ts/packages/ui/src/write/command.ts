import { useEffect, useRef, useSyncExternalStore } from "react";

export type Presser = "human" | "tutorial" | "pea";
/** One line of result. A refusal is not an error; `advisory` is a standing note, not a press. */
export type Outcome = {
  kind: "ok" | "refused" | "error" | "advisory";
  text: string;
  detail?: string;
  by?: Presser;
};
/** The work a control does. `input` is the staged intent a non-human press may carry; void = no line (detached). */
export type Act = (
  input: unknown,
  by: Presser,
) => Promise<Outcome | null | void> | Outcome | null | void;
export type CommandName = `--pe.${string}`;
type Live = { act: Act; label: string; refusal?: string | null };
type State = { busy: Presser | null; outcome: Outcome | null };
type Entry = { n: number; live: { current: Live }; state: State };

// The registry lives with its owner: an entry exists while a control with that name is mounted.
const entries = new Map<CommandName, Entry>();
const listeners = new Set<() => void>();
const idle: State = { busy: null, outcome: null };
const put = (e: Entry, state: State) => ((e.state = state), listeners.forEach((f) => f()));

/** Run `fn`, mapping a throw to an `error` outcome with the thrown message (no unhandled rejection). */
export async function settle(fn: () => unknown, by?: Presser): Promise<Outcome | null> {
  try {
    const o = (await fn()) as Outcome | null | void;
    return o ? { ...o, by } : null;
  } catch (e) {
    return { kind: "error", text: e instanceof Error ? e.message : String(e), by };
  }
}

/** The one door: busy is stamped before `fn` starts; a repeat while busy is refused, never queued. */
export async function run(name: CommandName, by: Presser, fn: () => unknown) {
  const e = entries.get(name);
  const why = !e ? `${name} is not on screen` : e.state.busy ? "running" : e.live.current.refusal;
  const no = { kind: "refused", text: why, by } as Outcome; // a key's refusal lands like a press's
  if (why || !e) return (e && !e.state.busy && put(e, { busy: null, outcome: no }), no);
  put(e, { busy: by, outcome: null });
  const outcome = await settle(fn, by);
  put(e, { busy: null, outcome });
  return outcome;
}

/** Press a mounted named control as the human, the tutorial or Pea. Null: it answered no line. */
export const press = (name: CommandName, by: Presser, input?: unknown) =>
  run(name, by, () => entries.get(name)!.live.current.act(input, by));

/** Mounted named controls, for Pea's discovery and the tutorial. */
export const commands = () =>
  [...entries].map(([name, { live, state }]) => ({
    name,
    label: live.current.label,
    refusal: live.current.refusal ?? null,
    busy: !!state.busy,
  }));

const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));
export const useCommand = (name: CommandName): State =>
  useSyncExternalStore(
    subscribe,
    () => entries.get(name)?.state ?? idle,
    () => idle,
  );

/** Register `name` while mounted. Two copies share one entry and so one busy and outcome (L172). */
export function useEntry(name: CommandName, live: Live) {
  const ref = useRef(live);
  ref.current = live;
  useEffect(() => {
    const e = entries.get(name) ?? { n: 0, live: ref, state: idle };
    entries.set(name, Object.assign(e, { n: e.n + 1, live: ref }));
    if (!document.getElementById("pe-commands"))
      document.body.append(
        Object.assign(document.createElement("i"), { id: "pe-commands", hidden: true }),
      );
    put(e, e.state);
    return () => (--e.n || entries.delete(name), put(e, e.state));
  }, [name]);
  return useCommand(name);
}

// The human path: a native `commandfor="pe-commands" command="--pe.…"` press. `command` does not
// bubble, so one capture listener at the document sees every one.
if (typeof document !== "undefined")
  document.addEventListener(
    "command",
    (e) => {
      const c = (e as Event & { command: string }).command;
      if (c.startsWith("--pe.")) void press(c as CommandName, "human");
    },
    true,
  );
