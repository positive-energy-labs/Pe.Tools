import { useEffect, useRef, useSyncExternalStore } from "react";

export type Presser = "human" | "tutorial" | "pea";
export type Outcome = {
  kind: "ok" | "refused" | "error" | "advisory";
  text: string;
  detail?: string;
  by?: Presser;
};
export type Act = (
  input: unknown,
  by: Presser,
) => Promise<Outcome | null | void> | Outcome | null | void;
export type CommandName = `--pe.${string}`;
type Live = { act: Act; label: string; refusal?: string | null };
type State = { busy: Presser | null; outcome: Outcome | null };
type Entry = { n: number; live: { current: Live }; state: State };

const entries = new Map<CommandName, Entry>();
const listeners = new Set<() => void>();
const idle: State = { busy: null, outcome: null };
const put = (e: Entry, state: State) => ((e.state = state), listeners.forEach((f) => f()));

export async function settle(fn: () => unknown, by?: Presser): Promise<Outcome | null> {
  try {
    const o = (await fn()) as Outcome | null | void;
    return o ? { ...o, by } : null;
  } catch (e) {
    return { kind: "error", text: e instanceof Error ? e.message : String(e), by };
  }
}

export async function run(name: CommandName, by: Presser, fn: () => unknown) {
  const e = entries.get(name);
  const why = !e ? `${name} is not on screen` : e.state.busy ? "running" : e.live.current.refusal;
  const no = { kind: "refused", text: why, by } as Outcome;
  if (why || !e) return (e && !e.state.busy && put(e, { busy: null, outcome: no }), no);
  put(e, { busy: by, outcome: null });
  const outcome = await settle(fn, by);
  put(e, { busy: null, outcome });
  return outcome;
}

export const press = (name: CommandName, by: Presser, input?: unknown) =>
  run(name, by, () => entries.get(name)!.live.current.act(input, by));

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

if (typeof document !== "undefined")
  document.addEventListener(
    "command",
    (e) => {
      const c = (e as Event & { command: string }).command;
      if (c.startsWith("--pe.")) void press(c as CommandName, "human");
    },
    true,
  );
