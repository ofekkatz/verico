from __future__ import annotations

import os
import stat
import tomllib
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo


@dataclass(frozen=True)
class WorkerConfig:
    api_url: str
    state_dir: Path
    region: str
    node_name: str
    poll_seconds: float
    gpu_index: int
    runtime_images: dict[str, str]
    model_paths: dict[str, Path]
    max_job_seconds: int
    beneficial_owner_reference: str | None = None
    available: bool = True
    maximum_vram_mb: int = 0
    minimum_rate_micros_per_hour: int = 0
    maximum_download_bytes: int = 21_474_836_480
    cache_limit_bytes: int = 53_687_091_200
    schedule_timezone: str = "UTC"
    schedule_windows: tuple[dict[str, Any], ...] = field(default_factory=tuple)

    @property
    def key_path(self) -> Path:
        return self.state_dir / "node-signing-key.pem"

    @property
    def token_path(self) -> Path:
        return self.state_dir / "node-token"

    @property
    def node_id_path(self) -> Path:
        return self.state_dir / "node-id"

    @property
    def coordinator_keys_path(self) -> Path:
        return self.state_dir / "coordinator-keys.json"

    @property
    def cache_dir(self) -> Path:
        return self.state_dir / "cache"

    @classmethod
    def load(cls, path: Path) -> "WorkerConfig":
        raw = tomllib.loads(path.read_text(encoding="utf-8"))
        required = {"api_url", "state_dir", "region", "node_name"}
        missing = sorted(required - raw.keys())
        if missing:
            raise ValueError(f"Missing config fields: {', '.join(missing)}")
        api_url = os.environ.get("VERICO_API_URL", str(raw["api_url"])).rstrip("/")
        if not api_url.startswith("https://") and os.environ.get("VERICO_ALLOW_INSECURE_LOCAL") != "1" and os.environ.get("PROOFLANE_ALLOW_INSECURE_LOCAL") != "1":
            raise ValueError("api_url must use HTTPS")
        runtime_images = _string_map(raw.get("runtime_images", {}), "runtime_images")
        for digest, image in runtime_images.items():
            if not _is_digest(digest) or f"@{digest}" not in image:
                raise ValueError("Every runtime image must be pinned by the same sha256 digest used as its map key")
        model_paths = {key: Path(value).expanduser().resolve() for key, value in _string_map(raw.get("model_paths", {}), "model_paths").items()}
        schedule = raw.get("schedule", {})
        if not isinstance(schedule, dict):
            raise ValueError("schedule must be a table")
        timezone = str(schedule.get("timezone", "UTC"))
        try:
            ZoneInfo(timezone)
        except Exception as error:
            raise ValueError("schedule.timezone is not a known IANA timezone") from error
        windows = _schedule_windows(schedule.get("windows", []))
        return cls(
            api_url=api_url,
            state_dir=Path(str(raw["state_dir"])).expanduser().resolve(),
            region=str(raw["region"]),
            node_name=str(raw["node_name"]),
            poll_seconds=max(1.0, min(60.0, float(raw.get("poll_seconds", 8.0)))),
            gpu_index=max(0, int(raw.get("gpu_index", 0))),
            runtime_images=runtime_images,
            model_paths=model_paths,
            max_job_seconds=max(60, min(86_400, int(raw.get("max_job_seconds", 3_600)))),
            beneficial_owner_reference=str(raw["beneficial_owner_reference"]) if raw.get("beneficial_owner_reference") else None,
            available=bool(raw.get("available", True)),
            maximum_vram_mb=max(0, int(raw.get("maximum_vram_mb", 0))),
            minimum_rate_micros_per_hour=max(0, int(float(raw.get("minimum_rate_usd_per_hour", 0)) * 1_000_000)),
            maximum_download_bytes=max(0, int(float(raw.get("maximum_download_gb", 20)) * 1_073_741_824)),
            cache_limit_bytes=max(536_870_912, int(float(raw.get("cache_limit_gb", 50)) * 1_073_741_824)),
            schedule_timezone=timezone,
            schedule_windows=windows,
        )

    def prepare_state(self) -> None:
        self.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(self.state_dir, 0o700)

    def read_node_token(self) -> str:
        _require_private_file(self.token_path)
        value = self.token_path.read_text(encoding="utf-8").strip()
        if not value.startswith("vc_node_") and not value.startswith("pl_node_"):
            raise ValueError("Stored node token is malformed")
        return value

    def read_node_id(self) -> str:
        _require_private_file(self.node_id_path)
        value = self.node_id_path.read_text(encoding="utf-8").strip()
        if not value.startswith("node_"):
            raise ValueError("Stored node id is malformed")
        return value

    def is_available_now(self) -> bool:
        if not self.available:
            return False
        if not self.schedule_windows:
            return True
        local = datetime.now(ZoneInfo(self.schedule_timezone))
        minute = local.hour * 60 + local.minute
        for window in self.schedule_windows:
            if local.weekday() not in window["days"]:
                continue
            start = _minutes(window["start"])
            end = _minutes(window["end"])
            if (start <= end and start <= minute < end) or (start > end and (minute >= start or minute < end)):
                return True
        return False

    def preferences_payload(self, detected_vram_mb: int) -> dict[str, Any]:
        maximum_vram = min(detected_vram_mb, self.maximum_vram_mb or detected_vram_mb)
        return {
            "available": self.available,
            "maximum_vram_mb": maximum_vram,
            "schedule": {"timezone": self.schedule_timezone, "windows": list(self.schedule_windows)},
            "minimum_rate_micros_per_hour": self.minimum_rate_micros_per_hour,
            "maximum_download_bytes": self.maximum_download_bytes,
            "cache_limit_bytes": self.cache_limit_bytes,
        }


def write_private(path: Path, value: str) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    descriptor = os.open(path, flags, 0o600)
    try:
        os.write(descriptor, value.encode("utf-8"))
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    os.chmod(path, 0o600)


def _require_private_file(path: Path) -> None:
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        raise PermissionError(f"Refusing to read {path}: permissions must be 0600")


def _string_map(value: Any, name: str) -> dict[str, str]:
    if not isinstance(value, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in value.items()):
        raise ValueError(f"{name} must be a string-to-string table")
    return dict(value)


def _is_digest(value: str) -> bool:
    return len(value) == 71 and value.startswith("sha256:") and all(character in "0123456789abcdef" for character in value[7:])


def _schedule_windows(value: Any) -> tuple[dict[str, Any], ...]:
    if not isinstance(value, list) or len(value) > 16:
        raise ValueError("schedule.windows must be a list with at most 16 entries")
    output: list[dict[str, Any]] = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {"days", "start", "end"}:
            raise ValueError("Each schedule window requires days, start, and end")
        days = item["days"]
        if not isinstance(days, list) or not days or any(not isinstance(day, int) or day < 0 or day > 6 for day in days):
            raise ValueError("Schedule days must be integers from 0 (Monday) through 6 (Sunday)")
        start, end = str(item["start"]), str(item["end"])
        _minutes(start)
        _minutes(end)
        output.append({"days": sorted(set(days)), "start": start, "end": end})
    return tuple(output)


def _minutes(value: str) -> int:
    parts = value.split(":")
    if len(parts) != 2 or not all(part.isdigit() for part in parts):
        raise ValueError("Schedule times must use HH:MM")
    hour, minute = map(int, parts)
    if hour > 23 or minute > 59:
        raise ValueError("Schedule times must use HH:MM")
    return hour * 60 + minute
