import { randomUUID } from "node:crypto";
import {
  bindT3Runs,
  type T3McpSession,
  type T3RunLifecycleEvent,
  type T3RunSource,
} from "../src/control.ts";

export interface FakeT3SessionInput {
  readonly thread: string;
  readonly turn?: string | null;
  readonly stopRequested?: boolean;
  readonly ancestors?: T3McpSession["ancestors"];
}

/**
 * In-memory `T3RunSource` wired through production `bindT3Runs`, so tests present Pea callers via
 * T3's bearer seam instead of minting host contexts.
 */
export function fakeT3RunSource() {
  const sessions = new Map<string, T3McpSession>();
  const listeners: Array<(event: T3RunLifecycleEvent) => void> = [];
  const source: T3RunSource = {
    resolveMcpSession: async (bearer) => sessions.get(bearer),
    onRunLifecycle: (cb) => void listeners.push(cb),
  };
  const resolve = bindT3Runs(source);
  const register = (input: FakeT3SessionInput, bearer = `t3-bearer-${randomUUID()}`) => {
    sessions.set(bearer, {
      thread: input.thread,
      turn: input.turn ?? null,
      stopRequested: input.stopRequested ?? false,
      ancestors: input.ancestors ?? [],
    });
    return bearer;
  };
  const bearerHeaders = (input: FakeT3SessionInput, bearer?: string) => ({
    authorization: `Bearer ${register(input, bearer)}`,
  });
  return {
    source,
    sessions,
    resolve,
    register,
    bearerHeaders,
    emit(event: T3RunLifecycleEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}
