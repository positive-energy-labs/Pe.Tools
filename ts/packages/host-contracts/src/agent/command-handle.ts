import type { z } from "zod";
import { opEffect } from "../../generated/host-ops.generated.ts";
import type { OpKey, OpRequestOf, OpResponseOf } from "../operation-types.ts";
import type { PeRouteInput, PeRouteOutput } from "../pe-api.ts";
import { commandTable, type CommandKey } from "./command-axes.ts";
import type { httpRoutes } from "./command-catalog.ts";
import type { builtinHostActions } from "./semantic-actions.ts";

type Effect = Exclude<(typeof opEffect)[keyof typeof opEffect], "Unset"> | "WorkWrite";
export const minted: unique symbol = Symbol("handle");
export interface CommandHandle<
  K extends string = string,
  I = unknown,
  O = unknown,
  E extends Effect = Effect,
> {
  readonly [minted]: true;
  readonly key: K;
  readonly effect: E;
  readonly plan?: CommandHandle<string, I, unknown, "Read" | "TransactRead">;
  readonly via: "command" | { route: string };
  readonly _input?: I;
  readonly _output?: O;
}

export interface ProductCommands {}
type Commands = typeof builtinHostActions & ProductCommands;
type Routes = typeof httpRoutes;
type Row<K extends CommandKey> = (typeof commandTable)[K];
export type { CommandKey };
type CommandInput<K extends CommandKey> = K extends keyof Commands
  ? z.input<Commands[K]["input"]>
  : K extends OpKey
    ? OpRequestOf<K>
    : K extends keyof Routes
      ? PeRouteInput<Routes, K>
      : unknown;
type CommandOutput<K extends CommandKey> = K extends keyof Commands
  ? Commands[K] extends { result: z.ZodType }
    ? z.output<Commands[K]["result"]>
    : unknown
  : K extends OpKey
    ? OpResponseOf<K>
    : K extends keyof Routes
      ? PeRouteOutput<Routes, K>
      : unknown;
type CommandEffect<K extends CommandKey> = Extract<Row<K>["effect"], Effect>;
type Planned<K extends CommandKey, I> =
  Row<K> extends { plan: string }
    ? { readonly plan: CommandHandle<string, I, unknown, "Read" | "TransactRead"> }
    : unknown;

const effectRank = {
  Read: 0,
  TransactRead: 1,
  Navigate: 2,
  Handoff: 3,
  SessionWrite: 4,
  WorkWrite: 5,
  ModelWrite: 6,
} satisfies Record<Effect, number>;
export const effects = [
  ...Object.values(opEffect).filter((effect) => effect !== "Unset"),
  "WorkWrite" as const,
].sort((a, b) => effectRank[a] - effectRank[b]);
export function mint<S extends object>(shape: S) {
  const branded: S & { readonly [minted]: true } = { ...shape, [minted]: true };
  return Object.freeze(branded);
}
const commandHandles = new Map<string, CommandHandle>();
const isPlan = (
  command: CommandHandle,
): command is CommandHandle<string, unknown, unknown, "Read" | "TransactRead"> =>
  command.effect === "Read" || command.effect === "TransactRead";
export function handle<K extends CommandKey>(
  key: K,
): CommandHandle<K, CommandInput<K>, CommandOutput<K>, CommandEffect<K>> &
  Planned<K, CommandInput<K>>;
export function handle(key: CommandKey): CommandHandle {
  const made = commandHandles.get(key);
  if (made) return made;
  if (!Object.hasOwn(commandTable, key)) throw Error(`No command or route: ${key}`);
  const row = commandTable[key];
  const plan = "plan" in row ? handle(row.plan) : undefined;
  if (plan && !isPlan(plan)) throw Error(`${key} declares a plan that writes`);
  const result: CommandHandle = mint({
    key,
    effect: row.effect,
    via: row.via,
    ...(plan ? { plan } : {}),
  });
  commandHandles.set(key, result);
  return result;
}
