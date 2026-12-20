"""Offline checks for the copyable Python skill, including its CLI contract."""

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from email.message import Message
from pathlib import Path
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "okacg-import" / "scripts"
sys.path.insert(0, str(SCRIPTS))
import sources
import submission
from client import ApiError, Client


def response(data):
    resp = io.BytesIO(data)
    resp.status = 200
    resp.headers = Message()
    resp.headers["Content-Length"] = str(len(data))
    return resp


class ImportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = {
            "page": "https://creator.example/c/1",
            "id": "c1",
            "title": "第一卷",
            "mediaType": "manga",
        }

    def run_cli(self, *args, code=0):
        env = dict(
            os.environ,
            HOME=str(self.root),
            USERPROFILE=str(self.root),
            OKACG_URL="http://127.0.0.1:1",
        )
        p = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS / "okacg.py"), *args],
            env=env,
            cwd=self.root,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        self.assertEqual(p.returncode, code, p.stderr)
        return json.loads(p.stdout)

    def test_standalone(self):
        self.assertEqual(self.run_cli("auth", code=3)["okacg"], "login_required")
        (self.root / "a.pdf").write_bytes(b"%PDF-original")
        source = self.root / "job.json"
        source.write_text(
            json.dumps(
                {
                    "work": {"id": "a", "title": "local", "mediaType": "novel"},
                    "files": [{"path": "a.pdf", "local": "a.pdf"}],
                }
            ),
            encoding="utf-8-sig",
        )
        result = self.run_cli("prepare", str(source), "--local-root", str(self.root))
        self.assertEqual(
            (self.root / result["dir"] / result["artifact"]).read_bytes(),
            b"%PDF-original",
        )

    def test_device_flow_and_scopes(self):
        c = Client("https://site.example")
        key = hashlib.sha256(c.site.encode()).hexdigest()
        self.assertEqual(c.key.parent.name, key)
        c.key = self.root / key / "access"
        scope = "meta.read upload upload.media meta.write"
        device = {
            "verification_uri": c.site + "/device",
            "device_code": "sample",
            "user_code": "SAMPLE",
            "expires_in": 60,
            "interval": 0,
        }
        issued = {"scope": scope, "access_token": "test", "expires_in": 7200}
        calls = [
            device,
            ApiError(400, "authorization_pending"),
            ApiError(400, "slow_down"),
            issued,
        ]
        with (
            patch.object(c, "_oauth", side_effect=calls),
            patch("client.time.sleep") as pause,
            patch("sys.stderr", new_callable=io.StringIO) as prompt,
        ):
            c.login(True, True)
            pause.assert_called_with(5)
            self.assertIn("SAMPLE", prompt.getvalue())
            self.assertNotIn("sample", prompt.getvalue())
        self.assertEqual(c.key.read_text(), "test")
        for state in ("read_only", "unavailable", "not_connected", "invalid", "ready"):
            info = {
                "username": "demo",
                "role": "user",
                "metaEdit": state,
                "scope": scope,
                "canUpload": True,
            }
            with patch.object(c, "api", return_value=info):
                self.assertTrue(c.status()["ready"])
                self.assertEqual(c.status(edit=True)["ready"], state == "ready")
        with patch.object(c, "_oauth") as revoke:
            c.logout()
            revoke.assert_called_once_with("revoke", token="test")
        self.assertFalse(c.key.exists())

    def test_ids_and_input(self):
        self.assertEqual(sources.number("https://asmr.one/work/RJ000123"), 123)
        with self.assertRaises(ValueError):
            sources.number("https://example.org/work/123")
        with self.assertRaises(ValueError):
            Client("http://example.org")
        for name in ("..", "a/../b", "a//b", r"a\b", "D:bad", "/x", ""):
            with self.assertRaises(ValueError):
                sources.safe_path(name)
        with self.assertRaises(ValueError):
            sources.layout(self.work, [{"path": "p.png"}] * 2)
        with self.assertRaises(ValueError):
            list(sources.tracks([{"type": "audio", "title": "1.wav", "size": 10}]))

    def test_local_confinement(self):
        folder = self.root / "safe"
        folder.mkdir()
        item = {"path": "x.jpg", "local": "../outside"}
        (self.root / "outside").write_bytes(b"invalid")
        with self.assertRaises(ValueError):
            sources.download(self.work, [item], self.root)
        with self.assertRaises(ValueError):
            sources.download(self.work, [item], self.root, local_root=folder)

    def test_asmr_archive_preserves_files(self):
        files = [
            {"path": name, "url": "https://asmr.one/data?sig=SECRET", "size": 4}
            for name in ["原档/1.wav", "MP3/1.mp3", "封面.png"]
        ]
        work = {
            "title": "音声",
            "id": "RJ000123",
            "mediaType": "audio",
            "page": "https://asmr.one/work/RJ000123",
        }
        with patch.object(
            sources.HTTP, "open", side_effect=lambda *a, **k: response(b"raw1")
        ):
            result = sources.download(work, files, self.root, ["https://asmr.one"])
        path = Path(result["dir"])
        self.assertNotIn("SECRET", (path / "original.json").read_text(encoding="utf-8"))
        with zipfile.ZipFile(path / "original.zip") as z:
            self.assertEqual(z.namelist(), [item["path"] for item in files])
            for f in z.infolist():
                self.assertEqual(f.compress_type, zipfile.ZIP_STORED)
                self.assertEqual(z.read(f), b"raw1")
        with self.assertRaises(FileExistsError):
            sources.download(work, files, self.root, ["https://asmr.one"])

    def test_remote_scope_and_bytes(self):
        files = [
            {"path": "1.jpg", "url": "https://one.example/原档?a=b&sig=ONE"},
            {"path": "2.jpg", "url": "https://two.example/b"},
        ]
        with patch.object(
            sources.HTTP, "open", side_effect=[response(b"1"), response(b"2")]
        ) as get:
            with self.assertRaises(ValueError):
                sources.download(self.work, files, self.root, ["https://one.example"])
            get.assert_not_called()
            result = sources.download(
                self.work,
                files,
                self.root,
                ["https://one.example", "https://two.example"],
            )
            self.assertTrue(
                get.call_args_list[0].args[0].endswith("%E5%8E%9F%E6%A1%A3?a=b&sig=ONE")
            )
        content = (Path(result["dir"]) / "original.json").read_text(encoding="utf-8")
        self.assertNotIn("sig=", content)
        self.assertEqual([x["size"] for x in json.loads(content)["files"]], [1, 1])

    def test_checksum_and_size_failures(self):
        for bad in [{"size": 50}, {"sha256": "0" * 64}]:
            with (
                patch.object(sources.HTTP, "open", return_value=response(b"few")),
                self.assertRaises(ValueError),
            ):
                sources.download(
                    self.work,
                    [dict(path="1.png", url="https://a.example/file", **bad)],
                    self.root,
                    ["https://a.example"],
                )
            self.assertEqual(list(self.root.iterdir()), [])

    def test_prepared_integrity_and_dedup(self):
        path = self.root / "original.zip"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("1.wav", b"sample")
        meta = {
            "work": {
                "id": "audio",
                "catalogNumber": "RJ000123",
                "title": "demo",
                "mediaType": "audio",
            },
            "files": [{"path": "1.wav", "size": 6}],
            "artifact": {
                "name": "original.zip",
                "sha256": sources.digest(path),
                "size": path.stat().st_size,
            },
        }
        (self.root / "original.json").write_text(json.dumps(meta))
        w, r = "11111111", "22222222"
        client = Mock(site="https://site.example")
        info = {"canUpload": True, "scope": "meta.read upload"}
        binding = {
            "work": {"id": w, "title": "demo"},
            "releases": [{"id": r, "catalogNumber": "RJ123"}],
        }
        existing = {
            "items": [{"mediaType": "audio", "releaseId": r, "status": "pending"}]
        }
        client.api.side_effect = [info, binding, existing] * 2
        plan = submission.submit(client, self.root, w, r)
        self.assertTrue(plan["existing"])
        self.assertTrue(
            submission.submit(client, self.root, w, r, publish=True)["skipped"]
        )
        self.assertEqual(client.api.call_count, 6)
        path.write_bytes(b"modified")
        with self.assertRaises(ValueError):
            submission.submit(client, self.root, w, r)

    def test_agent_input(self):
        source = self.root / "job.json"
        files = [{"path": "one.jpg", "url": "https://img.example/1.jpg"}]
        source.write_text(json.dumps({"work": self.work, "files": files}))
        self.assertEqual(
            self.run_cli("inspect", str(source))["files"][0]["origin"],
            "https://img.example",
        )
        del self.work["page"]
        source.write_text(json.dumps({"work": self.work, "files": files}))
        with self.assertRaises(ValueError):
            sources.inspect(source)
