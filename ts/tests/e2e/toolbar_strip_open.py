"""Drive the strip's own open buttons and observe their destinations in the Revit pane."""

import json
import re
from urllib.request import urlopen

from toolbar_journey import require, until


def strip_opens(j, native):
    require(j.config.get("ownedDefaultBrowser"),
            "Strip open proof needs an isolated default browser to witness unexpected launches")
    port = int(j.config["externalBrowserPort"])
    j.verify_debugger(port, False)

    def external_tabs():
        j.verify_debugger(port, False)
        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as response:
            return sorted((t["id"], t["url"]) for t in json.load(response) if t["type"] == "page")

    strip = j.browser("stripOpener")
    strip.send("Page.enable")
    original = strip.send("Page.getNavigationHistory")
    origin = strip.read("performance.timeOrigin")
    marker = j.config["stripOpenWitness"]
    assert strip.text("[data-toolbar-witness]") == [marker]
    strip.top_navigations.clear()
    pane_title = j.config["paneTitle"]

    def pane_visible():
        return [row for row in native.controls(pane_title) if row["pid"] == native.pid]

    seed = j.config["paneSeed"]
    strip_port = j.config["stripOpener"]["port"]
    destinations = j.config["stripDestinations"]
    for name in (seed, destinations["page"]["pane"], destinations["route"]["pane"]):
        browser = j.config[name]
        assert browser["webview"] and browser["port"] == strip_port

    tabs = external_tabs()
    strip.click("#seed-pane button")
    until(pane_visible, "fixture Page opens the Revit pane for setup")
    pane = j.browser(seed)
    surface = "window.__PE_SURFACE__"
    assert pane.read(surface) == "revit-pane"
    assert external_tabs() == tabs, "The pane setup opened the external browser"

    def open_from_strip(kind, label, start, exact=None):
        spec = destinations[kind]
        target = re.compile(j.config[spec["pane"]]["target"])
        if pane_visible():
            with native.foreground():
                native.press(j.config["hidePane"], renderer=True)
        until(lambda: not pane_visible(), "pane is hidden before the strip act")
        before = pane.read("location.href")
        assert before == start and not target.fullmatch(before), (label, start, before)
        tabs = external_tabs()
        j.save(f"strip-open-{label}-before", {"pane": before, "visible": False})

        strip.click(spec["control"])
        until(pane_visible, f"{label} opens the hidden Revit pane")

        def rendered():
            href = pane.read("location.href")
            if (target.fullmatch(href) and (exact is None or href == exact)
                    and spec["text"] in pane.text(spec["marker"])):
                return href

        after = until(rendered, f"{label} destination rendered at its address in the pane")
        assert pane.read(surface) == "revit-pane"
        assert strip.send("Page.getNavigationHistory") == original
        assert strip.read("performance.timeOrigin") == origin
        assert strip.text("[data-toolbar-witness]") == [marker]
        assert strip.top_navigations == [], strip.top_navigations
        assert external_tabs() == tabs, f"The strip opened the external browser for {label}"
        j.save(f"strip-open-{label}", {"pane": after, "content": spec["text"],
                                      "strip": strip.read("location.href"), "documentStart": origin})
        pane.evidence(j.ev / f"strip-open-{label}.png")
        return after

    page = open_from_strip("page", "page", pane.read("location.href"))
    tool = open_from_strip("route", "route", page)
    document_start = pane.read("performance.timeOrigin")
    # Reproduce a client-side move without reloading or replacing the pane's document.
    moved = pane.read("""(() => {
      history.pushState(null, "", "/__toolbar-journey-moved-pane__");
      return location.href;
    })()""")
    assert moved != tool and pane.read("performance.timeOrigin") == document_start
    open_from_strip("route", "route-reopen", moved, exact=tool)
