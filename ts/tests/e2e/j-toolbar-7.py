"""J7: use the shipped starter Page to filter and post by physical Revit shortcut and Enter."""

import re
import json
from statistics import median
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


def measure(page, query, matches, title):
    installed = page.dom("[data-pe-focus]", """el => {
      const [query, selector, title] = %s;
      const doc = el.ownerDocument;
      const win = doc.defaultView;
      let started;
      window.__toolbarFilter = [];
      el.addEventListener("input", event => {
        started = event.isTrusted && el.value === query ? win.performance.now() : undefined;
      }, true);
      new win.MutationObserver(() => {
        if (started === undefined) return;
        const rows = [...doc.querySelectorAll(selector)].filter(row => row.getClientRects().length);
        if (rows[0]?.innerText.trim() !== title) return;
        window.__toolbarFilter.push(win.performance.now() - started);
        started = undefined;
      }).observe(doc.body, {subtree:true, childList:true, attributes:true, characterData:true});
      return true;
    }""" % json.dumps([query, matches, title]))
    assert installed == [True], installed


def geometry(page, selector, matches):
    rows = page.dom(f"{selector}, {matches}", """el => {
      const doc = el.ownerDocument;
      const r = el.getBoundingClientRect();
      const root = doc.documentElement;
      return {top:r.top, bottom:r.bottom, left:r.left, right:r.right,
        height:root.clientHeight, width:root.clientWidth,
        scroll:Math.max(root.scrollHeight, doc.body.scrollHeight)};
    }""")
    assert len(rows) > 1 and all(0 < r["height"] <= 70 and r["scroll"] <= r["height"]
                                and 0 <= r["top"] < r["bottom"] <= r["height"]
                                and 0 <= r["left"] < r["right"] <= r["width"] for r in rows), rows
    return rows


def observe_press(page, selector):
    return page.read("""(() => {
      const row = document.querySelector(%s);
      const input = document.querySelector("[data-pe-focus]");
      const option = document.getElementById(input?.getAttribute("aria-activedescendant") ?? "");
      if (!row || !option?.contains(row)) return null;
      const events = [];
      window.__toolbarPress = () => {
        const status = row.querySelector('[role="status"]');
        return {events, retained: row.isConnected, state: row.dataset.state,
          status: status?.checkVisibility() ? status.innerText.trim() : ""};
      };
      document.addEventListener("pe-do", ({detail, target}) => {
        events.push({selected: target === row, key: detail.key,
          state: detail.state, result: detail.receipt?.result});
      }, true);
      return {key: row.getAttribute("key"), state: row.dataset.state};
    })()""" % json.dumps(selector))


def settled_press(page, key):
    observation = page.read("window.__toolbarPress()")
    events = observation["events"]
    if not events:
        return None
    assert events == [{
        "selected": True,
        "key": key,
        "state": "succeeded",
        "result": {"kind": "posted", "commandId": key.removeprefix("revit:")},
    }], events
    assert observation["retained"] and observation["state"] == "succeeded" and observation["status"], observation
    return observation


def live(j):
    native = j.native()
    page = j.browser("starter")
    selector = "[data-pe-focus]"
    query = j.config["query"]
    assert re.fullmatch("[a-zA-Z0-9]{2,}", query)
    measure(page, query, j.config["matches"], j.config["commandTitle"])
    with protected_shortcuts(j) as (_, original):
        focus.assert_free(j, original)
        focus.assign_focus_shortcut(j, native)
        with native.foreground():
            drawing = native.canvas()
            native.keys(j.config["focusShortcut"]["keys"])
            until(lambda: focus.focused(page, selector), "starter command input focus", 3)
            native.keys(["Escape"])
            until(lambda: native.focus() == drawing, "Escape restores drawing focus", 3)
            native.visibility()
            native.keys(j.config["focusShortcut"]["keys"])
            until(lambda: focus.focused(page, selector), "starter focus after Escape", 3)
            before = page.text(j.config["matches"])
            assert page.dom(selector, "el => el.value") == [""]
            for trial in range(1, 6):
                native.keys(query)
                samples = until(lambda: page.read("window.__toolbarFilter.length") == trial
                                and page.read("window.__toolbarFilter"), "rendered filter update", 3)
                if trial < 5:
                    native.keys(["Backspace"] * len(query))
                    until(lambda: page.text(j.config["matches"]) == before, "clear filter", 3)
            after = page.text(j.config["matches"])
            assert after != before, after
            assert after.count(j.config["commandTitle"]) == 1
            assert after[0] == j.config["commandTitle"], after
            j.save("filter", {"before": before, "after": after, "elapsedMs": samples,
                              "medianMs": median(samples), "geometry": geometry(page, selector, j.config["matches"])})
            assert median(samples) <= 150, samples
            selected = observe_press(page, j.config["matches"])
            assert selected and selected["key"].startswith("revit:") and selected["state"] == "ready", selected
            assert not native.window(j.config["postedDialog"]), "Command opened before Enter"
            native.keys(["Enter"])
            dialog = until(lambda: native.window(j.config["postedDialog"]), "command posted by Enter", 3)
            assert native.owned() == dialog
            j.save("post", native.title(dialog))
            native.keys(["Escape"])
            until(lambda: native.owned() == native.main, "drawing on modal dismissal", 3)
            ack = until(lambda: settled_press(page, selected["key"]),
                        "one posted acknowledgement and visible command settlement")
            j.save("command-ack", ack)
            native.visibility()


if __name__ == "__main__":
    main("J7", fixture, live)
