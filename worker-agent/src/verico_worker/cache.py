from __future__ import annotations

import hashlib
import json
import os
import shutil
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .models import VistaArtifactReference


@dataclass
class CacheEntry:
    hash: str
    size: int
    last_access: str
    artifact_type: str
    source: str


class ArtifactCache:
    """A content-addressed, size-bounded local artifact cache."""

    def __init__(self, root: Path, limit_bytes: int, maximum_download_bytes: int) -> None:
        self.root = root
        self.limit_bytes = limit_bytes
        self.maximum_download_bytes = maximum_download_bytes
        self.index_path = root / "index.json"
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(root, 0o700)

    def acquire_huggingface(self, artifact: VistaArtifactReference) -> tuple[Path, bool]:
        if artifact.source_type != "HUGGINGFACE" or not artifact.revision:
            raise ValueError("The VISTA runner accepts only immutable Hugging Face model artifacts")
        _validate_hash(artifact.content_hash)
        destination = self.root / artifact.content_hash
        payload = destination / "payload"
        marker = destination / "verified.json"
        if marker.is_file() and payload.is_dir():
            metadata = json.loads(marker.read_text(encoding="utf-8"))
            if metadata.get("content_hash") == artifact.content_hash and metadata.get("revision") == artifact.revision:
                self._touch(artifact, _directory_size(payload))
                return payload, True
        if artifact.size_bytes > self.maximum_download_bytes:
            raise RuntimeError("This model exceeds the host's configured download limit")
        self._evict_for(max(artifact.size_bytes, 1))
        if destination.exists():
            shutil.rmtree(destination)
        payload.mkdir(parents=True, mode=0o700)
        try:
            from huggingface_hub import snapshot_download  # type: ignore

            files = _expected_files(artifact)
            snapshot_download(
                repo_id=artifact.source_location,
                revision=artifact.revision,
                local_dir=str(payload),
                allow_patterns=[item["filename"] for item in files] or None,
            )
            _verify_files(payload, files)
            size = _directory_size(payload)
            if size > self.maximum_download_bytes or size > self.limit_bytes:
                raise RuntimeError("Downloaded model exceeds the host's configured storage limits")
            marker.write_text(json.dumps({
                "content_hash": artifact.content_hash,
                "revision": artifact.revision,
                "verified_at": _utc_now(),
                "size": size,
            }, sort_keys=True), encoding="utf-8")
            self._touch(artifact, size)
            return payload, False
        except Exception:
            shutil.rmtree(destination, ignore_errors=True)
            raise

    def report(self) -> list[dict[str, Any]]:
        return [{
            "content_hash": entry.hash,
            "size_bytes": entry.size,
            "artifact_type": entry.artifact_type,
            "source": entry.source,
            "last_access": entry.last_access,
        } for entry in self._load().values()]

    def _touch(self, artifact: VistaArtifactReference, size: int) -> None:
        entries = self._load()
        entries[artifact.content_hash] = CacheEntry(
            hash=artifact.content_hash,
            size=size,
            last_access=_utc_now(),
            artifact_type=artifact.artifact_type,
            source=f"{artifact.source_location}@{artifact.revision}",
        )
        self._save(entries)

    def _evict_for(self, incoming_bytes: int) -> None:
        entries = self._load()
        total = sum(entry.size for entry in entries.values())
        for entry in sorted(entries.values(), key=lambda item: item.last_access):
            if total + incoming_bytes <= self.limit_bytes:
                break
            shutil.rmtree(self.root / entry.hash, ignore_errors=True)
            total -= entry.size
            entries.pop(entry.hash, None)
        if total + incoming_bytes > self.limit_bytes:
            raise RuntimeError("The model cannot fit within the host's cache limit")
        self._save(entries)

    def _load(self) -> dict[str, CacheEntry]:
        if not self.index_path.is_file():
            return {}
        try:
            raw = json.loads(self.index_path.read_text(encoding="utf-8"))
            output: dict[str, CacheEntry] = {}
            for item in raw.get("entries", []):
                entry = CacheEntry(**item)
                _validate_hash(entry.hash)
                if (self.root / entry.hash / "payload").is_dir():
                    output[entry.hash] = entry
            return output
        except (ValueError, TypeError, json.JSONDecodeError):
            return {}

    def _save(self, entries: dict[str, CacheEntry]) -> None:
        temporary = self.index_path.with_suffix(f".{os.getpid()}.tmp")
        temporary.write_text(json.dumps({"version": 1, "entries": [asdict(entry) for entry in entries.values()]}, sort_keys=True), encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, self.index_path)


def _expected_files(artifact: VistaArtifactReference) -> list[dict[str, Any]]:
    files = artifact.metadata.get("files", [])
    if not isinstance(files, list):
        raise ValueError("Model artifact file inventory is malformed")
    output: list[dict[str, Any]] = []
    for item in files:
        if not isinstance(item, dict) or not isinstance(item.get("filename"), str):
            raise ValueError("Model artifact file inventory is malformed")
        filename = item["filename"]
        if filename.startswith("/") or "\\" in filename or any(part in {"", ".", ".."} for part in filename.split("/")):
            raise ValueError("Model artifact contains an unsafe filename")
        digest = item.get("sha256")
        if digest is not None and (not isinstance(digest, str) or len(digest) != 64):
            raise ValueError("Model artifact contains a malformed file hash")
        output.append({"filename": filename, "sha256": digest})
    return output


def _verify_files(root: Path, files: list[dict[str, Any]]) -> None:
    resolved_root = root.resolve()
    for item in files:
        path = root / item["filename"]
        if not path.is_file() or not path.resolve().is_relative_to(resolved_root):
            raise RuntimeError(f"Required model file is missing: {item['filename']}")
        if item["sha256"] and _sha256_file(path) != item["sha256"]:
            raise RuntimeError(f"Model file failed its SHA-256 check: {item['filename']}")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(4 * 1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _directory_size(path: Path) -> int:
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file())


def _validate_hash(value: str) -> None:
    if len(value) != 64 or any(character not in "0123456789abcdef" for character in value):
        raise ValueError("Cache content hash is malformed")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
