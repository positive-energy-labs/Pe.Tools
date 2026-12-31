import type { HostInstanceOptions } from "@pe/host/scripts/host-instance.ts";
import { decisionKey, decisionSubject, uniqueIdSchema } from "@pe/host-contracts/agent";
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { proofHost, startHost } from "../../src/host.ts";
import { prove, type Scope } from "../../src/outcome.ts";
import { seedPerson } from "../seed-person.ts";

const subject = decisionSubject({ keyKind: "UniqueId", key: uniqueIdSchema.parse("room-1") });
const act = (then: () => unknown, prepare: (scope: Scope) => void = () => {}) =>
  prove(
    async (scope) => {
      prepare(scope);
      const seed: HostInstanceOptions["seed"] = ({ firm, shared }, env) => {
        mkdirSync(firm, { recursive: true });
        mkdirSync(join(shared, "Projects/a"), { recursive: true });
        seedPerson(env);
      };
      return proofHost(await startHost({ web: false, seed }, scope), scope.signal);
    },
    async (host) => {
      await host.run("decisions.record", {
        folder: "Projects/a",
        set: "1".repeat(32),
        decision: {
          kind: "value",
          key: decisionKey({ product: "rooms", cell: "note", subject }),
          label: "Hall",
          value: "200 CFM",
          why: "",
        },
        saw: [],
      });
      expect(1).toBe(1);
      await then();
    },
  );
const limit = 60_000;

test(
  "acts and passes",
  act(() => {}),
  limit,
);
test(
  "acts and fails",
  act(() => expect(1).toBe(2)),
  limit,
);
test(
  "acts and hangs",
  (context) => {
    const cancel = new AbortController();
    const run = act(() => {
      setTimeout(() => cancel.abort(Error("Cancelled after acting.")), 100).unref();
      return new Promise(() => {});
    });
    return run({
      ...context,
      task: context.task,
      onTestFinished: context.onTestFinished,
      signal: AbortSignal.any([context.signal, cancel.signal]),
    });
  },
  limit,
);
test(
  "acts and leaves dirt",
  act(
    () => {},
    ({ cleanup }) => cleanup("a folder goes", () => rmdirSync("/none")),
  ),
  limit,
);
