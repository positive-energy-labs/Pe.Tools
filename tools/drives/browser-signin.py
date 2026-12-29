"""Does Pea's saved browser keep a sign-in to the next day, and does a typed password stay out of everything Pea reads back?

    python tools/drives/browser-signin.py        (on Linux without a screen: xvfb-run -a python tools/drives/browser-signin.py)

Starts a small site on this machine that has a sign-in form and a file only a signed-in visitor gets, then works it
with the real `pea browser` CLI on real Chromium, each command its own process, the way Pea runs them.
The site's own request log is the second path: it says which requests arrived signed in, whatever the page text claims.
No Revit and no Host. The password is made up for the run and typed from a file.
"""
import hashlib, json, secrets, sys, threading; sys.path.insert(0, "tools")
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

from drive import Drive

PASSWORD, TOKEN, CUT_SHEET = secrets.token_urlsafe(18), secrets.token_urlsafe(18), secrets.token_bytes(4096)
SEEN: list[dict] = []
FORM = """<!doctype html><title>Vendor portal</title><h1>Vendor portal</h1><p>Not signed in.</p>
<form method="post" action="/signin"><label>Email <input name="user"></label>
<label>Password <input name="password" type="password"></label>
<label>Short code <input name="code" type="password" maxlength="4"></label><button>Sign in</button></form>"""
HOME = """<!doctype html><title>Vendor portal</title><h1>Vendor portal</h1><p>Signed in as designer.</p>
<a href="/cut-sheet.pdf" download>Fan coil cut sheet</a>"""


class Portal(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def answer(self, status: int, body: bytes, kind="text/html", **headers):
        self.send_response(status)
        for name, value in {"content-type": kind, "content-length": str(len(body)), **headers}.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)

    def signed_in(self) -> bool:
        return f"visit={TOKEN}" in (self.headers.get("cookie") or "")

    def do_GET(self):
        SEEN.append({"get": self.path, "signedIn": self.signed_in()})
        if self.path == "/cut-sheet.pdf":
            return self.answer(200, CUT_SHEET, "application/pdf") if self.signed_in() else self.answer(401, b"Sign in first.")
        self.answer(200, (HOME if self.signed_in() else FORM).encode())

    def do_POST(self):
        sent = parse_qs(self.rfile.read(int(self.headers["content-length"])).decode())
        right = sent.get("password") == [PASSWORD]
        SEEN.append({"post": self.path, "passwordRight": right})
        self.answer(303, b"", location="/", **({"set_cookie": f"visit={TOKEN}; Max-Age=86400; Path=/; HttpOnly"} if right else {}))


with Drive("browser-signin") as d:
    site = ThreadingHTTPServer(("127.0.0.1", 0), Portal)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{site.server_port}/"
    secret = d.root / "password.txt"
    secret.write_text(PASSWORD, encoding="utf-8")
    said: list[str] = []

    def pea(name: str, *args, codes=(0,)):
        out = d.command(name, "pnpm", "-s", "--dir", "ts/apps/pea", "pea", "browser", *args, limit=180, codes=codes)
        both = out + d.path(name, ".err").read_text(encoding="utf-8", errors="replace")
        said.append(both)
        try:
            return json.loads(out)
        except ValueError:
            return both

    try:
        throwaway = pea("a throwaway browser", "launch")["id"]
        tab = pea("it opens the portal", throwaway, "open", origin)["target"]
        d.check("a throwaway browser is not signed in", "Not signed in" in pea("it reads the page", throwaway, "text", "--target", tab)["text"])
        locked = pea("a file behind the sign-in is refused, not saved as a page", throwaway, "download", "--target", tab,
                     "--url", origin + "cut-sheet.pdf", "--dir", d.root / "downloads", codes=(1,))
        d.check("the refusal says the browser is not signed in and which browsers are", "401" in str(locked) and "not signed in" in str(locked)
                and not list((d.root / "downloads").glob("*")), locked)
        pea("the throwaway browser is closed", "stop", throwaway)

        saved = pea("Pea's saved browser, with a window", "launch", "--visible", "--persistent")["id"]
        tab = pea("the saved browser opens the portal", saved, "open", origin)["target"]
        pea("the email is typed", saved, "type", "--target", tab, "--name", "Email", "--text", "designer", "--replace")
        short = pea("a password too long for its field is refused with counts", saved, "type", "--target", tab, "--name", "Short code",
                    "--text-file", secret, "--replace", codes=(2,))
        d.check("the refusal carries lengths and a next step, never the text",
                short["outcome"] == "mismatch" and (short["typed"], short["has"]) == (len(PASSWORD), 4) and "next" in short, short)
        pea("the password is typed from a file", saved, "type", "--target", tab, "--name", "Password", "--text-file", secret, "--replace")
        pea("Enter sends the form", saved, "press", "--target", tab, "--key", "Enter")
        d.check("the page says signed in", "Signed in as designer" in pea("the page after signing in", saved, "text", "--target", tab)["text"])
        d.check("the site took the password", {"post": "/signin", "passwordRight": True} in SEEN, SEEN)
        pea("the saved browser is closed", "stop", saved)

        gone = pea("a closed session says how to get another", saved, "targets", codes=(1,))
        d.check("the error names list and launch", "list" in str(gone) and "launch" in str(gone), str(gone))

        asked = len(SEEN)
        saved = pea("the saved browser, opened again", "launch", "--visible", "--persistent")["id"]
        tab = pea("it opens the portal again", saved, "open", origin)["target"]
        d.check("still signed in, with nothing typed", "Signed in as designer" in pea("the page on the second visit", saved, "text", "--target", tab)["text"])
        d.check("the site saw that visit signed in and no second sign-in", SEEN[asked:] and all(row.get("signedIn") for row in SEEN[asked:]), SEEN[asked:])
        got = pea("the signed-in file is downloaded", saved, "download", "--target", tab, "--url", origin + "cut-sheet.pdf", "--dir", d.root / "downloads")
        on_disk = open(got["path"], "rb").read()
        d.check("the file on disk is the one the site sent", hashlib.sha256(on_disk).digest() == hashlib.sha256(CUT_SHEET).digest(),
                {"bytes": len(on_disk), "answer": got["bytes"]})
        shown = pea("the same file opened in a tab, where Chrome shows it instead of saving it", saved, "open", origin + "cut-sheet.pdf")["target"]
        again = pea("that tab's own address is saved as a file", saved, "download", "--target", shown, "--url", origin + "cut-sheet.pdf#page=1",
                    "--dir", d.root / "downloads", "--timeout-ms", "30000")
        d.check("the second copy is the same file", hashlib.sha256(open(again["path"], "rb").read()).digest() == hashlib.sha256(CUT_SHEET).digest(), again)
        d.check("the password is in nothing Pea was shown", not any(PASSWORD in text for text in said), len(said))
        print("ANSWER", json.dumps({"commands": len(said), "siteRequests": len(SEEN), "signedInAfterReopen": True, "fileBytes": len(on_disk)}), flush=True)
    finally:
        for left in pea("what is still open", "list"):
            pea("close what is left", "stop", left["id"])
        secret.unlink(missing_ok=True)
        site.shutdown()
