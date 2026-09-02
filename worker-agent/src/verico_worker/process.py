from __future__ import annotations

import os
import signal
import subprocess
import time
from collections.abc import Callable
from pathlib import Path
from threading import Event
from typing import Any


class ExecutionCancelled(RuntimeError):
    """The coordinator invalidated this execution while its child was running."""


def run_cancellable_process(
    command: list[str], *, timeout: float, cancellation_event: Event | None = None,
    cwd: Path | None = None, env: dict[str, str] | None = None,
    preexec_fn: Callable[[], None] | None = None, on_cancel: Callable[[], None] | None = None,
    encoding: str | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a fixed argv process and reliably tear down its process tree on cancellation."""
    creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) if os.name == "nt" else 0
    process = subprocess.Popen(  # noqa: S603 - callers supply fixed, locally constructed argv only
        command, shell=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        cwd=cwd, env=env, preexec_fn=preexec_fn, start_new_session=os.name == "posix",
        creationflags=creationflags, encoding=encoding,
    )
    deadline = time.monotonic() + timeout
    try:
        while True:
            if cancellation_event is not None and cancellation_event.is_set():
                if on_cancel:
                    on_cancel()
                _terminate_process_tree(process)
                raise ExecutionCancelled("Execution was cancelled after its coordinator lease was revoked")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if on_cancel:
                    on_cancel()
                _terminate_process_tree(process)
                raise subprocess.TimeoutExpired(command, timeout)
            try:
                stdout, stderr = process.communicate(timeout=min(0.25, remaining))
                break
            except subprocess.TimeoutExpired:
                continue
    except BaseException:
        if process.poll() is None:
            _terminate_process_tree(process)
        raise
    completed = subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, command, output=stdout, stderr=stderr)
    return completed


def _terminate_process_tree(process: subprocess.Popen[Any]) -> None:
    if process.poll() is not None:
        _close_process_pipes(process)
        return
    try:
        if os.name == "posix":
            os.killpg(process.pid, signal.SIGTERM)
        elif os.name == "nt":
            subprocess.run(  # noqa: S603 - PID comes directly from Popen
                ["taskkill.exe", "/PID", str(process.pid), "/T", "/F"], shell=False,
                capture_output=True, timeout=10, check=False,
            )
        else:
            process.terminate()
        process.wait(timeout=5)
    except (OSError, subprocess.SubprocessError):
        try:
            if os.name == "posix":
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()
            process.wait(timeout=5)
        except (OSError, subprocess.SubprocessError):
            pass
    finally:
        _close_process_pipes(process)


def _close_process_pipes(process: subprocess.Popen[Any]) -> None:
    for stream in (process.stdout, process.stderr, process.stdin):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
