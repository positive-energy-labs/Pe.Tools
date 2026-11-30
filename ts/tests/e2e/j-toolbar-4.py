"""J4: Page catalog icons and canonical acts, compared to the actual native Do palette."""

import json
import re
from urllib.parse import urlsplit
from urllib.request import urlopen
from toolbar_journey import main, require, until
from toolbar_strip_open import strip_opens


def catalog(j, page, *, bound=True):
    page.click("#find")
    rows = until(lambda: page.dom("#catalog[data-settled] li[data-kind]", """el => ({
      key: el.dataset.key, title: el.querySelector("button").innerText, kind: el.dataset.kind,
      image: el.querySelector("img")?.src,
      loaded: (el.querySelector("img")?.naturalWidth ?? 0) > 0
    })"""), "catalog rows rendered by pe.find")
    keys = [row["key"] for row in rows]
    assert len(keys) == len(set(keys)), keys
    wanted = j.config["keys"]
    assert set(wanted) == {"revit", "route", "page"}
    assert page.dom("#catalog", "el => el.dataset.binding") == ["document" if bound else "none"]
    if not bound:
        wanted = {kind: wanted[kind] for kind in ("route", "page")}
    matches = {}
    for kind, key in wanted.items():
        selected = [row for row in rows if row["key"] == key]
        assert len(selected) == 1, {"expected": key, "observed": keys}
        matches[kind] = selected[0]
        assert selected[0]["kind"] == ("tool" if kind == "route" else kind), selected[0]
    assert set(matches) == set(wanted), {"observed": keys, "wanted": wanted}
    if bound:
        icon = matches["revit"]
        assert icon["image"] and urlsplit(icon["image"]).netloc == urlsplit(page.read("location.href")).netloc
        until(lambda: page.dom(f'#catalog li[data-key="{icon["key"]}"] img',
                               "img => img.naturalWidth > 0") == [True], "ribbon image decodes")
    return j.save("catalog-bound" if bound else "catalog-unbound", matches)


def open_destinations(j, matches):
    source = j.browser("unboundCatalog")
    address = source.read("location.href")
    for kind in ("route", "page"):
        unbound = catalog(j, source, bound=False)
        assert unbound[kind]["key"] == matches[kind]["key"]
        source.click(f'#catalog li[data-key="{unbound[kind]["key"]}"] button')
        destination = j.browser(kind)
        marker = j.config["destinationMarkers"][kind]
        text = until(lambda: destination.text(marker), f"{kind} destination UI")
        j.save(kind, text)
        if kind == "route" and source.read("location.href") != address:
            source.open(address)


def fixture(j):
    page = j.browser("catalog")
    matches = catalog(j, page)
    open_destinations(j, matches)


def open_palette(j, native):
    with native.foreground():
        current = native.window(j.config["paletteWindow"])
        if current:
            return current
        native.press("PE TOOLS", kind="ControlType.TabItem")
        native.press(j.config["paletteButton"])
        return until(lambda: native.window(j.config["paletteWindow"]), "Do palette")


def search(j, native, palette, title, query):
    native.activate(palette)
    assert native.owned() == palette
    native.press(j.config["paletteSearch"], palette, "ControlType.Edit")
    native.keys(["Control+A", "Backspace", *query])
    return until(lambda: native.controls(title, palette), title)


def read_model(page):
    page.click("#read-palette-model")
    result = until(lambda: page.text("#palette-model[data-settled]"), "independent Revit model read")
    row, = result
    facts = json.loads(row)
    assert "opening" in facts and "projectName" in facts and "view" in facts, facts
    return facts


def check_icon(j, native, palette, title):
    from PIL import ImageGrab

    def rendered():
        native.owned()
        rows = native.controls(title, palette)
        if len(rows) != 1:
            return None
        x, top, _, bottom = rows[0]["bounds"]
        middle = (top + bottom) / 2
        image = ImageGrab.grab(bbox=tuple(round(value) for value in
            (x - 64, middle - 16, x + 2, middle + 16)), all_screens=True).convert("RGB")
        colors = image.getcolors(maxcolors=image.width * image.height)
        counts = {color: count for count, color in colors}
        if all(counts.get(color, 0) >= 8 for color in ((255, 0, 255), (0, 255, 255))):
            return image
        return None

    image = until(rendered, "magenta and cyan pixels from the authored SVG")
    image.save(j.ev / "palette-svg-pixels.png")


def native_destinations(j, native, matches):
    for kind in ("route", "page"):
        spec = j.config[f"native{kind.title()}"]
        port = int(spec["port"])
        j.verify_debugger(port, False)
        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as response:
            assert not any(re.fullmatch(spec["target"], row["url"]) for row in json.load(response)), (
                f"Close the prior native {kind} destination before the drive")
        title = matches[kind]["title"]
        palette = open_palette(j, native)
        with native.foreground():
            search(j, native, palette, title, j.config["paletteQueries"][kind])
            native.press(title, palette)
            native.keys(["Enter"])
        destination = j.browser(f"native{kind.title()}")
        marker = j.config["destinationMarkers"][kind]
        observed = until(lambda: destination.text(marker), f"native {kind} destination UI")
        j.save(f"native-{kind}", observed)
        destination.send("Page.close")


def native_post(j, native, matches, readback):
    title = matches["revit"]["title"]
    view_check = j.config["viewSwitch"]
    with native.foreground():
        native.press(view_check["fromTab"], kind="ControlType.TabItem")
    before = read_model(readback)
    assert before["view"] == view_check["fromView"], before
    palette = open_palette(j, native)
    with native.foreground():
        observed = search(j, native, palette, title, j.config["paletteQueries"]["revit"])
        j.save("palette-revit", observed)
        refused = f'prefix:{view_check["refusal"]}'
        assert not native.controls(refused, palette), "A prior command refusal is still visible"
        assert not native.window(j.config["postedDialog"])
        native.press(title, palette)
        native.keys(["Enter"])
        refusal = until(lambda: native.controls(refused, palette), "live refusal from native Do")
        assert not native.window(j.config["postedDialog"]), "Unavailable command still opened"
        j.save("native-post-refusal", refusal)
        native.press(view_check["toTab"], kind="ControlType.TabItem")
        assert native.window(j.config["paletteWindow"]) == palette, "Palette closed during view switch"
        after = read_model(readback)
        assert after["opening"] == before["opening"] and after["view"] == view_check["toView"], after
        native.activate(palette)
        assert native.owned() == palette
        until(lambda: native.controls(title, palette), "command remains in the same palette")
        j.save("same-opening-view-switch", {"before": before, "after": after, "palette": palette})
        native.press(title, palette)
        native.keys(["Enter"])
        dialog = until(lambda: native.window(j.config["postedDialog"]), "native palette posts Revit command", 5)
        assert native.owned() == dialog
        j.save("native-revit-post", native.title(dialog))
        native.keys(["Escape"])


def native_script(j, native, readback):
    title = "Write palette witness project name"
    expected = "Toolbar palette full witness"
    before = read_model(readback)
    assert before["projectName"] != expected
    ids = set()
    for mode, key, name in (("safe", "Enter", before["projectName"]), ("full", "Control+Enter", expected)):
        palette = open_palette(j, native)
        with native.foreground():
            native.activate(palette)
            native.press("Scripts", palette, "ControlType.TabItem")
            search(j, native, palette, title, "Write palette witness")
            if mode == "safe":
                check_icon(j, native, palette, title)
            native.press(title, palette)
            native.keys([key])
        label = f"Completed {title}. Receipt "
        candidates = until(lambda: [r["name"] for r in native.controls(f"prefix:{label}", palette)
                                    if r["name"].removeprefix(label) not in ids], f"{mode} script receipt", 45)
        receipt, = candidates
        receipt_id = receipt.removeprefix(label)
        assert receipt_id
        ids.add(receipt_id)
        facts = read_model(readback)
        assert facts["opening"] == before["opening"] and facts["projectName"] == name, facts
        j.save(f"native-script-{mode}", {"receipt": receipt, "readback": facts})
    with native.foreground():
        native.activate(palette)
        native.keys(["Escape"])


def live(j):
    native = j.native()
    require(j.config.get("ownedDefaultBrowser"),
            "Native opens require an isolated browser that receives the default-browser launch")
    readback = j.browser("readback")
    config = j.config
    native_matches = {kind: {"title": config["nativeTitles"][kind]} for kind in config["keys"]}
    native_post(j, native, native_matches, readback)
    native_destinations(j, native, native_matches)
    native_script(j, native, readback)
    page = j.browser("catalog")
    matches = catalog(j, page)
    assert {kind: row["title"] for kind, row in matches.items()} == config["nativeTitles"]
    with native.foreground():
        native.canvas()
        page.click(f'#catalog li[data-key="{matches["revit"]["key"]}"] button')
        dialog = until(lambda: native.window(j.config["postedDialog"]), "posted Revit command", 3)
        assert native.owned() == dialog
        j.save("revit", native.title(dialog))
        native.keys(["Escape"])
    open_destinations(j, matches)
    strip_opens(j, native)


if __name__ == "__main__":
    main("J4", fixture, live)
