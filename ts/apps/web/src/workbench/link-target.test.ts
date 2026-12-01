import { expect, test } from "vite-plus/test";
import { linkTarget } from "./link-target";

const front = "http://127.0.0.1:5180/fans?thread=parent";
const kind = (href: string | undefined) => linkTarget(href, front).kind;

test("the field's link shapes each resolve to one kind before an anchor is drawn", () => {
  // The archived delegated-child link: the id keeps its own `%3A` escapes, as written.
  const child = "thread:delegated-task:command%3Amcp%3Ae624%3Adelegate-task%3A1eaa";
  const chat = linkTarget(`t3-thread://v2/bcd242a7-3a7d/${child}`, front);
  expect(chat).toEqual({
    kind: "chat",
    session: child,
    href: `/pea?${new URLSearchParams({ thread: child })}`,
  });
  expect(linkTarget("t3-thread://v1/t1", front)).toMatchObject({ kind: "chat", session: "t1" });

  // The archived Evidence link: a scratch file is copyable text, never a same-origin 404.
  expect(
    linkTarget(
      "/C:/Users/andrea/AppData/Local/Positive%20Energy/Pe.Tools/scratch/tool-output/pe_read-1.json",
      front,
    ),
  ).toEqual({
    kind: "text",
    text: "C:/Users/andrea/AppData/Local/Positive Energy/Pe.Tools/scratch/tool-output/pe_read-1.json",
  });
  expect(linkTarget("file:///C:/x.json", front)).toEqual({ kind: "text", text: "C:/x.json" });

  expect(kind("/pages/report/")).toBe("page");
  expect(linkTarget("/duct-systems?scope=all", front)).toEqual({
    kind: "route",
    href: "/duct-systems?scope=all",
  });
  expect(linkTarget("https://example.com/a?b#c", front)).toEqual({
    kind: "external",
    href: "https://example.com/a?b#c",
  });

  for (const href of [
    undefined,
    "",
    "javascript:alert(1)",
    "t3-thread://v2/env-only",
    "t3-thread://v3/a/b",
    "/not-a-route",
    "http://127.0.0.1:5180/C:/x",
    "https://user:pw@example.com/",
    "mailto:a@example.com",
    "docs/readme.md",
  ])
    expect(kind(href), String(href)).toBe("text");
});
