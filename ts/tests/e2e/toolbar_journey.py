"""Shared browser and Windows instruments for the toolbar journeys.

Run j-toolbar-N.py --help from the checkout. A fixture result is never a native stamp.
Physical input is restricted to the foreground window of the SDK-owned run.
"""

import argparse
import base64
from collections import Counter
from contextlib import contextmanager
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit
from urllib.request import urlopen
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tools"))
import acceptance as accept

PROFILE_SHA = "bf5cfcba449641b977973093a6fd8a99d31807230f63be0bae45d202e4ffc4d3"


class Blocked(RuntimeError):
    pass


def require(ok, message):
    if not ok:
        raise Blocked(message)


def until(read, label, seconds=15):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = read()
        if value:
            return value
        time.sleep(.08)
    raise AssertionError(f"Timed out waiting for {label}")


def loopback(url):
    return urlsplit(url).hostname in ("127.0.0.1", "localhost", "::1")


class Page:
    def __init__(self, target):
        try:
            import websocket
        except ImportError as error:
            raise Blocked("Python websocket-client is required by the existing CDP probe") from error
        endpoint = target["webSocketDebuggerUrl"]
        require(loopback(endpoint), "CDP socket must be loopback")
        self.socket = websocket.create_connection(endpoint, timeout=8, suppress_origin=True)
        self.serial = 0
        self.top_navigations = []

    def send(self, method, **params):
        self.serial += 1
        self.socket.send(json.dumps({"id": self.serial, "method": method, "params": params}))
        while True:
            message = json.loads(self.socket.recv())
            if message.get("id") == self.serial:
                assert "error" not in message, message
                return message.get("result", {})
            if message.get("method") == "Page.frameNavigated":
                frame = message["params"]["frame"]
                if "parentId" not in frame:
                    self.top_navigations.append(frame["url"])

    def read(self, expression):
        result = self.send("Runtime.evaluate", expression=expression, returnByValue=True)
        assert "exceptionDetails" not in result, result
        return result["result"].get("value")

    def open(self, url):
        require(loopback(url), f"Refusing non-loopback navigation: {url}")
        result = self.send("Page.navigate", url=url)
        assert not result.get("errorText"), result

    def dom(self, selector, body):
        # Same-origin frames and open shadow roots remain part of the visible surface.
        return self.read("""(() => {
          const results = [];
          function visit(root) {
            for (const el of root.querySelectorAll(%s)) {
              if (el.getClientRects().length && el.checkVisibility()) results.push((%s)(el));
            }
            for (const el of root.querySelectorAll("*")) {
              if (el.shadowRoot) visit(el.shadowRoot);
              if (el.contentDocument && el.getClientRects().length && el.checkVisibility())
                visit(el.contentDocument);
            }
          }
          visit(document);
          return results;
        })()""" % (json.dumps(selector), body))

    def text(self, selector):
        return self.dom(selector, "el => el.innerText ?? el.textContent")

    def click(self, selector):
        def point():
            rows = self.dom(selector, """el => {
              if (el.matches(":disabled") || el.closest('[aria-disabled="true"], [inert]')) return null;
              const r = el.getBoundingClientRect();
              let x = r.x + r.width / 2, y = r.y + r.height / 2, node = el;
              while (node) {
                const root = node.getRootNode();
                const hit = root.elementFromPoint(x, y);
                if (!hit || !node.contains(hit)) return null;
                if (root.host) {
                  node = root.host;
                  continue;
                }
                const frame = node.ownerDocument.defaultView.frameElement;
                if (!frame) return {x, y};
                const fr = frame.getBoundingClientRect();
                x += fr.x + frame.clientLeft;
                y += fr.y + frame.clientTop;
                node = frame;
              }
            }""")
            assert len(rows) <= 1, f"Ambiguous browser selector: {selector}"
            return rows and rows[0]

        xy = until(point, f"enabled, unobscured {selector}")
        self.send("Input.dispatchMouseEvent", type="mousePressed", button="left", clickCount=1, **xy)
        self.send("Input.dispatchMouseEvent", type="mouseReleased", button="left", clickCount=1, **xy)

    def evidence(self, path):
        capture = self.send("Page.captureScreenshot", format="png")
        path.write_bytes(base64.b64decode(capture["data"]))

    def close(self):
        self.socket.close()


class Journey:
    def __init__(self, row, config, evidence, run):
        self.config, self.row, self.run, self.ev = config, row, run, evidence
        self.state = accept.load(run) if run else None
        self.commit = accept.git("rev-parse", "HEAD")
        self.sequence = 0
        self.pages = []
        if self.state:
            require(self.state["checkout"].lower() == str(accept.CHECKOUT).lower()
                    and self.state["commit"] == self.commit and self.state["productHomeIsolated"],
                    "Acceptance receipt must be from this checkout, exact tip and isolated home")
            require(self.state["lane"] == "dev" and self.state["sessions"] == [f"acc-{run}"]
                    and len(self.state["docs"]) == 1, "One owned dev session and one model copy are required")
            require(not accept.git("status", "--porcelain"), "The candidate tree has tracked or untracked edits")
            self.session = self.state["sessions"][0]
        self.save("start", {"row": row, "sha": self.commit, "session": f"acc-{run}" if run else None})

    def save(self, label, value):
        self.sequence += 1
        (self.ev / f"{self.sequence:02d}-{label}.json").write_text(
            json.dumps(value, indent=2, ensure_ascii=True), encoding="utf-8",
        )
        return value

    def browser_targets(self, name):
        spec = self.config[name]
        port = int(spec["port"])
        require(port not in (9222, 9223, 9231), "Protected browser port")
        if self.state:
            self.verify_debugger(port, spec.get("webview", False))
        pattern = re.compile(spec["target"])

        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as reply:
            targets = json.load(reply)
        return [t for t in targets if t["type"] == "page"
                and loopback(t["url"]) and pattern.fullmatch(t["url"])]

    def browser(self, name):
        rows = until(lambda: self.browser_targets(name), f"browser target for {name}")
        row, = rows
        page = Page(row)
        self.pages.append(page)
        self.save(name, {"port": self.config[name]["port"], "id": row["id"], "url": row["url"]})
        return page

    def verify_debugger(self, port, webview):
        import psutil

        accept.refuse_owner(self.state, port=port)
        listeners = {r["pid"] for r in accept.listeners() if r["port"] == port}
        require(len(listeners) == 1, f"Cannot identify CDP listener on {port}")
        pid = listeners.pop()
        accept.refuse_owner(self.state, pid=pid)
        if webview:
            process = psutil.Process(pid)
            require(process.name().lower() == "msedgewebview2.exe"
                    and self.pid in {parent.pid for parent in process.parents()},
                    "CDP listener is not a WebView2 browser under the owned Revit")
        else:
            browser = self.state.get("browser") or {}
            require(browser.get("pid") == pid and browser.get("port") == port,
                    "Browser PID and port must be recorded in the acceptance receipt")
        return pid

    def sdk(self, label, *args):
        envelope = accept.sdk(self.run, f"{self.row}-{label}", [*args, "--id", self.session])
        require(accept.sdk_ok(envelope), f"SDK {label} refused; see acceptance envelope")
        return envelope["result"]

    def native(self):
        before = self.sdk(f"session-{self.sequence}", "session", "list")
        sessions = before.get("sessions") or [before.get("session")]
        rows = [s for s in sessions if s and s.get("id") == self.session]
        require(len(rows) == 1, "The acceptance session is absent or ambiguous")
        observation = rows[0]
        require(observation.get("case") == "controlled-active"
                and observation.get("year") == int(accept.DEV_REVIT_YEAR)
                and accept.same_path(observation.get("worktree"), self.state["checkout"]),
                "Expected an active controlled Revit 2026 from the candidate checkout")
        self.pid = accept.session_pid(observation)
        require(self.pid and self.pid in accept.load(self.run).get("revitPids", []),
                "Cannot prove current Revit process custody")
        accept.refuse_owner(self.state, pid=self.pid)
        docs = self.sdk(f"docs-{self.sequence}", "doc", "list")["documents"]
        active = [doc for doc in docs if doc["isActive"]]
        require(len(active) == 1 and not active[0]["isFamily"]
                and accept.same_path(active[0]["path"], self.state["docs"][0]),
                "The active project must be the acceptance model copy")
        self.save("active-document", {key: active[0][key] for key in ("key", "path", "title")})
        return Native(self.pid, self)

    def stop(self):
        self.sdk(f"stop-{self.sequence}", "session", "stop")
        require(not accept.pid_alive(self.pid), "Owned Revit still running after stop")
        require(all(accept.pid_alive(pid) for pid in self.state["revitBefore"]),
                "A Revit process present before setup no longer exists")

    def restart(self):
        self.stop()
        accept.require_setup_admission("revit-drive")
        plan = self.sdk("restart-plan", "session", "start", "--year", accept.DEV_REVIT_YEAR, "--plan")
        require((plan.get("shape") or {}).get("quarantine") is True,
                "Restart requires a private add-in startup plan")
        self.sdk("restart", "session", "start", "--year", accept.DEV_REVIT_YEAR)
        doc, = self.state["docs"]
        require(accept.sdk_ok(accept.open_dev_model(self.run, f"{self.row}-reopen", self.state, doc, self.session)),
                "The SDK could not reopen the acceptance model copy")
        old = self.pid
        native = self.native()
        assert native.pid != old, "Restart reused the prior Revit process"
        return native


class Native:
    def __init__(self, pid, journey):
        self.pid, self.journey = pid, journey
        self.user = c.WinDLL("user32", use_last_error=True)
        for name, result, args in (
            ("GetForegroundWindow", w.HWND, []),
            ("SetForegroundWindow", w.BOOL, [w.HWND]),
            ("SwitchToThisWindow", None, [w.HWND, w.BOOL]),
            ("GetAncestor", w.HWND, [w.HWND, w.UINT]),
            ("WindowFromPoint", w.HWND, [w.POINT]),
            ("GetWindowThreadProcessId", w.DWORD, [w.HWND, c.POINTER(w.DWORD)]),
            ("GetWindowTextW", c.c_int, [w.HWND, w.LPWSTR, c.c_int]),
            ("IsWindowVisible", w.BOOL, [w.HWND]),
        ):
            fn = getattr(self.user, name)
            fn.restype, fn.argtypes = result, args
        self.main = until(lambda: self.window(journey.config["revitWindow"]),
                          "owned Revit drawing window")

    def owner(self, handle):
        pid = w.DWORD()
        if handle:
            self.user.GetWindowThreadProcessId(handle, c.byref(pid))
        return pid.value

    def title(self, handle):
        buffer = c.create_unicode_buffer(512)
        self.user.GetWindowTextW(handle, buffer, len(buffer))
        return buffer.value

    def window(self, pattern):
        matches = []
        callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)

        @callback
        def collect(handle, _):
            if (self.owner(handle) == self.pid and self.user.IsWindowVisible(handle)
                    and re.search(pattern, self.title(handle))):
                matches.append(handle)
            return True

        self.user.EnumWindows(collect, 0)
        assert len(matches) <= 1, f"Ambiguous owned windows: {pattern}"
        return matches[0] if matches else None

    def owned(self):
        handle = self.user.GetForegroundWindow()
        require(self.owner(handle) == self.pid, "Windows did not grant the controlled Revit foreground")
        return handle

    @contextmanager
    def foreground(self):
        previous = self.user.GetForegroundWindow()
        cursor = w.POINT()
        self.user.GetCursorPos(c.byref(cursor))
        if self.owner(previous) != self.pid:
            self.activate(self.main)
        try:
            self.owned()
            yield
        finally:
            current = self.user.GetForegroundWindow()
            if self.owner(current) == self.pid:
                self.user.SetCursorPos(cursor.x, cursor.y)
                if previous and previous != current and self.owner(previous) != self.pid:
                    self.activate(previous)
                    require(self.user.GetForegroundWindow() == previous,
                            "Could not restore the previous foreground window")

    def activate(self, handle):
        if not self.user.SetForegroundWindow(handle):
            self.user.SwitchToThisWindow(handle, True)
        time.sleep(.09)

    def click(self, point):
        self.owned()
        hit = self.user.WindowFromPoint(w.POINT(*point))
        require(self.owner(self.user.GetAncestor(hit, 2)) == self.pid,
                f"Native point is covered or outside the owned Revit: {point}")
        self.user.SetCursorPos(*point)
        self.owned()
        self.user.mouse_event(2, 0, 0, 0, 0)
        self.user.mouse_event(4, 0, 0, 0, 0)

    def controls(self, name, handle=None):
        helper = Path(__file__).with_name("toolbar-uia.ps1")
        encoded = base64.b64encode(name.encode()).decode()
        reply = subprocess.run(
            ["powershell", "-NoProfile", "-File", str(helper), str(handle or self.main), encoded],
            capture_output=True, check=True, timeout=8, creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return [r for r in json.loads(reply.stdout) if r["visible"]]

    def press(self, name, handle=None, kind=None, *, renderer=False):
        def find():
            rows = [r for r in self.controls(name, handle) if (not kind or r["kind"] == kind)
                    and (not renderer or r["pid"] == self.pid)
                    and r["enabled"] and r["point"]]
            assert len(rows) <= 1, f"Ambiguous enabled native control: {name}"
            return rows and rows[0]["point"]

        self.click(until(find, f"native control {name}"))

    def keys(self, names):
        special = {"Enter": 13, "Escape": 27, "Tab": 9, "Down": 40, "Backspace": 8, " ": 32}
        for key in names:
            control = key.startswith("Control+")
            if control:
                key = key.removeprefix("Control+")
            assert key in special or re.fullmatch(r"[A-Za-z0-9]", key), key
            vk = special[key] if key in special else ord(key.upper())
            self.owned()
            if control:
                self.user.keybd_event(17, 0, 0, 0)
            try:
                self.user.keybd_event(vk, 0, 0, 0)
                self.user.keybd_event(vk, 0, 2, 0)
            finally:
                if control:
                    self.user.keybd_event(17, 0, 2, 0)
            time.sleep(.04)

    def focus(self):
        class Info(c.Structure):
            _fields_ = [("size", w.DWORD), ("flags", w.DWORD),
                        *((field, w.HWND) for field in ("active", "focus", "capture", "menu", "move", "caret")),
                        ("rect", w.RECT)]

        info = Info()
        info.size = c.sizeof(info)
        require(self.user.GetGUIThreadInfo(0, c.byref(info)), "Cannot read keyboard focus")
        self.owned()
        return info.focus

    def type_text(self, value):
        class Keyboard(c.Structure):
            _fields_ = [("vk", w.WORD), ("scan", w.WORD), ("flags", w.DWORD),
                        ("time", w.DWORD), ("extra", c.c_size_t)]

        class Mouse(c.Structure):
            _fields_ = [("x", w.LONG), ("y", w.LONG), ("data", w.DWORD), ("flags", w.DWORD),
                        ("time", w.DWORD), ("extra", c.c_size_t)]

        class Payload(c.Union):
            _fields_ = [("keyboard", Keyboard), ("mouse", Mouse)]

        class Input(c.Structure):
            _fields_ = [("kind", w.DWORD), ("data", Payload)]

        raw = value.encode("utf-16-le")
        events = [
            Input(1, Payload(keyboard=Keyboard(0, int.from_bytes(raw[i:i + 2], "little"), flag, 0, 0)))
            for i in range(0, len(raw), 2) for flag in (4, 6)
        ]
        self.owned()
        count = self.user.SendInput(len(events), (Input * len(events))(*events), c.sizeof(Input))
        assert count == len(events), f"Windows accepted {count} of {len(events)} keyboard events"

    def canvas(self):
        # A control name is preferred. A point is only for a confirmed, blank drawing area.
        canvas = self.journey.config["canvas"]
        if isinstance(canvas, str):
            self.press(canvas)
        else:
            self.click(canvas)
        assert self.owned() == self.main
        return self.focus()

    def visibility(self):
        self.keys("VV")
        dialog = until(lambda: self.window(r"Visibility/Graphics"), "Visibility/Graphics dialog", 3)
        assert self.owned() == dialog
        self.journey.save("visibility", self.title(dialog))
        self.keys(["Escape"])
        until(lambda: self.owned() == self.main, "drawing after closing Visibility/Graphics", 3)


def shortcut_rows(raw, ignored=()):
    root = ElementTree.fromstring(raw)
    assert root.tag == "Shortcuts", root.tag
    return Counter((item.tag, tuple(sorted(item.attrib.items())), item.text)
                   for item in root if item.get("CommandId") not in ignored)


@contextmanager
def protected_shortcuts(journey):
    profile = Path(os.environ["APPDATA"]) / "Autodesk/Revit/Autodesk Revit 2026/KeyboardShortcuts.xml"
    raw = profile.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == PROFILE_SHA, "Shortcut profile differs from the approved baseline")
    backup = journey.ev / "KeyboardShortcuts.before.xml"
    with backup.open("xb") as stream:
        stream.write(raw)
    require(backup.read_bytes() == raw, "Shortcut backup readback failed")
    try:
        yield profile, raw
    finally:
        try:
            journey.stop()
        finally:
            if not profile.exists() or profile.read_bytes() != raw:
                temporary = profile.with_name(f".{profile.name}.{os.getpid()}.restore")
                with temporary.open("xb") as stream:
                    stream.write(backup.read_bytes())
                os.replace(temporary, profile)
            digest = hashlib.sha256(profile.read_bytes()).hexdigest()
            journey.save("shortcut-restoration", {"path": str(profile), "sha256": digest})
            assert digest == PROFILE_SHA, "INTEGRITY HOLD: shortcut profile restoration failed"


def main(row, fixture, live):
    parser = argparse.ArgumentParser(description=__import__("__main__").__doc__)
    parser.add_argument("config", type=Path, help="JSON inputs for one isolated drive")
    parser.add_argument("--run", help="acceptance.py run name; omit for fixture browser")
    parser.add_argument("--evidence", type=Path, required=True, help="fresh evidence directory")
    args = parser.parse_args()
    args.evidence.mkdir(parents=True)
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    journey = None
    try:
        journey = Journey(row, config, args.evidence, args.run)
        (live if args.run else fixture)(journey)
        print(f"PASS {row} {journey.commit} {'session' if args.run else 'fixture only'}")
    except Blocked as error:
        parser.exit(2, f"BLOCKED {row}: {error}\n")
    finally:
        if journey:
            for page in journey.pages:
                page.close()
