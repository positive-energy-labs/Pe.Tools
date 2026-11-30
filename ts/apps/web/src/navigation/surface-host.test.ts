import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { appRouteMount } from "@pe/agent-contracts";
import { describe, expect, it } from "vite-plus/test";
import { fullWindowDestination, nativeNavigationHistory, revitSurface } from "./surface-host";

describe("surface host admission", () => {
  it("accepts explicit native history booleans and refuses partial or coerced capabilities", () => {
    expect(
      nativeNavigationHistory({ type: "navigation-history", canGoBack: true, canGoForward: false }),
    ).toEqual({ canGoBack: true, canGoForward: false });
    for (const message of [
      null,
      [],
      { type: "other", canGoBack: true, canGoForward: true },
      { type: "navigation-history", canGoBack: 1, canGoForward: false },
      { type: "navigation-history", canGoBack: false },
      { type: "navigation-history", canGoBack: false, canGoForward: "false" },
    ])
      expect(nativeNavigationHistory(message)).toBeNull();
  });
  it("hands off the same explicit resource while dropping only tray presentation", () => {
    const target = fixtureDocumentKey("a/b");
    const source = new URL("/families", "https://tools.example");
    source.searchParams.set("target", target);
    source.searchParams.set("thread", "chosen");
    source.searchParams.set("shell", "tray");
    source.hash = "parameter";
    const handed = new URL(fullWindowDestination(source.href, source.origin)!);
    expect(handed.pathname).toBe("/families");
    expect(handed.searchParams.get("target")).toBe(target);
    expect(handed.searchParams.get("thread")).toBe("chosen");
    expect(handed.searchParams.has("shell")).toBe(false);
    expect(handed.hash).toBe("#parameter");
    expect(fullWindowDestination("https://elsewhere.example/pea", source.origin)).toBeNull();
    expect(fullWindowDestination("/api/private", source.origin)).toBeNull();
  });
  it("mounts the Revit pane as the web app and nothing inside the strip", () => {
    expect(revitSurface("revit-pane")).toBe("revit-pane");
    expect(revitSurface("revit-strip")).toBe("revit-strip");
    for (const signal of [undefined, "web", "tray", "revit-palette", 1])
      expect(revitSurface(signal)).toBeNull();
    expect(appRouteMount("/families", "revit-pane")).toBe(appRouteMount("/families", "web"));
    expect(appRouteMount("/families", "web")).toBe("full");
    expect(appRouteMount("/", "revit-strip")).toBeUndefined();
  });
});
