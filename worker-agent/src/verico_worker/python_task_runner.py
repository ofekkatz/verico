from __future__ import annotations

import argparse
import contextlib
import json
import os
import platform
import sys
from pathlib import Path
from typing import TextIO


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-schema", required=True)
    args = parser.parse_args()

    protocol_stdout_fd = os.dup(sys.stdout.fileno())
    protocol_stderr_fd = os.dup(sys.stderr.fileno())
    with os.fdopen(protocol_stdout_fd, "w", encoding="utf-8") as protocol_stdout, \
            os.fdopen(protocol_stderr_fd, "w", encoding="utf-8") as protocol_stderr, \
            open(os.devnull, "w", encoding="utf-8") as sink:
        # Redirect the actual descriptors before importing or deserializing any
        # bundle-controlled code. Python-level redirect_stdout alone can be
        # bypassed with os.write or inherited child-process descriptors.
        os.dup2(sink.fileno(), sys.stdout.fileno())
        os.dup2(sink.fileno(), sys.stderr.fileno())
        try:
            _execute(args, protocol_stdout)
        except BaseException as error:
            print(f"{type(error).__name__}: {str(error)[:500]}", file=protocol_stderr, flush=True)
            raise SystemExit(1) from None


def _execute(args: argparse.Namespace, protocol_stdout: TextIO) -> None:
    if platform.python_version() != "3.12.10":
        raise RuntimeError("The Python task runner is not using its pinned interpreter version")

    bundle = Path(args.bundle).resolve()
    sys.path.insert(0, str(bundle / "vendor"))
    import cloudpickle  # type: ignore

    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
    function_name = manifest.get("function_name") if isinstance(manifest, dict) else None
    if not isinstance(function_name, str) or not function_name or len(function_name) > 256:
        raise RuntimeError("Task bundle function name is invalid")
    if manifest != {
        "cloudpickle_version": cloudpickle.__version__,
        "format": "verico-python-function-v1",
        "function_name": function_name,
        "python_version": "3.12.10",
        "serialization": "cloudpickle-protocol-5",
    }:
        raise RuntimeError("Task bundle manifest does not match the fixed Python runtime")
    with (bundle / "function.pkl").open("rb") as handle:
        function = cloudpickle.load(handle)
    if not callable(function):
        raise RuntimeError("Task bundle did not contain a callable")

    schema = json.loads(args.output_schema)
    if not isinstance(schema, dict) or "id" not in schema or any(value != "string" for value in schema.values()):
        raise RuntimeError("Signed output schema is invalid")
    expected_keys = set(schema)
    output_bytes = 0
    with Path(args.input).open("r", encoding="utf-8") as source:
        for index, line in enumerate(source, start=1):
            row = json.loads(line)
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                raise RuntimeError(f"Input row {index} is invalid")
            with contextlib.redirect_stdout(sys.stdout), contextlib.redirect_stderr(sys.stderr):
                result = function(dict(row))
            if not isinstance(result, dict) or set(result) != expected_keys:
                raise RuntimeError(f"Task result {index} does not match the declared output schema")
            if result.get("id") != row["id"] or any(not isinstance(value, str) for value in result.values()):
                raise RuntimeError(f"Task result {index} changed its id or returned a non-string value")
            encoded = json.dumps(result, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            output_bytes += len(encoded.encode("utf-8")) + 1
            if output_bytes > 5_000_000:
                raise RuntimeError("Task output exceeds the 5 MB limit")
            print(encoded, file=protocol_stdout, flush=True)


if __name__ == "__main__":
    main()
