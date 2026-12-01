"""J8: the shipped preview matches populated and gear-only native tiers."""

import json
from importlib import import_module

from toolbar_journey import main, until


def preview_matches(j, page, expected):
    rows = page.dom(".rv-panel", """panel => {
      const frames = [...panel.querySelectorAll("iframe")];
      const frame = frames[0];
      const doc = frame?.contentDocument;
      const gear = panel.querySelector(%s);
      return {
        tier: panel.querySelector(".rv-panel-title")?.innerText.trim(),
        frames: frames.length, href: doc?.location.href,
        marker: doc?.querySelector("[data-toolbar-witness]")?.textContent ?? null,
        height: frame?.getBoundingClientRect().height,
        scroll: doc?.body?.scrollHeight,
        gear: gear?.checkVisibility() === true,
        controls: panel.querySelectorAll(%s).length
      };
    }""" % (json.dumps(j.config["previewGear"]), json.dumps(j.config["previewControls"])))
    if len(rows) != len(expected) or {r.get("tier"): r["marker"] for r in rows} != expected:
        return None
    if any(not r["gear"] or r["frames"] != (1 if r["marker"] is not None else 0) for r in rows):
        return None
    assert all(r["controls"] == 1 for r in rows if r["marker"] is None), rows
    return rows


def browser(j, native=None):
    page = j.browser("browser")
    expected = j.config["markers"]
    assert set(expected) == {"Firm", "Project", "Mine"} and len(set(expected.values())) == 3
    unset = j.config["unsetTier"]
    assert unset in expected
    empty = {**expected, unset: None}
    preview = j.config["preview"]
    if native:
        ribbon = import_module("j-toolbar-1")
        with native.foreground():
            native.press("PE TOOLS", kind="ControlType.TabItem")
        ribbon.observe(j, native, expected, unset)
    remaining = None
    for label, markers in (("fresh", empty), ("all", expected), ("cleared", empty)):
        if native and label != "fresh":
            item = j.config["choosePage"] if label == "all" else "Clear toolbar Page"
            ribbon.change_tier(native, unset, item)
        if native and label != "all":
            ribbon.gear_only(j, native, unset)
        page.open(preview if native or label == "all" else j.config["unsetPreview"])
        rows = until(lambda: preview_matches(j, page, markers), f"{label} ribbon preview")
        frames = [r for r in rows if r["frames"] == 1]
        assert len({r["href"] for r in frames}) == len(frames), rows
        assert all(0 < r["height"] <= 70 and r["scroll"] <= r["height"] + 1 for r in frames), rows
        visible = {r["tier"]: r["href"] for r in frames if r["tier"] != unset}
        if remaining is None:
            remaining = visible
        if native:
            assert visible == remaining, {"before": remaining, "after": visible}
        j.save(f"{label}-ribbon", rows)
        page.evidence(j.ev / f"{label}-preview.png")


def live(j):
    browser(j, j.native())


if __name__ == "__main__":
    main("J8", browser, live)
