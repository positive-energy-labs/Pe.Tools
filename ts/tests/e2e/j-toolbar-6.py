"""J6: a Revit shortcut reaches the named Page input, and Enter returns to the drawing."""

import re
from xml.etree import ElementTree
from toolbar_journey import accept, main, protected_shortcuts, require, until


def assign_focus_shortcut(j, native):
    spec = j.config["focusShortcut"]
    assert re.fullmatch("[A-Z]{2}", spec["keys"])
    assert spec["command"] in {f"Focus {tier} toolbar" for tier in ("Firm", "Project", "Mine")}
    with native.foreground():
        native.canvas()
        native.keys("KS")
        dialog = until(lambda: native.window("Keyboard Shortcuts"), "Revit Keyboard Shortcuts dialog", 3)
        assert native.owned() == dialog
        native.press(spec["search"], dialog, "ControlType.Edit")
        native.keys(["F", "o", "c", "u", "s"])
        native.press(spec["command"], dialog)
        native.press(spec["entry"], dialog, "ControlType.Edit")
        native.keys(spec["keys"])
        native.press(spec["assign"], dialog)
        native.press("OK", dialog)
        until(lambda: native.owned() == native.main, "drawing after Shortcut OK", 3)


def focused(page, selector):
    return page.dom(selector, """el => el.getRootNode().activeElement === el
      && el.ownerDocument.hasFocus()""") == [True]


def fixture(j):
    page = j.browser("browser")
    page.click("[data-pe-focus]")
    page.send("Input.dispatchKeyEvent", type="keyDown", key="Enter", code="Enter",
              windowsVirtualKeyCode=13)
    page.send("Input.dispatchKeyEvent", type="keyUp", key="Enter", code="Enter",
              windowsVirtualKeyCode=13)
    j.save("receipt", receipt(j, page))


def receipt(j, page):
    return until(lambda: [row for row in page.text(j.config["receipt"])
                          if j.config["result"] in row], "Enter act receipt", 45)


def live(j):
    native = j.native()
    selector = "[data-pe-focus]"
    spec = j.config["strip"]
    port = int(spec["port"])
    require(spec.get("webview"), "J6 requires the owned Revit WebView2 debugger")

    def debugger_listening():
        return any(row["port"] == port for row in accept.listeners())

    with protected_shortcuts(j) as (_, original):
        assert_free(j, original)
        assign_focus_shortcut(j, native)
        tabs = [row for row in native.controls("PE TOOLS") if row["kind"] == "ControlType.TabItem"]
        require(len(tabs) == 1 and tabs[0]["selected"] is False and not debugger_listening(),
                "Use a fresh Revit session with PE TOOLS unselected and its WebView2 debugger not started")
        j.save("before-first-shortcut", {"tab": tabs[0], "debuggerListening": False})
        with native.foreground():
            drawing = native.canvas()
            native.keys(j.config["focusShortcut"]["keys"])
            until(debugger_listening, "first shortcut starts the strip WebView2")
            page = j.browser("strip")
            until(lambda: focused(page, selector), "first shortcut focuses the cold Page", 5)
            first_focus = native.focus()
            assert first_focus and first_focus != drawing, "Keyboard focus stayed in the drawing"
            j.save("cold-focus", {"drawingHwnd": drawing, "inputHwnd": first_focus})

        assert not any(j.config["result"] in row for row in page.text(j.config["receipt"]))
        with native.foreground():
            drawing = native.canvas()
            native.keys(j.config["focusShortcut"]["keys"])
            until(lambda: focused(page, selector), "the named Page input to take focus", 3)
            assert native.focus() != drawing, "Keyboard focus is still in the drawing"
            native.keys(["Enter"])
            until(lambda: native.focus() == drawing, "keyboard back in drawing after Enter", 3)
            native.visibility()
        j.save("receipt", receipt(j, page))


def assert_free(j, original):
    keys = j.config["focusShortcut"]["keys"]
    occupied = {key for row in ElementTree.fromstring(original)
                for key in row.get("Shortcuts", "").split("#") if key}
    assert not any(key.startswith(keys) or keys.startswith(key) for key in occupied), keys


if __name__ == "__main__":
    main("J6", fixture, live)
