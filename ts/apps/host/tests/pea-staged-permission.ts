import { bindFile, type Caller } from "@pe/host-contracts/agent";
import { WorkWrite, writer, type Writer } from "@pe/host-core";
import { Context, Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { bootHost } from "./action-host.ts";
import { settle } from "./effect-test.ts";

export const permissionFile = { home: "user", path: "Settings/pea.json" } as const;
export const permissionPointer = "/standing/fans";
const run = { thread: "thread-1", turn: "turn-1" };
export const peaCaller: Caller = {
  kind: "pea",
  context: "t3:thread-1:turn-1",
  thread: run.thread,
  run,
};

type Host = Awaited<ReturnType<typeof bootHost>>;
export const openPeaRun = (host: Host) => settle(host.runs.open(run, [], false));

const file = bindFile(permissionFile);
const asOlderPea = <A, E>(
  host: Host,
  write: (store: WorkWrite["Service"], by: Writer) => Effect.Effect<A, E>,
) =>
  settle(
    Effect.gen(function* () {
      const by = yield* writer({ requestId: randomUUID(), caller: peaCaller, readOnly: false });
      return yield* write(Context.get(host.services, WorkWrite), by);
    }).pipe(Effect.provide(host.services)),
  );

export const stageAsOlderPea = (host: Host) =>
  asOlderPea(host, (store, by) =>
    store.put(
      file,
      {
        doc: {
          basis: { file: permissionFile, rawContent: "{}", sha256: null },
          fields: {
            [permissionPointer]: { edit: { value: "apply", by: "pea", at: null, base: 0 } },
          },
          writeIntent: {},
        },
        expectedRevision: 0,
        kind: "apply",
      },
      by,
    ),
  );
export const takeBackAsOlderPea = (host: Host) =>
  asOlderPea(host, (store, by) => store.undo(file, by));
