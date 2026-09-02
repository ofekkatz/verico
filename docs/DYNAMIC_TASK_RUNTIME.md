# Dynamic `@verico.task` runtime

## Product experience

A requester writes a normal, top-level Python function, declares its resources
and output schema, and submits a dataset:

```python
@verico.task(
    resources=Resources(gpu=False, min_system_ram_gb=1, min_cpu_cores=2),
    output_schema={"id": "string", "result": "string"},
)
def transform(row: dict[str, str]) -> dict[str, str]:
    return {"id": row["id"], "result": str(int(row["value"]) * 7)}
```

The function body does run on the provider. The end-to-end path is:

1. The SDK serializes the function by value and vendors the matching serializer
   into a deterministic ZIP. It hashes and embeds the bundle in Workload IR.
2. The coordinator validates the Class-A declaration, input and output schemas,
   bundle size, base64 encoding, SHA-256, CPU and memory requirements.
3. The coordinator stores the bundle and inputs, creates a fixed-runtime
   manifest and signs the exact bundle into the lease.
4. Scheduling requires the node's CPU/RAM requirements plus `PYTHON_OCI` and
   `vista.python.map.v1` capabilities.
5. A node advertises those capabilities only when Docker and the exact pinned
   image are already local. Missing prerequisites fail closed; the node does not
   claim the job.
6. The worker rechecks every signed binding, safely extracts the ZIP without
   deserializing it, and starts the fixed container command.
7. The in-container runner deserializes the function, invokes it once per input
   row, canonicalizes JSONL, and enforces the declared keys, string values,
   stable IDs, order, row count and 5 MB output limit.
8. The worker and coordinator independently validate output before the normal
   VISTA receipt, audit and aggregation flow continues.

## Tool research and decision

| Candidate | Decision | Reason |
| --- | --- | --- |
| Python `pickle` alone | Rejected | The standard library warns that unpickling untrusted data can execute arbitrary code, and functions are normally stored by reference rather than carrying their implementation. |
| `cloudpickle` | Transport only | It is designed to ship Python functions by value to remote workers, including code from `__main__`. Its own documentation requires the exact same Python version and warns that it is only for trusted communication. Verico therefore never loads it outside the sandbox. |
| Docker/OCI | Development runtime | It gives a portable Linux runtime on Linux and Windows through Docker Desktop/WSL2 and exposes the namespaces, cgroups, read-only filesystem, capability, privilege and network controls needed for the local MVP. |
| gVisor (`runsc`) | Production hardening candidate | It adds a userspace application-kernel boundary and integrates as an OCI/Docker runtime. It is a sensible next gate for multi-tenant Linux hosts. |
| Firecracker microVMs | Higher-assurance candidate | It provides a stronger VM boundary but requires Linux/KVM and substantially more image, networking and lifecycle orchestration. It is not an appropriate Windows/local first implementation. |

Primary references: [Python pickle security and function semantics](https://docs.python.org/3/library/pickle.html), [cloudpickle design and warnings](https://github.com/cloudpipe/cloudpickle), [Docker run isolation/resource controls](https://docs.docker.com/reference/cli/docker/container/run/), [Docker Engine security](https://docs.docker.com/engine/security/), [Docker Desktop WSL2](https://docs.docker.com/desktop/features/wsl/), [OCI runtime specification](https://github.com/opencontainers/runtime-spec), [gVisor installation and platforms](https://gvisor.dev/docs/user_guide/install/), and [Firecracker requirements](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md).

## Implemented sandbox contract

Dynamic tasks use only this coordinator-selected image:

```text
python:3.12.10-slim-bookworm@sha256:fd95fa221297a88e1cf49c55ec1828edd7c5a428187e67b5d1805692d11588db
```

The worker uses `--pull never`, no network or IPC namespace sharing, a read-only
root filesystem, all Linux capabilities dropped, `no-new-privileges`, a non-root
UID, bounded memory/CPU/PIDs/file descriptors/shared memory, a small `noexec`
tmpfs, no host environment, and read-only mounts containing only the signed
bundle, signed input and fixed runner. It never mounts a workspace, credential
directory, cache, Docker socket or arbitrary host path. Archive member count,
expanded size, symlinks and traversal paths are checked before extraction.

This controls routine task mistakes and is useful for local development. Docker
shares the host kernel; it is not by itself approval to run hostile public code
on production provider machines. Production enablement should require gVisor or
a microVM, image signing/provenance and vulnerability gates, sandbox escape
testing, monitoring, provider opt-in and incident controls.

## Supported scope

The first version intentionally supports:

- Windows x86-64 with Docker Desktop using Linux containers, and Linux x86-64
  with Docker Engine;
- Python 3.12.10 on the requester and in the container;
- independent CPU map tasks using the Python standard library;
- inline JSONL with 1–100,000 consistent rows and string values;
- bundles up to 1 MB and outputs up to 5 MB.

It rejects dependency installation, requester-selected images, external task
artifacts, GPUs, execution-time network, shared mutable state and multi-node
synchronization. The next dependency phase should resolve hashes on the
requester side, bundle wheels by content, validate platform tags and licenses,
scan them, install offline into an immutable derived image, and sign the resulting
image digest. It should not run `pip install` from the network on provider nodes.

## Local test pipeline

1. Install Docker Desktop (Windows, Linux-container mode) or Docker Engine
   (Linux), then pull the exact runtime:

   ```powershell
   docker pull python:3.12.10-slim-bookworm@sha256:fd95fa221297a88e1cf49c55ec1828edd7c5a428187e67b5d1805692d11588db
   ```

2. Use Python 3.12.10 for the SDK and install it:

   ```powershell
   C:\dev\verico-sdk\.venv\Scripts\python.exe -m pip install -e C:\dev\verico-sdk
   ```

3. Restart `verico-node run` after pulling the image. Its next registration or
   heartbeat should include `PYTHON_OCI` and `vista.python.map.v1`. `doctor`
   reports whether the exact image is ready.
4. Start the local coordinator and submit the real dynamic model-training demo:

   ```powershell
   C:\dev\verico-sdk\.venv\Scripts\python.exe C:\dev\verico-sdk\examples\dynamic_task_demo.py
   ```

5. Confirm that the job is assigned to the connected node and returns slope
   `3`, intercept `2`, MSE `0`, and 41 samples.

The unit suites validate serialization, hashes, IR parsing, schema enforcement,
CPU matching, archive safety and the exact Docker control set without requiring
Docker. A live OCI end-to-end run still requires the runtime above.
