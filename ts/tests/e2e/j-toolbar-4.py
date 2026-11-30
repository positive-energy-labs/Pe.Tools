"""J4: Page catalog icons and canonical acts, compared to the actual native Do palette."""

from urllib.parse import urlsplit
from toolbar_journey import main, until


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
    matches = {row["kind"]: row for row in rows if row["key"] in wanted.values()}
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


def live(j):
    native = j.native()
    page = j.browser("catalog")
    matches = catalog(j, page)
    with native.foreground():
        native.press(j.config["paletteButton"])
        palette = until(lambda: native.window(j.config["paletteWindow"]), "Do palette")
        for kind, row in matches.items():
            native.press(j.config["paletteSearch"], palette, "ControlType.Edit")
            native.keys(j.config["paletteQueries"][kind])
            observed = until(lambda: native.controls(row["title"], palette), row["title"])
            j.save(f"palette-{row['kind']}", observed)
            native.press(j.config["paletteClear"], palette)
        native.keys(["Escape"])
    with native.foreground():
        native.canvas()
        page.click(f'#catalog li[data-key="{matches["revit"]["key"]}"] button')
        dialog = until(lambda: native.window(j.config["postedDialog"]), "posted Revit command", 3)
        assert native.owned() == dialog
        j.save("revit", native.title(dialog))
        native.keys(["Escape"])
    open_destinations(j, matches)


if __name__ == "__main__":
    main("J4", fixture, live)
