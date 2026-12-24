"""The editor's file API (/api/project/*): build output is ignored, hidden and cleanable.

    python -m unittest discover tests
"""

import os
import stat
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from gitlatex.app import create_app  # noqa: E402


def write(path, text=""):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


class ExternalEditsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = create_app(tmp.name)
        self.path = Path(tmp.name) / "notes" / "main.tex"
        self.path.parent.mkdir()
        self.client = self.app.test_client()
        self.client.post("/api/project/open", json={"name": "notes"})

    def write(self, expected, text="new"):
        return self.app.test_client().post("/api/fs/write", json={
            "path": "main.tex", "project": "notes", "text": text, "expected": expected,
        })

    def test_exact_bytes_and_permissions(self):
        original = "\ufeffcafé\r\n"
        self.path.write_bytes(original.encode())
        self.path.chmod(0o644)
        mode = stat.S_IMODE(self.path.stat().st_mode)
        for stale in ("café\r\n", "\ufeffcafé\n", "", None):
            res = self.write(stale)
            self.assertEqual(res.status_code, 409)
            self.assertEqual(res.json["code"], "file_changed")
            self.assertEqual(self.path.read_bytes(), original.encode())
        self.assertEqual(self.write(original).status_code, 200)
        self.assertEqual(self.path.read_bytes(), b"new")
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), mode)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_missing_is_different_from_empty(self):
        self.assertEqual(self.write(42).status_code, 400)
        self.assertEqual(self.write("").status_code, 409)
        self.assertFalse(self.path.exists())
        self.assertEqual(self.write(None, "").status_code, 200)
        self.assertEqual(self.write(None).status_code, 409)
        self.assertEqual(self.write("").status_code, 200)

    def test_changed_project_and_legacy_clients(self):
        other = self.path.parents[1] / "other"
        other.mkdir()
        self.client.post("/api/project/open", json={"name": "other"})
        self.assertEqual(self.client.get("/file-raw?project=notes&path=main.tex").status_code, 409)
        self.assertEqual(self.write(None).json["code"], "project_changed")
        self.assertFalse((other / "main.tex").exists())
        res = self.client.post("/api/fs/write", json={"path": "main.tex", "text": "old client"})
        self.assertEqual(res.json, {"success": True, "path": "main.tex"})
        with self.client.get("/file-raw?project=other&path=main.tex") as response:
            self.assertEqual(response.data, b"old client")
            tag = response.headers["ETag"]
        with self.client.get("/file-raw?project=other&path=main.tex", headers={"If-None-Match": tag}) as response:
            self.assertEqual(response.status_code, 304)

    def test_only_one_writer_can_save_the_same_version(self):
        self.path.write_bytes(b"base")
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda s: self.write("base", s), ("A", "B")))
        statuses = [res.status_code for res in responses]
        self.assertEqual(sorted(statuses), [200, 409])
        self.assertEqual(self.path.read_text(), ("A", "B")[statuses.index(200)])
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])


class BuildFilesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.repos = os.path.join(self._tmp.name, "repos")
        self.client = create_app(self.repos).test_client()
        res = self.client.post("/api/project/create", json={"name": "paper", "files": [{"path": "main.tex", "text": "x"}]})
        self.assertEqual(res.status_code, 200, res.get_json())
        self.root = os.path.join(self.repos, "paper")

    def tearDown(self):
        self._tmp.cleanup()

    def test_new_project_ignores_build_output(self):
        with open(os.path.join(self.root, ".gitignore"), encoding="utf-8") as f:
            ignore = f.read().splitlines()
        self.assertIn("*.aux", ignore)
        self.assertIn("*.synctex.gz", ignore)
        self.assertNotIn("*.pdf", ignore)

    def test_existing_gitignore_is_kept(self):
        res = self.client.post("/api/project/create", json={"name": "other", "files": [{"path": ".gitignore", "text": "mine\n"}]})
        self.assertEqual(res.status_code, 200, res.get_json())
        with open(os.path.join(self.repos, "other", ".gitignore"), encoding="utf-8") as f:
            self.assertEqual(f.read(), "mine\n")

    def test_open_hides_build_output(self):
        for name in ("main.aux", "main.log", "main.synctex.gz", "main.pdf"):
            write(os.path.join(self.root, name))
        files = self.client.post("/api/project/open", json={"name": "paper"}).get_json()["files"]
        paths = {f["path"] for f in files}
        self.assertNotIn("main.aux", paths)
        self.assertNotIn("main.log", paths)
        self.assertNotIn("main.synctex.gz", paths)
        self.assertIn("main.pdf", paths)

    def test_clean_removes_only_output_of_a_tex(self):
        for name in ("main.aux", "main.log", "main.synctex.gz", "main.run.xml", "main.pdf", "notes.log", "chapters/one.tex", "chapters/one.aux"):
            write(os.path.join(self.root, name))
        self.client.post("/api/project/open", json={"name": "paper"})
        res = self.client.post("/api/project/clean")
        self.assertEqual(res.status_code, 200, res.get_json())
        self.assertEqual(res.get_json()["removed"], ["chapters/one.aux", "main.aux", "main.log", "main.run.xml", "main.synctex.gz"])
        left = sorted(os.listdir(self.root))
        self.assertIn("main.pdf", left)
        self.assertIn("notes.log", left)
        self.assertIn("main.tex", left)


if __name__ == "__main__":
    unittest.main()
