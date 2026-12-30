import { expect, test } from "vite-plus/test";
import { Refused, resolveRoster } from "@pe/host-core";
import { refusalJson } from "../src/http-problems.ts";
import { peaIndex } from "@pe/mcps";
import { DOC_KEY } from "./action-host.ts";
test("closed documents carry an indexed next move through HTTP", () => {
  const failure = resolveRoster(
    { sessions: [], documents: [], complete: true },
    { documentKey: DOC_KEY },
  );
  if (!(failure instanceof Refused)) throw Error("Expected closed document");
  const [body] = refusalJson("call", failure);
  expect(body).toMatchObject({
    refusal: {
      code: "document-closed",
      next: { kind: "use", target: "ts:@positive-energy/sdk-client#RevitAgentClient.openDocument" },
    },
  });
  const next = failure.next;
  expect(next.kind === "use" && peaIndex.symbols.some((s) => s.id === next.target)).toBe(true);
});
