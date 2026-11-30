"""J8: the shipped preview renders three live tier Pages inside the Revit facsimile."""

from toolbar_journey import main, press_renderer, until


def browser(j, native=None):
    page = j.browser("browser")
    expected = j.config["markers"]
    assert set(expected) == {"Firm", "Project", "Mine"} and len(set(expected.values())) == 3
    read = """.rv-panel iframe"""
    observation = """frame => {
      const body = frame.contentDocument?.body;
      return { tier: frame.title, href: frame.contentWindow?.location.href,
        marker: body?.querySelector("[data-toolbar-witness]")?.textContent,
        height: frame.getBoundingClientRect().height, scroll: body?.scrollHeight ?? 0 };
    }"""
    unset = j.config["unsetTier"]
    assert unset in expected
    preview = j.config["preview"]
    unset_preview = preview if native else j.config["unsetPreview"]
    for label, address, markers in (
        ("all", preview, expected),
        ("unset", unset_preview, {k: v for k, v in expected.items() if k != unset}),
    ):
        if native and label == "unset":
            strip = j.browser("unsetStrip")
            assert strip.text("[data-toolbar-witness]") == [expected[unset]], unset
            for control in j.config["unsetControls"]:
                press_renderer(native, strip, control)
            until(lambda: not native.controls(unset), "unset strip panel disappears")
        page.open(address)
        rows = until(lambda: frame_rows(page, read, observation, markers), f"{label} preview frames")
        assert len({row["href"] for row in rows}) == len(markers), rows
        assert len(page.dom(".rv-panel", "el => el.innerText")) == len(markers)
        assert all(0 < row["height"] <= 70 and row["scroll"] <= row["height"] + 1 for row in rows), rows
        j.save(f"{label}-ribbon-frames", rows)
        page.evidence(j.ev / f"{label}-preview.png")


def frame_rows(page, selector, observation, expected):
    rows = page.dom(selector, observation)
    return rows if len(rows) == len(expected) and {r["tier"]: r.get("marker") for r in rows} == expected else None


def live(j):
    browser(j, j.native())


if __name__ == "__main__":
    main("J8", browser, live)
