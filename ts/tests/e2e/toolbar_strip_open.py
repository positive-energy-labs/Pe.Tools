"""Drive the strip's own open buttons and observe their destinations in the Revit pane."""

import json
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

    for kind in ("page", "route"):
        if pane_visible():
            with native.foreground():
                native.press(j.config["hidePane"], renderer=True)
        until(lambda: not pane_visible(), "pane is hidden before the strip act")
        tabs = external_tabs()
        spec = j.config["stripDestinations"][kind]
        target = spec["pane"]
        browser = j.config[target]
        assert browser["webview"] and browser["port"] == j.config["stripOpener"]["port"]
        strip.click(spec["control"])
        until(pane_visible, f"{kind} opens the hidden Revit pane")
        pane = j.browser(target)
        text = until(lambda: spec["text"] in pane.text(spec["marker"])
                     and spec["text"], f"{kind} destination rendered in the pane")
        assert strip.send("Page.getNavigationHistory") == original
        assert strip.read("performance.timeOrigin") == origin
        assert strip.text("[data-toolbar-witness]") == [marker]
        assert strip.top_navigations == [], strip.top_navigations
        assert external_tabs() == tabs, f"The strip opened the external browser for {kind}"
        j.save(f"strip-open-{kind}", {"pane": pane.read("location.href"), "content": text,
                                      "strip": strip.read("location.href"), "documentStart": origin})
        pane.evidence(j.ev / f"strip-open-{kind}.png")
