import { readFile } from "node:fs/promises";
import { expect, test } from "vite-plus/test";

// ADR 0060: a page knows its document by key alone.
test.each(["key"] as const)(
  "review: Hydronic refuses a read assembled across a Page %s rebind",
  async (field) => {
    const html = await readFile(
      new URL("../../../../examples/pods/hydronic/pages/sizing/index.html", import.meta.url),
      "utf8",
    );
    const script = /<script type="module">([\s\S]*?)<\/script>/
      .exec(html)![1]!
      .replace(/^import .*;$/m, "const { fromRevit, size } = __math;");
    const original = {
      key: "A",
      title: "Model A",
      fence: { incarnationId: "process", openId: "first", keyEpoch: 0 },
    };
    let current = original;
    const events: any[] = [];
    const readTargets: string[] = [];
    const refusals: string[] = [];
    const state: any = {
      reading: null,
      chosen: {},
      limits: { maxVelocity: 1.5, maxFriction: 400 },
    };
    const pe = {
      uiReady: Promise.resolve(),
      ui: {
        h: () => ({}),
        createRoot: () => ({ render() {} }),
        Fragment: "Fragment",
        Button: "Button",
        Input: "Input",
        Code: "Code",
        ArtifactFrame: "ArtifactFrame",
        HintHost: "HintHost",
      },
      state: async () => ({
        state,
        fire: async (event: any) => {
          events.push(event);
          state.reading = event.reading;
        },
      }),
      target: async () => current,
      documentAct: async () => ({ key: current.key, fence: current.fence }),
      sameDocumentAct: (a: typeof original, b: typeof original) =>
        a.key === b.key && a.fence.openId === b.fence.openId,
      refuse: (message: string) => refusals.push(message),
      read: async (
        key: string,
        input: any,
        expected: { key: string; fence: typeof original.fence },
      ) => {
        expect(expected).toEqual({ key: original.key, fence: original.fence });
        if (expected.key !== current.key) {
          const error = Error("The document opening changed. Read it again before acting.");
          refusals.push(error.message);
          throw error;
        }
        readTargets.push(current.key);
        if (key === "mep.system.members" && !input.systemUniqueId) {
          current = {
            ...original,
            [field]: "B",
            title: "Model B",
            fence: { ...original.fence, openId: "second" },
          };
          return { systems: [{ domain: "piping", uniqueId: "system-in-A" }] };
        }
        return key === "mep.system.members"
          ? { systemUniqueId: input.systemUniqueId, from: "B" }
          : { segments: [], from: "B" };
      },
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const page = await new AsyncFunction("pe", "document", "__math", script + "\nreturn {read};")(
      pe,
      { getElementById: () => ({}) },
      {
        fromRevit: () => ({ pipes: [], catalogs: {}, rooted: true }),
        size: () => ({ rows: [], unresolved: [], pumpHead: { pa: null } }),
      },
    );
    const outcome = await page.read().then(
      () => null,
      (error: any) => error,
    );
    expect(readTargets).toEqual(["A"]);
    expect(events).toHaveLength(0);
    expect(outcome).toBeInstanceOf(Error);
    expect(refusals).toEqual([outcome.message]);
  },
);
