import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, test } from "vite-plus/test";
import {
  circuitReduce,
  initialCircuitState,
} from "../../../../examples/pods/snowdon-circuits/pages/tour/circuits.mjs";
import { OFFLINE_PAGE_RUNTIME } from "../src/page-export.ts";

// W45 review F-W45-8: a durable override names its circuit, so a reopened copy replays it onto the same one.
test("Snowdon circuit overrides replay against the same circuit", async () => {
  const offlinePage = runInNewContext(
    `(() => { ${OFFLINE_PAGE_RUNTIME}; return offlinePage; })()`,
    {
      console,
      Date,
    },
  );
  const adapter = await readFile(
    new URL("../../../../examples/pods/snowdon-circuits/pages/tour/page.js", import.meta.url),
    "utf8",
  );
  const local = runInNewContext(/local:\s*(\[[^\]]*\])/.exec(adapter)![1]!);
  const events = [
    {
      seq: 1,
      origin: "page",
      at: "now",
      event: {
        v: 1,
        type: "reading",
        reading: { document: { session: "s", openId: "A" }, rows: [{ id: 91 }] },
      },
    },
    {
      seq: 2,
      origin: "page",
      at: "now",
      event: { v: 1, type: "override", id: 91, key: "length", value: "200" },
    },
  ];
  const first = offlinePage({ page: "page:@snowdon-circuits/pages/tour", document: null, events });
  const options = { reduce: circuitReduce, base: structuredClone(initialCircuitState), local };
  const current = await first.state(options);
  current.fire({ v: 1, type: "select", id: 91 });

  const reopened = offlinePage({
    page: "page:@snowdon-circuits/pages/tour",
    document: null,
    events,
  });
  const replay = await reopened.state({ ...options, base: structuredClone(initialCircuitState) });
  expect(replay.state.overrides).toEqual(current.state.overrides);
  expect(replay.state.overrides).toEqual({ 91: { length: "200" } });
});
