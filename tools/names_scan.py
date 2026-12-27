"""Stop a push that would publish a client name. Prints masked paths and counts, never a name.

    python tools/names_scan.py <repo> <range or git rev-list arguments> [--no-exception]

Reads every outgoing commit: message, author, paths, added text, and edits made inside merges. The names come from .private in the main
checkout, which Git never publishes. Without them it fails, so nobody takes silence for a clean scan.
"""
import glob, json, os, re, subprocess, sys
from collections import Counter

repo, *wanted = [arg for arg in sys.argv[1:] if arg != "--no-exception"]
strict = "--no-exception" in sys.argv
CALC = "ts/products/ducts/domain/src/fans/calc/"
PINNED = ("265395d6f7", {CALC + "fixtures/muas-real.json", "ts/products/ducts/domain/src/tests/renumbered-keys.test.ts", CALC + "<name>-replay.test.ts"})

def git(*a):
    return subprocess.run(["git", "--no-replace-objects", "-C", repo, "-c", "core.quotePath=false", "-c", "log.showSignature=false", *a], check=True, capture_output=True).stdout.decode("utf-8", "replace")

stop, allowed = Counter(), Counter()
mask = lambda s: pat.sub("<name>", s)
def hit(sha, path, kind):
    ok = not strict and path and sha.startswith(PINNED[0]) and mask(path) in PINNED[1]
    (allowed if ok else stop)[f"{sha[:10]} {kind} {mask(path)}"] += 1

PRIVATE = os.path.dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir").strip()) + "/.private"
LIST, CATALOG = PRIVATE + "/banned-names.txt", PRIVATE + "/fixtures/models/catalog.json"
try: names = {l.strip() for l in open(LIST, encoding="utf-8") if l.strip() and not l.startswith("#")}
except (OSError, ValueError): names = set()
try: keys = {m["key"] for m in json.load(open(CATALOG, encoding="utf-8"))["models"]}
except (OSError, ValueError, KeyError, TypeError): keys = set()
maps = "\n".join(open(f, encoding="utf-8", errors="replace").read() for f in glob.glob(glob.escape(PRIVATE) + "/fixtures/models/*"))
models = {re.sub(r"\.\w+$", "", m).strip() for m in re.findall(r'[^\\/"|`\n<>:*?]+?\.(?:rvt|rfa|rte|r10|rtm)\b', maps, re.I)}
# A file named after its public alias is not a client name.
models = {m for m in models if len(m) > 5} - {key for key in keys if re.fullmatch(r"project-[a-z](-\d+)?(-[a-z]+)*", key)}
if missing := [path for path, found in ((LIST, names), (CATALOG, keys and models)) if not found]:
    sys.exit(f"names scan refused: missing, empty or unreadable: {', '.join(missing)}\n"
             "This repository is public. Copy .private from the main checkout of a machine that has it, then try again.")
pat = re.compile("|".join(re.escape(t).replace(r"\ ", r"[\s_.-]*") for t in sorted(names | models, key=len, reverse=True)), re.I)

messages = [text for text in git("log", "-z", "--format=%H%n%an%n%ae%n%cn%n%ce%n%B", *wanted).split("\0") if text]
for text in messages:
    if pat.search(text): hit(text[:40], "", "message or author")
sha, path, parents = "", "", 1
for line in git("log", "-p", "--cc", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--format=@@commit %H %P", *wanted).split("\n"):
    if line.startswith("@@commit "):
        sha, *ps = line.split()[1:]; parents = max(len(ps), 1); path = ""
    elif line.startswith("diff --"): path, header = "", line
    elif path == "" and line.startswith(("+++ ", "rename to ", "new file mode ")):
        if line.startswith("new"): path = header[10:] if header.startswith("diff --cc") else header[-((len(header) - 16) // 2):]  # an empty file has no +++ line
        else: path = line.removeprefix("+++ ").removeprefix("rename to ").strip('"\t').removeprefix("b/")
        if pat.search(path): hit(sha, path, "path")
    elif line.startswith("+++ b/") and path == line[6:].strip("\t"): pass
    elif "+" in line[:parents] and pat.search(line): hit(sha, path, "added text")
print(f"{len(names)} names, {len(models)} model names, {len(messages)} commits: {sum(stop.values())} stopping hits, {sum(allowed.values())} allowed by the pinned exception")
for label, c in (("STOP", stop), ("allowed", allowed)):
    for k, n in c.most_common(30): print(f"  {label} {n} {k}")
sys.exit(1 if stop else 0)
