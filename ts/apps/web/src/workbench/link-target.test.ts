import { expect, test, vi } from "vite-plus/test";
import { routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { linkTarget, type LinkScope } from "./link-target";

// A chat beside the Families tool, reading `parent`, on turn 3.
const scope: LinkScope = {
  frontend: "http://127.0.0.1:5180/families?thread=parent&turn=3",
  environment: "env-here",
  inPlace: true,
};
const notice: LinkScope = { ...scope, environment: null, inPlace: false };
const kind = (href: string | undefined) => linkTarget(href, scope).kind;
const app = (href: string) => ({ kind: "app", href });
const query = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

test("a chat link opens in place: this address with only its chat swapped", () => {
  // The archived delegated-child link: the id keeps its own `%3A` escapes, as written.
  const child = "thread:delegated-task:command%3Amcp%3Ae624%3Adelegate-task%3A1eaa";
  const inPlace = app(`/families?${query({ thread: child })}`);
  expect(linkTarget(`t3-thread://v2/env-here/${child}`, scope)).toEqual(inPlace);
  // A copied chat address resolves to the same in-place address.
  expect(linkTarget(`/pea?${query({ thread: child })}`, scope)).toEqual(inPlace);
  expect(linkTarget("t3-thread://v1/t1", scope)).toEqual(app("/families?thread=t1"));
  // Outside the window (a notice) it is the chat's own address.
  expect(linkTarget("t3-thread://v1/t1", notice)).toEqual(app("/pea?thread=t1"));
  // Another environment, or an unknown one, resolves no environment-named link.
  expect(kind("t3-thread://v2/env-elsewhere/t1")).toBe("text");
  expect(linkTarget("t3-thread://v2/env-here/t1", notice).kind).toBe("text");
});

test("a Page link carries the Page only, and keeps the chat being read", () => {
  vi.stubEnv("PE_RUNTIME_ORIGIN", "http://127.0.0.1:60914");
  try {
    const page = routeAddress("page").link(
      { page: oneName("report"), query: {}, fragment: "" },
      {},
    );
    const [path, search] = page.split("?");
    const kept = app(`${path}?${search}&thread=parent`);
    for (const href of [
      "/pages/report/",
      "/pages/report/index.html",
      "http://127.0.0.1:60914/pages/report/",
      "/pages/report/?scope=all&target=chadds-key#airflow",
    ])
      expect(linkTarget(href, scope), href).toEqual(kept);
    expect(linkTarget("/pages/report/", notice)).toEqual(app(page));
    for (const href of [
      "http://127.0.0.1:60915/pages/report/",
      "https://example.com/pages/report/",
      "http://human@127.0.0.1:60914/pages/report/",
      "/pages/report/act",
      "/pages/report/logo.png",
      "/pages/%2Freport/",
      "/pages/bad--pod--page/",
    ])
      expect(kind(href), href).not.toBe("app");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a pasted Place opens its Page by the Place id alone", () => {
  const place = "0f8fad5b-d9cb-469f-a165-70867728950e";
  expect(linkTarget(`/page?place=${place}&target=C%3A%2Fevil.rvt#x`, scope)).toEqual(
    app(`/page?place=${place}&thread=parent`),
  );
  expect(kind("/page?place=not-an-id")).toBe("text");
});

test("an app route carries its path only, and only a listed Main route links", () => {
  for (const href of [
    "/versions?target=C%3A%2FModels%2FOffice.rvt&fan=x#detail",
    "http://127.0.0.1:5180/versions?prompt=hi",
  ])
    expect(linkTarget(href, scope)).toEqual(app("/versions?thread=parent"));
  expect(linkTarget("/settings?section=pea&lane=x", notice)).toEqual(app("/settings"));
  expect(linkTarget("/pea?prompt=delete%20everything", scope)).toEqual(app("/pea?thread=parent"));
  for (const href of [
    "/design-system", // Preview exposure
    "/machine-controls", // not listed
    "/change-picture",
    "/not-a-route",
    "families", // relative
  ])
    expect(kind(href), href).toBe("text");
});

test("one gate before any branch: backslashes, `//` and hidden characters are text", () => {
  for (const href of [
    "//127.0.0.1:5180/families",
    "/\\127.0.0.1:5180/families",
    "\\\\families",
    "https://example.com\\@127.0.0.1:5180/families", // a foreign address with a backslash
    "//example.com/x",
  ])
    expect(kind(href), href).toBe("text");
  // A combining grapheme joiner (default-ignorable, not a format character) cannot be copied.
  expect(linkTarget("/C:/scratch/a\u034Fb.json", scope)).toEqual({
    kind: "text",
    text: "/C:/scratch/a\\u{034F}b.json",
    copy: false,
  });
  // A percent-escaped right-to-left override would reverse how the name reads.
  const raw = "/C:/scratch/report%E2%80%AEnosj.exe";
  expect(linkTarget(raw, scope)).toEqual({ kind: "text", text: raw, copy: false });
  expect(linkTarget("/C:/a%CD%8Fb.json", scope)).toMatchObject({ copy: false });
  expect(linkTarget("C:/x\u202Eb.json", scope)).toEqual({
    kind: "text",
    text: "C:/x\\u{202E}b.json",
    copy: false,
  });
});

test("external sites and mailto open outside; everything else is text", () => {
  expect(linkTarget("https://example.com/a?b#c", scope)).toEqual({
    kind: "external",
    href: "https://example.com/a?b#c",
    host: "example.com",
  });
  expect(linkTarget("mailto:ops@example.com?subject=x&body=y", scope)).toEqual({
    kind: "external",
    href: "mailto:ops@example.com",
    host: "example.com",
  });
  // The host is the one the browser reaches: a look-alike name is shown in punycode.
  expect(linkTarget("https://раураl.com:8443/x", scope)).toMatchObject({
    host: "xn--l-7sba6dbr.com:8443",
  });
  // The archived Evidence link: a scratch file is copyable text, never a same-origin 404.
  expect(
    linkTarget(
      "/C:/Users/andrea/AppData/Local/Positive%20Energy/Pe.Tools/scratch/tool-output/pe_read-1.json",
      scope,
    ),
  ).toEqual({
    kind: "text",
    text: "C:/Users/andrea/AppData/Local/Positive Energy/Pe.Tools/scratch/tool-output/pe_read-1.json",
    copy: true,
  });
  for (const href of [
    undefined,
    "",
    "javascript:alert(1)",
    "t3-thread://v2/env-only",
    "t3-thread://v3/a/b",
    "http://127.0.0.1:5180/C:/x",
    "https://user:pw@example.com/",
    "mailto:?subject=x",
  ])
    expect(kind(href), String(href)).toBe("text");
});

test("only the renderer's own footnote anchors jump; other fragments are text", () => {
  expect(linkTarget("#user-content-fn-1", scope, true)).toEqual({
    kind: "jump",
    id: "user-content-fn-1",
  });
  expect(linkTarget("#user-content-fnref-1", scope, true).kind).toBe("jump");
  expect(kind("#user-content-fn-1")).toBe("text");
  expect(linkTarget("#elsewhere", scope, true).kind).toBe("text");
});

test("another local service is text, never a link: only this app's own origin links", () => {
  for (const href of [
    "http://localhost:5181/host/update?recheck=1",
    "http://app.localhost/x",
    "http://127.0.0.1:9000/",
    "http://127.1:9001/",
    "http://2130706433/",
    "http://0.0.0.0:80/",
    "http://[::1]:5180/families",
    "http://[::ffff:127.0.0.1]/",
    "http://localhost.:9000/",
    "http://foo.localhost./",
  ])
    expect(kind(href), href).toBe("text");
  // This app's own address on the same loopback host still links.
  expect(kind("http://127.0.0.1:5180/families")).toBe("app");
});

test("a mailto recipient list is text, so no chip can name only its last domain", () => {
  for (const href of [
    "mailto:a@evil.example,bank.com",
    "mailto:a@evil.example;bank.com",
    "mailto:a@evil.example%2Cbank.com",
  ])
    expect(kind(href), href).toBe("text");
});
