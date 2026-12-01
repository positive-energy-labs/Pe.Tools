import { expect, test, vi } from "vite-plus/test";
import { routeAddress } from "@pe/agent-contracts";
import { oneName } from "@pe/web-kernel/route/typed-route";
import { imageTarget, linkTarget, type LinkScope } from "./link-target";

const scope: LinkScope = {
  frontend: "http://127.0.0.1:5180/fans?thread=parent",
  environment: "env-here",
};
const kind = (href: string | undefined) => linkTarget(href, scope).kind;

test("a chat link carries the chat id only, and only in this host's environment", () => {
  // The archived delegated-child link: the id keeps its own `%3A` escapes, as written.
  const child = "thread:delegated-task:command%3Amcp%3Ae624%3Adelegate-task%3A1eaa";
  const chat = {
    kind: "chat",
    session: child,
    href: `/pea?${new URLSearchParams({ thread: child })}`,
  };
  expect(linkTarget(`t3-thread://v2/env-here/${child}`, scope)).toEqual(chat);
  // A copied chat address resolves back to the same chat.
  expect(linkTarget(chat.href, scope)).toEqual(chat);
  expect(linkTarget("t3-thread://v1/t1", scope)).toMatchObject({ kind: "chat", session: "t1" });
  expect(linkTarget("t3-thread://v2/env-elsewhere/t1", scope)).toEqual({
    kind: "text",
    text: "t3-thread://v2/env-elsewhere/t1",
    copy: true,
  });
  // An unknown environment (a notice) resolves no environment-named link.
  expect(linkTarget("t3-thread://v2/env-here/t1", { ...scope, environment: null }).kind).toBe(
    "text",
  );
});

test("a Page link carries the Page only, on this frontend or its runtime host", () => {
  vi.stubEnv("PE_RUNTIME_ORIGIN", "http://127.0.0.1:60914");
  try {
    const bare = { page: oneName("report"), query: {}, fragment: "" };
    for (const href of [
      "/pages/report/",
      "/pages/report/index.html",
      "http://127.0.0.1:60914/pages/report/",
      "/pages/report/?scope=all&target=chadds-key#airflow",
    ])
      expect(linkTarget(href, scope), href).toEqual({
        kind: "page",
        page: bare,
        href: routeAddress("page").link(bare, {}),
      });
    for (const href of [
      "http://127.0.0.1:60915/pages/report/",
      "https://example.com/pages/report/",
      "http://human@127.0.0.1:60914/pages/report/",
      "/pages/report/act",
      "/pages/report/logo.png",
      "/pages/%2Freport/",
      "/pages/bad--pod--page/",
    ])
      expect(kind(href), href).not.toBe("page");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("an app route carries its path only, and only a listed Main route links", () => {
  for (const href of [
    "/duct-systems?target=C%3A%2FModels%2FOffice.rvt&fan=x#detail",
    "http://127.0.0.1:5180/duct-systems?prompt=hi",
  ])
    expect(linkTarget(href, scope)).toEqual({ kind: "route", href: "/duct-systems" });
  expect(linkTarget("/settings?section=pea&lane=x", scope)).toEqual({
    kind: "route",
    href: "/settings",
  });
  expect(linkTarget("/pea?prompt=delete%20everything", scope)).toEqual({
    kind: "route",
    href: "/pea",
  });
  for (const href of [
    "/design-system", // Preview exposure
    "/machine-controls", // not listed
    "/change-picture",
    "/not-a-route",
    "//127.0.0.1:5180/fans", // protocol-relative
    "/\\127.0.0.1:5180/fans", // backslash
    "\\\\fans",
    "fans", // relative
  ])
    expect(kind(href), href).toBe("text");
});

test("external sites, and everything else as text", () => {
  expect(linkTarget("https://example.com/a?b#c", scope)).toEqual({
    kind: "external",
    href: "https://example.com/a?b#c",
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
    "//example.com/x",
    "mailto:a@example.com",
  ])
    expect(kind(href), String(href)).toBe("text");
});

test("a path hiding characters is shown as written and cannot be copied", () => {
  // A percent-escaped right-to-left override would reverse how the name reads.
  const raw = "/C:/scratch/report%E2%80%AEnosj.exe";
  expect(linkTarget(raw, scope)).toEqual({ kind: "text", text: raw, copy: false });
  expect(linkTarget("/C:/a%E2%80%8Bb.json", scope)).toMatchObject({ copy: false });
  // A literal one is drawn as its escape.
  expect(linkTarget("C:/x\u202Eb.json", scope)).toEqual({
    kind: "text",
    text: "C:/x\\u{202E}b.json",
    copy: false,
  });
});

test("only a same-origin Page asset loads as an image; any other is its link", () => {
  expect(imageTarget("/pages/report/chart.png", scope)).toEqual({
    kind: "asset",
    src: "http://127.0.0.1:5180/pages/report/chart.png",
  });
  expect(imageTarget("https://tracker.example/pixel.png", scope)).toEqual({
    kind: "external",
    href: "https://tracker.example/pixel.png",
  });
  for (const src of ["//tracker.example/p.png", "/fans/logo.png", "data:image/png;base64,AA"])
    expect(imageTarget(src, scope).kind, src).toBe("text");
});
