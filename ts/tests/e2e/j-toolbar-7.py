"""J7: use the shipped starter Page to filter and post by physical Revit shortcut and Enter."""

import re
import time
from toolbar_journey import main, protected_shortcuts, until
from importlib import import_module

focus = import_module("j-toolbar-6")


def matching(j, page):
    return [label for label in page.text(j.config["matches"])
            if label.strip() == j.config["commandTitle"]]


def fixture(j):
    page = j.browser("browser")
    page.click("[data-pe-focus]")
    page.send("Input.insertText", text=j.config["query"])
    j.save("fixture-filter", until(lambda: matching(j, page), "command match from fixture catalog"))


def live(j):
    native = j.native()
    page = j.browser("starter")
    selector = "[data-pe-focus]"
    query = j.config["query"]
    assert re.fullmatch("[a-zA-Z0-9]{2,}", query)
    with protected_shortcuts(j) as (_, original):
        focus.assert_free(j, original)
        focus.assign_focus_shortcut(j, native)
        with native.foreground():
            native.canvas()
            native.keys(j.config["focusShortcut"]["keys"])
            until(lambda: focus.focused(page, selector), "starter command input focus", 3)
            before = page.text(j.config["matches"])
            assert page.dom(selector, "el => el.value") == [""]
            started = time.monotonic()
            native.keys(query)
            after = until(lambda: matching(j, page) and page.text(j.config["matches"]) != before
                          and page.text(j.config["matches"]), "filtered command list", 3)
            assert after.count(j.config["commandTitle"]) == 1
            assert after[0] == j.config["commandTitle"], after
            j.save("filter", {"before": before, "after": after, "elapsedMs": (time.monotonic() - started) * 1000})
            assert not native.window(j.config["postedDialog"]), "Command opened before Enter"
            native.keys(["Enter"])
            dialog = until(lambda: native.window(j.config["postedDialog"]), "command posted by Enter", 3)
            assert native.owned() == dialog
            j.save("post", native.title(dialog))
            native.keys(["Escape"])
            until(lambda: native.owned() == native.main, "drawing on modal dismissal", 3)
            native.visibility()


if __name__ == "__main__":
    main("J7", fixture, live)
