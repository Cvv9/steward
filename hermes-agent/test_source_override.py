import hashlib
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import pytest

spec = importlib.util.spec_from_file_location("source_override", Path(__file__).with_name("apply-source-override.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def entry(content):
    return ("file", content.encode(), 0o644)


class SourceOverrideTests(unittest.TestCase):
    def test_actual_source_add_modify_delete_and_clear_bytecode(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "agent/__pycache__").mkdir(parents=True)
            (root / "agent/old.py").write_text("old")
            (root / "agent/remove.py").write_text("remove")
            (root / "agent/__pycache__/old.cpython-313.pyc").write_bytes(b"stale")
            (root / ".venv").mkdir()
            (root / ".venv/keep").write_text("dependency")
            base = {"agent/old.py": entry("old"), "agent/remove.py": entry("remove")}
            target = {"agent/old.py": entry("new"), "agent/add.py": entry("addition")}
            module.apply_delta(root, base, target)
            self.assertEqual((root / "agent/old.py").read_text(), "new")
            self.assertEqual((root / "agent/add.py").read_text(), "addition")
            self.assertFalse((root / "agent/remove.py").exists())
            self.assertFalse(list((root / "agent/__pycache__").glob("*.pyc")))
            self.assertEqual((root / ".venv/keep").read_text(), "dependency")

    def test_dependency_assets_and_docker_inputs_refused_before_mutation(self):
        for name in ["uv.lock", "pyproject.toml", "package-lock.json", "Dockerfile", ".dockerignore", "web/src/a.ts", "docker/stage2-hook.sh"]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                (root / "agent").mkdir()
                (root / "agent/first.py").write_text("old")
                with self.assertRaisesRegex(ValueError, "Full upstream build required"):
                    module.apply_delta(root, {"agent/first.py": entry("old")}, {"agent/first.py": entry("new"), name: entry("changed")})
                self.assertEqual((root / "agent/first.py").read_text(), "old")

    def test_wrong_published_source_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "agent").mkdir()
            (root / "agent/a.py").write_text("unexpected")
            with self.assertRaisesRegex(ValueError, "does not match locked base"):
                module.apply_delta(root, {"agent/a.py": entry("base")}, {"agent/a.py": entry("target")})
            self.assertEqual((root / "agent/a.py").read_text(), "unexpected")

    def test_excluded_docs_and_tests_do_not_require_image_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            module.apply_delta(root, {"tests/a.py": entry("old")}, {"tests/a.py": entry("new"), "agent/AGENTS.md": entry("new")})
            self.assertEqual(list(root.iterdir()), [])

    def test_partial_build_arguments_fail_before_any_image_changes(self):
        with patch.dict("os.environ", {"HERMES_AGENT_SOURCE_REVISION": "a" * 40}, clear=True):
            with self.assertRaisesRegex(ValueError, "requires both exact revisions"):
                module.main()
        with patch.dict("os.environ", {}, clear=True):
            module.main()

    def test_exact_revision_checksum_and_archive_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "source.tar.gz"
            revision = "a" * 40
            with tarfile.open(archive, "w:gz") as stream:
                member = tarfile.TarInfo(f"hermes-agent-{revision}/agent/a.py")
                member.size = 4
                stream.addfile(member, io.BytesIO(b"code"))
            digest = "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest()
            self.assertEqual(module.archive_files(archive, revision, digest)["agent/a.py"][1], b"code")
            for bad_revision, bad_digest in [("main", digest), (revision, "latest"), (revision, "sha256:" + "0" * 64), ("b" * 40, digest)]:
                with self.subTest(revision=bad_revision, digest=bad_digest), self.assertRaises(ValueError):
                    module.archive_files(archive, bad_revision, bad_digest)


def mock_download(monkeypatch, outcomes):
    outcomes = iter(outcomes)
    sleeps = []

    def urlopen(url, timeout):
        assert url == "https://codeload.github.com/NousResearch/hermes-agent/tar.gz/" + "a" * 40
        assert timeout == 120
        outcome = next(outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return io.BytesIO(outcome)

    monkeypatch.setattr(module, "urlopen", urlopen)
    monkeypatch.setattr(module, "SLEEP", sleeps.append)
    return sleeps


def http_error(code, headers=None):
    return HTTPError("https://codeload.github.com", code, "test error", headers, None)


def test_download_retries_429_then_succeeds(monkeypatch, tmp_path, capsys):
    sleeps = mock_download(monkeypatch, [http_error(429), http_error(429), b"archive"])
    destination = tmp_path / "source.tar.gz"
    module.download_archive("a" * 40, destination)
    assert destination.read_bytes() == b"archive"
    assert sleeps == [5, 10]
    assert capsys.readouterr().err.splitlines() == [
        "codeload 429; retrying in 5s (attempt 1/6)",
        "codeload 429; retrying in 10s (attempt 2/6)",
    ]


def test_download_does_not_retry_404(monkeypatch, tmp_path):
    error = http_error(404)
    sleeps = mock_download(monkeypatch, [error])
    with pytest.raises(HTTPError) as raised:
        module.download_archive("a" * 40, tmp_path / "source.tar.gz")
    assert raised.value is error
    assert sleeps == []
    assert list(tmp_path.iterdir()) == []


def test_download_stops_after_six_503_attempts(monkeypatch, tmp_path):
    errors = [http_error(503) for _ in range(6)]
    sleeps = mock_download(monkeypatch, errors)
    with pytest.raises(HTTPError) as raised:
        module.download_archive("a" * 40, tmp_path / "source.tar.gz")
    assert raised.value is errors[-1]
    assert sleeps == [5, 10, 20, 40, 80]
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("header, expected", [("3", 3), ("300", 120), ("invalid", 5)])
def test_download_retry_after(monkeypatch, tmp_path, header, expected):
    sleeps = mock_download(monkeypatch, [http_error(429, {"Retry-After": header}), b"archive"])
    module.download_archive("a" * 40, tmp_path / "source.tar.gz")
    assert sleeps == [expected]


@pytest.mark.parametrize("error", [URLError("network"), TimeoutError("timeout"), ConnectionError("connection")])
def test_download_retries_transport_errors(monkeypatch, tmp_path, error):
    sleeps = mock_download(monkeypatch, [error, b"archive"])
    module.download_archive("a" * 40, tmp_path / "source.tar.gz")
    assert sleeps == [5]


def test_download_discards_partial_response(monkeypatch, tmp_path):
    destination = tmp_path / "source.tar.gz"

    class PartialResponse(io.BytesIO):
        def read(self, size=-1):
            if self.tell():
                raise ConnectionError("interrupted")
            return super().read(size)

    responses = iter([PartialResponse(b"partial"), io.BytesIO(b"complete")])
    monkeypatch.setattr(module, "urlopen", lambda *args, **kwargs: next(responses))
    sleeps = []

    def sleep(delay):
        assert not destination.exists()
        assert list(tmp_path.iterdir()) == []
        sleeps.append(delay)

    monkeypatch.setattr(module, "SLEEP", sleep)
    module.download_archive("a" * 40, destination)
    assert sleeps == [5]
    assert destination.read_bytes() == b"complete"
    assert list(tmp_path.iterdir()) == [destination]


if __name__ == "__main__":
    unittest.main()
