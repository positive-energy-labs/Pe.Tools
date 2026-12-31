import { expect, test } from "vite-plus/test";
import { prove, ProofError } from "../../src/outcome.ts";

const ready = async () => {};
const broken = async ({ cleanup }: { cleanup(what: string, run: () => unknown): void }) => {
  cleanup("the first thing closes", () => console.log("closed first thing"));
  cleanup("the second thing closes", () => {
    throw Error("it would not close");
  });
};

test(
  "wrong product",
  prove(ready, async () => void expect(1).toBe(2)),
);
test(
  "independent faults",
  prove(ready, async () => {
    expect.soft(1, "catalog").toBe(2);
    expect.soft(3, "telemetry").toBe(4);
  }),
);
test(
  "unsafe to continue",
  prove(ready, async () => {
    expect.soft(1, "catalog").toBe(2);
    expect(false, "rollback").toBe(true);
    expect.soft(3, "unreachable").toBe(4);
  }),
);
test(
  "late product",
  prove(ready, async () => void (await expect.poll(() => 1, { timeout: 50 }).toBe(2))),
);
test(
  "wrong probe",
  prove(ready, async () => {
    expect(1).toBe(1);
    throw TypeError("no such thing", { cause: Error("the reason under it") });
  }),
);
test(
  "says nothing",
  prove(ready, async () => {}),
);
test(
  "no machine",
  prove(
    async () => {
      throw Error("no license");
    },
    async () => {},
  ),
);
test(
  "good but dirty",
  prove(broken, async () => void expect(1).toBe(1)),
);
test(
  "bad and dirty",
  prove(broken, async () => void expect(1).toBe(2)),
);
test(
  "hangs",
  prove(broken, () => new Promise(() => {})),
);
test(
  "page threw",
  prove(
    async ({ check }) =>
      check(() => {
        throw new ProofError("assertion-failed", "The page threw");
      }),
    async () => void expect(1).toBe(1),
  ),
);

const gone = async ({ watch }: { watch(look: () => Promise<void>): void }) =>
  watch(async () => {
    throw new ProofError("assertion-failed", "Revit exited.");
  });
test(
  "Revit went while the proof waited",
  prove(gone, () => new Promise(() => {})),
  20_000,
);
test(
  "Revit went and broke the proof",
  prove(gone, async () => {
    throw Error("pipe closed");
  }),
);
