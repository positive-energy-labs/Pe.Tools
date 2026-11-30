"""J9: open the registered pane, share the strip browser, and keep the pane alive across hide/show."""

from toolbar_journey import main, until


def fixture(j):
    pane = j.browser("browser")
    pane.open(j.config["paneContent"])
    content = until(lambda: pane.text(j.config["paneMarker"]), "pane destination UI in fixture browser")
    j.save("fixture-pane-content", content)


def open_pane(j, native):
    with native.foreground():
        native.press(j.config["openPane"])
    until(lambda: native.controls(j.config["paneTitle"]), "registered dockable pane")


def live(j):
    native = j.native()
    strip_spec, pane_spec = j.config["strip"], j.config["pane"]
    assert strip_spec["webview"] and pane_spec["webview"]
    assert strip_spec["port"] == pane_spec["port"], "Strip and pane must share the observed WebView2 listener"
    strip = j.browser("strip")
    assert strip.text("[data-toolbar-witness]") == [j.config["stripWitness"]]
    open_pane(j, native)
    pane = j.browser("pane")
    title = j.config["paneTitle"]
    marker = j.config["paneMarker"]
    assert until(lambda: pane.text(marker), "pane host content")
    before = pane.read("performance.timeOrigin")
    pane.evidence(j.ev / "pane-before.png")
    with native.foreground():
        native.press(j.config["hidePane"])
    until(lambda: not native.controls(title), "dockable pane hides")
    open_pane(j, native)
    assert pane.read("performance.timeOrigin") == before, "Pane document was replaced during hide/show"
    assert pane.text(marker)
    assert strip.text("[data-toolbar-witness]") == [j.config["stripWitness"]]
    pane.evidence(j.ev / "pane-after.png")
    j.save("shared-browser", {"pid": j.verify_debugger(strip_spec["port"], True),
                             "port": strip_spec["port"], "paneTimeOrigin": before})


if __name__ == "__main__":
    main("J9", fixture, live)
