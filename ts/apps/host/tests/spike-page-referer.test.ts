// Muse spike (pages-as-tools, 2026-11-29). Question: can a same-origin Page choose its own caller,
// so that no host-held target fence makes a Page's own choice of document impossible?
// The browser half (fetch's `referrer` init accepts a same-origin URL) is the Fetch standard, not this test.
import { expect, test } from "vite-plus/test";
import { callerOf, mintBrowserContext } from "../src/control.ts";
import { serviceHeaders } from "./callers.ts";

const base = "http://127.0.0.1:5174";
const cookie = mintBrowserContext({ kind: "local" }).split(";")[0]!;
const from = (referer: string) => ({
  cookie,
  ...serviceHeaders(),
  origin: base,
  "sec-fetch-site": "same-origin",
  referer,
});

test("a Page's ordinary fetch is the page principal", () => {
  expect(callerOf({ kind: "local" }, from(`${base}/pages/probe/?doc=a`))).toEqual({
    caller: { kind: "page", page: "page:@pages/probe" },
  });
});

test("the same Page, sending referrer '/', is the person", () => {
  const answer = callerOf({ kind: "local" }, from(`${base}/`));
  expect("caller" in answer && answer.caller.kind).toBe("human");
});
