"""J2: trusted pe-do click, observed busy and its own script result, then real VV."""

import json
from toolbar_journey import main, until
from toolbar_strip_open import strip_opens


def prepare(j, page):
    selector = j.config["button"]
    receipt = j.config["receipt"]
    assert len(page.dom(selector, "el => el.tagName")) == 1
    assert not any(j.config["result"] in value for value in page.text(receipt))
    # Observe before the trusted click so a busy state lasting one render is still recorded.
    page.read("""(() => {
      const roots = [];
      function visit(root) {
        roots.push(root);
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) visit(el.shadowRoot);
          if (el.contentDocument) visit(el.contentDocument);
        }
      }
      visit(document);
      const sample = () => roots.some(root => !!root.querySelector(%s));
      if (sample()) throw Error("Control busy before input");
      window.__toolbarBusy = false;
      const mark = () => { window.__toolbarBusy ||= sample(); };
      for (const root of roots)
        new MutationObserver(mark).observe(root, {attributes: true, subtree: true, childList: true});
    })()""" % json.dumps(j.config["busy"]))
    return selector, receipt


def check(j, page, receipt):
    expected = j.config["result"]
    rows = until(lambda: [t for t in page.text(receipt) if expected in t],
                 "the script's receipt", 45)
    assert len(rows) == 1 and page.read("window.__toolbarBusy === true"), rows
    detail = json.loads(rows[0])
    assert detail["state"] == "succeeded" and detail["receipt"]["id"], detail
    j.save("receipt", {"busy": True, "event": detail})
    page.evidence(j.ev / "receipt.png")


def fixture(j):
    page = j.browser("browser")
    button, receipt = prepare(j, page)
    page.click(button)
    check(j, page, receipt)


def live(j):
    native = j.native()
    page = j.browser("strip")
    button, receipt = prepare(j, page)
    with native.foreground():
        drawing = native.canvas()
        native.press(j.config["nativeFocusInput"])
        until(lambda: native.focus() != drawing, "keyboard focus in WebView2", 3)
        assert page.dom("[data-toolbar-focus-probe]",
                        "el => el.getRootNode().activeElement === el && el.ownerDocument.hasFocus()") == [True]
        native.press(j.config["nativeButton"], kind="ControlType.Button")
        until(lambda: native.focus() == drawing, "drawing focus after pe-do", 3)
        native.visibility()
    check(j, page, receipt)
    strip_opens(j, native)


if __name__ == "__main__":
    main("J2", fixture, live)
