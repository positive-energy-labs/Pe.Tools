"""names_scan.py on real commits in a temporary repository. Every name is made up."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
NAME, MODEL = "Zorbleton Clinic", "Quuxley Tower"


class NamesScanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "repo"
        self.git("init", "-q", "-b", "main", self.repo, at=self.root)
        for key, value in {"user.name": "t", "user.email": "t@example.invalid", "core.hooksPath": "", "commit.gpgsign": "false"}.items():
            self.git("config", key, value)
        self.lists = self.repo / ".private/banned-names.txt", self.repo / ".private/fixtures/models/catalog.json"
        self.lists[1].parent.mkdir(parents=True)
        self.lists[0].write_text(f"# clients\n{NAME}\n", encoding="utf-8")
        self.lists[1].write_text(json.dumps({"models": [{"key": "project-z-25", "path": f"C:\\m\\{MODEL}.rvt"}, {"key": "project-y", "path": "project-y.rvt"}]}), encoding="utf-8")
        (self.repo / ".git/info/exclude").write_text(".private/\n", encoding="utf-8")
        self.commit("start", {"a.txt": "one\n"})

    def git(self, *args, at=None, ok=True):
        done = subprocess.run(["git", *map(str, args)], cwd=at or self.repo, capture_output=True, text=True, encoding="utf-8",
                              env={k: v for k, v in os.environ.items() if not k.startswith("GIT_")} | {"GIT_EDITOR": "true"})
        if ok: self.assertEqual(done.returncode, 0, done.stderr)
        return done

    def commit(self, message, files=()):
        for path, text in dict(files).items():
            (self.repo / path).write_text(text, encoding="utf-8")
        self.git("add", "-A"); self.git("commit", "-q", "--allow-empty", "-m", message)

    def scan(self, commits):
        done = subprocess.run([sys.executable, TOOLS / "names_scan.py", self.repo, commits], capture_output=True, text=True, encoding="utf-8")
        said = done.stdout + done.stderr
        for name in (NAME, MODEL, "Zorbleton", "Quuxley"): self.assertNotIn(name.lower(), said.lower().replace(str(self.root).lower(), ""))
        return done.returncode, said

    def test_each_place_a_name_can_hide_stops_the_scan(self):
        def merge():
            self.git("checkout", "-q", "-b", "side"); self.commit("side", {"b.txt": "b\n"})
            self.git("checkout", "-q", "-"); self.commit("mine", {"c.txt": "c\n"})
            self.git("merge", "-q", "--no-commit", "side"); (self.repo / "a.txt").write_text(MODEL, encoding="utf-8")
            self.git("commit", "-q", "-a", "-m", "merge")
        for kind, plant in {
            "message or author": lambda: self.commit(f"for {NAME}"),
            "path": lambda: self.commit("path", {f"{MODEL}.md": "x\n"}),
            "path of an empty file": lambda: self.commit("path", {"zorbleton-clinic": ""}),
            "added text": lambda: self.commit("text", {"a.txt": "ZORBLETON_CLINIC\n"}),
            "added text in a merge": merge,
        }.items():
            with self.subTest(kind):
                self.git("checkout", "-q", "-B", "work", "main"); self.commit("clean")
                plant()
                code, said = self.scan("main..work")
                self.assertEqual((code, "STOP" in said and kind.split(" of ")[0].split(" in ")[0] in said), (1, True), said)

    def test_clean_work_and_an_alias_pass(self):
        self.git("checkout", "-q", "-b", "work"); self.commit("project-z-25 and project-y", {"d.txt": "project-z-25\n"})
        code, said = self.scan("main..work")
        self.assertEqual((code, " 1 commits: 0 stopping" in said), (0, True), said)

    def test_it_fails_without_the_lists(self):
        for file in self.lists:
            kept = file.read_text(encoding="utf-8")
            for broken in (None, "", "[" if file.suffix == ".json" else "# only a comment\n"):
                with self.subTest(file.name, broken=broken):
                    file.unlink() if broken is None else file.write_text(broken, encoding="utf-8")
                    code, said = self.scan("main")
                    self.assertEqual((code, file.as_posix() in said, "Copy .private" in said), (1, True, True), said)
                    file.write_text(kept, encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
