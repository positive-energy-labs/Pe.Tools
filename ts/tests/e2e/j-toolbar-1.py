"""J1: a fresh unset tier shows only its gear. Choose, then clear its Page."""

from importlib import import_module

from toolbar_journey import main, until

TIERS = ("Firm", "Project", "Mine")


def fixture(j):
    import_module("j-toolbar-8").browser(j)


def gear_name(tier):
    return f"{tier} toolbar settings"


def change_tier(native, tier, menu_item):
    with native.foreground():
        native.press(gear_name(tier), kind="ControlType.Button", renderer=True)
        native.press(menu_item, kind="ControlType.MenuItem", renderer=True)


def gear_only(j, native, tier):
    gear = until(lambda: native.controls(tier) and native.controls(gear_name(tier)),
                 f"{tier} gear-only panel")
    until(lambda: not j.browser_targets(tier), f"{tier} Page frame absent")
    return gear


def observe(j, native, markers, absent=None):
    result = {}
    for tier, marker in markers.items():
        if tier == absent:
            continue
        assert native.controls(tier), tier
        assert native.controls(gear_name(tier)), tier
        page = j.browser(tier)
        result[tier] = until(lambda: page.text("[data-toolbar-witness]") == [marker] and marker,
                             f"{tier} Page marker")
    return result


def live(j):
    native = j.native()
    expected = j.config["markers"]
    tier = j.config["unsetTier"]
    assert set(expected) == set(TIERS) and len(set(expected.values())) == 3 and tier in expected
    with native.foreground():
        native.press("PE TOOLS", kind="ControlType.TabItem")
    remaining = {other: marker for other, marker in expected.items() if other != tier}
    assert observe(j, native, expected, tier) == remaining
    j.save("fresh-unset", {"gear": gear_only(j, native, tier), "remaining": remaining})

    change_tier(native, tier, j.config["choosePage"])
    j.save("all-panes", observe(j, native, expected))

    change_tier(native, tier, "Clear toolbar Page")
    assert observe(j, native, expected, tier) == remaining
    j.save("after-clear", {"gear": gear_only(j, native, tier), "remaining": remaining})


if __name__ == "__main__":
    main("J1", fixture, live)
