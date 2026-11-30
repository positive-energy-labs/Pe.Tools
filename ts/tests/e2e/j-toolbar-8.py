"""J8: the shipped preview renders three live tier Pages inside the Revit facsimile."""

from toolbar_journey import main, until


def browser(j):
    page = j.browser("browser")
    page.open(j.config["preview"])
    expected = j.config["markers"]
    assert set(expected) == {"Firm", "Project", "Mine"} and len(set(expected.values())) == 3
    read = """.rv-panel iframe"""
    observation = """frame => {
      const body = frame.contentDocument?.body;
      return { tier: frame.title, href: frame.contentWindow?.location.href,
        marker: body?.querySelector("[data-toolbar-witness]")?.textContent,
        height: frame.getBoundingClientRect().height, scroll: body?.scrollHeight ?? 0 };
    }"""
    rows = until(lambda: frame_rows(page, read, observation, expected), "three live preview frames")
    assert len({row["href"] for row in rows}) == 3, rows
    assert all(0 < row["height"] <= 70 and row["scroll"] <= row["height"] + 1 for row in rows), rows
    j.save("ribbon-frames", rows)
    page.evidence(j.ev / "preview.png")


def frame_rows(page, selector, observation, expected):
    rows = page.dom(selector, observation)
    return rows if len(rows) == 3 and {r["tier"]: r.get("marker") for r in rows} == expected else None


def live(j):
    j.native()
    browser(j)


if __name__ == "__main__":
    main("J8", browser, live)
