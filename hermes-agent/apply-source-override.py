"""Apply a verified source-only upstream delta to an immutable published image."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

REPOSITORY = "https://github.com/NousResearch/hermes-agent"
SLEEP = time.sleep
RUNTIME_DIRS = {"agent", "cron", "gateway", "hermes_cli", "plugins", "tools", "tui_gateway"}


def download_archive(ref, destination):
    destination = Path(destination)
    for attempt in range(1, 7):
        try:
            # Keep incomplete responses away from the archive used for verification.
            with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
                partial = Path(directory) / "archive.tar.gz"
                with urlopen(f"https://codeload.github.com/NousResearch/hermes-agent/tar.gz/{ref}", timeout=120) as response, partial.open("wb") as output:
                    shutil.copyfileobj(response, output)
                partial.replace(destination)
            return
        except (HTTPError, URLError, TimeoutError, ConnectionError) as error:
            if isinstance(error, HTTPError) and error.code != 429 and error.code < 500:
                raise
            if attempt == 6:
                raise
            delay = 5 * 2 ** (attempt - 1)
            if isinstance(error, HTTPError) and error.headers is not None:
                retry_after = error.headers.get("Retry-After", "").strip()
                if re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", retry_after):
                    delay = min(float(retry_after), 120)
            code = error.code if isinstance(error, HTTPError) else type(error).__name__
            print(f"codeload {code}; retrying in {delay:g}s (attempt {attempt}/6)", file=sys.stderr)
            SLEEP(delay)


def archive_files(path, revision, digest):
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Source revision must be an exact commit SHA")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("Source archive requires an exact SHA-256 digest")
    if "sha256:" + hashlib.sha256(Path(path).read_bytes()).hexdigest() != digest:
        raise ValueError("Source archive checksum mismatch")
    files = {}
    prefix = f"hermes-agent-{revision}/"
    with tarfile.open(path, "r:gz") as archive:
        for member in archive:
            if member.name.rstrip("/") == prefix.rstrip("/"):
                continue
            if not member.name.startswith(prefix):
                raise ValueError("Archive root does not match revision")
            name = member.name[len(prefix):]
            if ".." in PurePosixPath(name).parts or name.startswith("/"):
                raise ValueError("Unsafe archive path")
            if member.isdir():
                continue
            if member.isfile():
                files[name] = ("file", archive.extractfile(member).read(), member.mode & 0o755)
            elif member.issym():
                files[name] = ("symlink", member.linkname.encode(), member.mode & 0o755)
            else:
                raise ValueError(f"Unsupported archive entry: {name}")
    return files


def excluded(name):
    # These source files are excluded by the verified, unchanged upstream Dockerfile/.dockerignore.
    return name.endswith(".md") or name.startswith(("tests/", "website/"))


def apply_delta(root, base, target):
    changes = [name for name in sorted(base.keys() | target.keys()) if base.get(name) != target.get(name)]
    for name in changes:
        runtime_python = PurePosixPath(name).parts[0] in RUNTIME_DIRS and name.endswith(".py")
        if not (runtime_python or excluded(name) or name == "cli-config.yaml.example" or name.startswith("contributors/emails/")):
            raise ValueError(f"Full upstream build required: build/dependency/asset input changed: {name}")
        if any(entry and entry[0] != "file" for entry in (base.get(name), target.get(name))):
            raise ValueError(f"Changed symlink requires full upstream build: {name}")
        if excluded(name):
            continue
        path = root / name
        if path.is_symlink() or any(parent.is_symlink() for parent in path.parents if parent.is_relative_to(root)):
            raise ValueError(f"Unsafe installed source path: {name}")
        if name in base:
            if not path.is_file() or path.read_bytes() != base[name][1]:
                raise ValueError(f"Published image does not match locked base source: {name}")
        elif path.exists():
            raise ValueError(f"New upstream source collides with image file: {name}")
    # Complete validation before any mutation; dependency trees and generated assets are retained.
    for name in changes:
        if excluded(name):
            continue
        path = root / name
        if name not in target:
            path.unlink()
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(target[name][1])
            path.chmod(target[name][2])
        if path.suffix == ".py":
            for cached in (path.parent / "__pycache__").glob(path.stem + ".*.pyc"):
                cached.unlink()
    return changes


def main():
    revision = os.environ.get("HERMES_AGENT_SOURCE_REVISION", "")
    args = [os.environ.get(key, "") for key in ("HERMES_AGENT_BASE_REVISION", "HERMES_AGENT_BASE_ARCHIVE_DIGEST", "HERMES_AGENT_SOURCE_REVISION", "HERMES_AGENT_SOURCE_ARCHIVE_DIGEST")]
    if not any(args):
        return
    if not all(args):
        raise ValueError("Source override requires both exact revisions and both archive digests")
    base_revision, base_digest, _, target_digest = args
    for ref, digest in ((base_revision, base_digest), (revision, target_digest)):
        if not re.fullmatch(r"[0-9a-f]{40}", ref) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            raise ValueError("Invalid exact source pin")
    root = Path("/opt/hermes")
    marker = Path("/etc/hermes/image-provenance.json")
    provenance = json.loads(marker.read_text())
    if provenance.get("revision") != base_revision or (root / ".hermes_build_sha").read_text().strip() != base_revision:
        raise ValueError("Published image provenance does not match source override base")
    with tempfile.TemporaryDirectory() as directory:
        archives = []
        for ref, digest in ((base_revision, base_digest), (revision, target_digest)):
            archive = Path(directory) / (ref + ".tar.gz")
            download_archive(ref, archive)
            archives.append(archive_files(archive, ref, digest))
        changes = apply_delta(root, *archives)
    (root / ".hermes_build_sha").write_text(revision + "\n")
    provenance.update(revision=revision, base_revision=base_revision, source_override={"source": REPOSITORY, "archive_digest": target_digest, "base_archive_digest": base_digest})
    marker.chmod(0o644)
    marker.write_text(json.dumps(provenance, sort_keys=True) + "\n")
    marker.chmod(0o444)
    print(f"Verified source override {base_revision} -> {revision}: {len(changes)} changed source entries")


if __name__ == "__main__":
    main()
