import { documentKeyCodec } from "@pe/agent-contracts";
import { expect, test } from "vite-plus/test";
import { searchCodec } from "./address-transport";

test("the router search codec carries one document key verbatim through a URL", () => {
  const key = documentKeyCodec.decode("project:file:c:/design/a + b%2f & ø #1.rvt");
  const query = searchCodec.stringifySearch({ target: key });
  expect(query).toBe(`?target=${encodeURIComponent(key)}`);
  expect(searchCodec.parseSearch(query)).toEqual({ target: key });
});
