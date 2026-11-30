"""J1: three distinct tier Pages on the Pe tab, then omit one tier."""

from toolbar_journey import main, press_renderer, until

TIERS = ("Firm", "Project", "Mine")


def preview_panels(page):
    return dict(page.dom(".rv-panel", """panel => {
        const frame = panel.querySelector("iframe");
        const marker = frame?.contentDocument?.querySelector("[data-toolbar-witness]");
        return [frame?.title || panel.innerText.trim(), marker?.textContent ?? null];
    }"""))


def fixture(j):
    page = j.browser("browser")
    for phase in ("all", "unset"):
        spec = j.config[phase]
        page.open(spec["preview"])
        observed = until(lambda: preview_panels(page) == spec["markers"] and spec["markers"],
                         f"{phase} tier preview")
        j.save(phase, observed)


def live(j):
    native = j.native()
    with native.foreground():
        native.press("PE TOOLS", kind="ControlType.TabItem")
    observed = {}
    for tier in TIERS:
        assert native.controls(tier), f"No visible Revit panel named {tier}"
        page = j.browser(tier)
        marker = j.config["all"]["markers"][tier]
        observed[tier] = until(lambda: page.text("[data-toolbar-witness]") == [marker] and marker,
                               f"{tier} Page marker")
        page.evidence(j.ev / f"{tier}.png")
    assert len(set(observed.values())) == 3
    j.save("panels", observed)

    unset = j.config["unset"]
    removed = unset["tier"]
    assert removed in TIERS and unset["markers"] == {
        tier: value for tier, value in observed.items() if tier != removed
    }
    page = j.browser(removed)
    for control in unset["controls"]:
        press_renderer(native, page, control)
    until(lambda: not native.controls(removed), f"{removed} Revit panel to disappear")
    for tier, marker in unset["markers"].items():
        assert native.controls(tier), tier
        page = j.browser(tier)
        assert page.text("[data-toolbar-witness]") == [marker], tier
    j.save("after-unset", {"absent": removed, "remaining": unset["markers"]})


if __name__ == "__main__":
    main("J1", fixture, live)
