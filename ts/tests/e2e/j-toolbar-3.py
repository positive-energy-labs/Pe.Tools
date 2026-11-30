"""J3: choose and reassign a local project folder from the renderer-owned leading control."""

import json
from pathlib import Path
from toolbar_journey import accept, main, require, until


def fixture(j):
    page = j.browser("browser")
    page.click(j.config["fixtureAct"])
    refusal = until(lambda: [row for row in page.text(j.config["fixtureReceipt"])
                             if j.config["fixtureRefusal"] in row], "the fixture write refusal")
    j.save("fixture-refusal", refusal)


def read_pointer(page):
    page.click("#read-project-home")
    row = until(lambda: next(iter(page.text("#project-home-reading[data-settled]")), None),
                "independent read of Project Information")
    return json.loads(row)


def live(j):
    import psutil

    native = j.native()
    fixture_root = accept.run_dir(j.run).resolve()
    folders = [Path(path).resolve() for path in j.config["folders"]]
    require(len(set(folders)) == 2 and all(p.is_dir() and p.is_relative_to(fixture_root) for p in folders),
            "Both chosen project folders must exist under the isolated acceptance run")
    service = accept.service(j.state)
    require(service and service["pid"] == j.state["host"]["pid"], "Cannot verify host ownership")
    firm = psutil.Process(service["pid"]).environ().get("PE_TOOLS_SHARED_ROOT")
    require(firm and Path(firm).resolve().parent.parent == fixture_root,
            "Host PE_TOOLS_SHARED_ROOT must be two folders beneath the isolated acceptance run")
    assert [p.relative_to(fixture_root).as_posix() for p in folders] == j.config["portablePaths"]
    probe = j.browser("probe")
    require(not j.config["probe"].get("webview", False),
            "Bind the independent model readback Page in the owned browser")
    prior = read_pointer(probe)
    assert prior is None, prior
    chooser = "Choose this project's folder"
    gear = "Project toolbar settings"
    with native.foreground():
        native.press("PE TOOLS", kind="ControlType.TabItem")
    for i, folder in enumerate(folders):
        with native.foreground():
            if i:
                native.press(gear, kind="ControlType.Button", renderer=True)
                native.press("Change project folder", kind="ControlType.MenuItem", renderer=True)
            else:
                native.press(chooser, kind="ControlType.Button", renderer=True)
            dialog = until(lambda: native.window(j.config["folderDialog"]), "Revit folder dialog")
            assert native.owned() == dialog
            native.press(j.config["folderInput"], dialog, "ControlType.Edit")
            native.keys(["Control+A"])
            native.type_text(str(folder))
            native.press(j.config["folderAccept"], dialog, "ControlType.Button")
            until(lambda: not native.window(j.config["folderDialog"]), "folder dialog closes")
        until(lambda: native.controls(gear) and not native.controls(chooser),
              "chooser collapses to the Project gear")
        marker_file = folder / "Pe.Tools" / "pe-home.json"
        until(marker_file.exists, "project marker file")
        marker = json.loads(marker_file.read_text(encoding="utf-8-sig"))
        assert marker == {"tier": "project"}, marker
        pointer = read_pointer(probe)
        expected = j.config["portablePaths"][i]
        assert pointer == expected and folder.as_posix().endswith("/" + expected), pointer
        j.save(f"project-{i + 1}", {"pointer": pointer, "marker": str(marker_file)})


if __name__ == "__main__":
    main("J3", fixture, live)
