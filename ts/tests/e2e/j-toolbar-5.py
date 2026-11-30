"""J5: bind two distinct native items and prove per-item dispatch before and after cold restart."""

import re
from xml.etree import ElementTree
from toolbar_journey import main, protected_shortcuts, shortcut_rows, until


def fixture(j):
    page = j.browser("catalog")
    page.click("#find")
    for item in j.config["items"]:
        selector = f'#catalog li[data-key="{item["key"]}"] button'
        assert until(lambda: page.text(selector), item["key"]) == [item["title"]]
    j.save("fixture-catalog", [item["key"] for item in j.config["items"]])


def bind(j, native, item):
    with native.foreground():
        native.press(j.config["paletteButton"])
        palette = until(lambda: native.window(j.config["paletteWindow"]), "Do palette")
        native.press(j.config["paletteSearch"], palette, "ControlType.Edit")
        native.keys(item["query"])
        native.press(item["title"], palette)
        native.press(j.config["giveShortcut"], palette)
        editor = j.config.get("editorWindow")
        handle = until(lambda: native.window(editor), "shortcut editor") if editor else palette
        native.press(j.config["shortcutEntry"], handle, "ControlType.Edit")
        native.keys(item["shortcut"])
        native.press(j.config["shortcutAdd"], handle)
        if editor:
            until(lambda: native.owned() == palette, "return to palette")
        native.keys(["Escape"])


def xml_bindings(j, before, after, items, label):
    rows = list(ElementTree.fromstring(after))
    target_ids = []
    for item in items:
        encoded = item["key"].encode().hex().upper()
        target_rows = [row for row in rows if encoded in row.get("CommandId", "").upper()]
        assert len(target_rows) == 1, {"target": item["key"], "rows": [r.attrib for r in target_rows]}
        attrib = target_rows[0].attrib
        assert attrib.get("Shortcuts") == item["shortcut"], attrib
        target_ids.append(attrib["CommandId"])
    old = shortcut_rows(before, target_ids)
    new = shortcut_rows(after, target_ids)
    j.save(label, {"ids": target_ids, "otherCount": new.total(),
                   "lost": list((old - new).items()), "gained": list((new - old).items())})
    assert new == old, "INTEGRITY HOLD: unrelated shortcut rows changed"


def dispatch(j, native, items, phase):
    observed = {}
    with native.foreground():
        native.canvas()
        for item in items:
            assert not any(native.window(other["dialog"]) for other in items)
            native.keys(item["shortcut"])
            dialog = until(lambda: native.window(item["dialog"]), f"actual {item['title']} dialog", 3)
            assert native.owned() == dialog
            observed[item["key"]] = native.title(dialog)
            native.keys(["Escape"])
            until(lambda: native.owned() == native.main, "drawing after shortcut dispatch", 3)
        native.visibility()
    assert len(set(observed.values())) == len(items), observed
    j.save(phase, {"pid": native.pid, "dispatch": observed})


def live(j):
    items = j.config["items"]
    assert len(items) == 2
    for field in ("key", "shortcut", "dialog"):
        assert len({item[field] for item in items}) == 2, field
    assert all(item["key"].startswith("revit:") and re.fullmatch("[A-Z]{2}", item["shortcut"])
               for item in items)
    native = j.native()
    with protected_shortcuts(j) as (profile, original):
        occupied = {key for row in ElementTree.fromstring(original)
                    for key in row.get("Shortcuts", "").split("#") if key}
        assert not any(key.startswith(item["shortcut"]) or item["shortcut"].startswith(key)
                       for item in items for key in occupied), "Use two free two-key bindings"
        for i, item in enumerate(items):
            bind(j, native, item)
            xml_bindings(j, original, profile.read_bytes(), items[:i + 1], f"after-add-{i + 1}")
        dispatch(j, native, items, "before-cold-start")
        native = j.restart()
        # Native keys come first. Do not open discovery, the palette, or the shortcuts dialog.
        dispatch(j, native, list(reversed(items)), "after-cold-start")
        xml_bindings(j, original, profile.read_bytes(), items, "after-cold-xml")


if __name__ == "__main__":
    main("J5", fixture, live)
