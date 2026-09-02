from __future__ import annotations

import time
from typing import Any

import httpx


class VericoApiError(RuntimeError):
    def __init__(self, status_code: int, code: str, detail: str, body: dict[str, Any]) -> None:
        super().__init__(f"Verico API {status_code} ({code}): {detail}")
        self.status_code = status_code
        self.code = code
        self.detail = detail
        self.body = body


class NodeRemovalRequested(RuntimeError):
    """Typed terminal control signal; it must never enter the normal retry loop."""

    def __init__(self, control_command: dict[str, Any]) -> None:
        super().__init__("This computer was removed by its provider account owner")
        self.control_command = control_command


class VericoNodeApi:
    def __init__(self, api_url: str, node_token: str | None = None) -> None:
        headers = {"User-Agent": "verico-worker/1.0.0"}
        if node_token:
            headers["Authorization"] = f"Bearer {node_token}"
        self._client = httpx.Client(
            base_url=f"{api_url}/api/v1",
            headers=headers,
            timeout=httpx.Timeout(connect=10, read=45, write=45, pool=10),
            verify=True,
            follow_redirects=False,
            limits=httpx.Limits(max_connections=4, max_keepalive_connections=2),
        )

    def close(self) -> None:
        self._client.close()

    def register(self, enrollment_token: str, payload: dict[str, Any]) -> dict[str, Any]:
        response = self._request("POST", "/nodes/register", json=payload, headers={"X-Verico-Enrollment-Token": enrollment_token})
        return response.json()

    def register_vista(self, enrollment_token: str, payload: dict[str, Any]) -> dict[str, Any]:
        response = self._request("POST", "/vista/nodes/register", json=payload, headers={"X-Verico-Enrollment-Token": enrollment_token})
        return response.json()

    def claim(self) -> dict[str, Any] | None:
        response = self._request("POST", "/leases/claim")
        return None if response.status_code == 204 else response.json()

    def claim_vista(self) -> dict[str, Any] | None:
        try:
            response = self._request("POST", "/vista/leases/claim")
        except VericoApiError as error:
            command = error.body.get("control_command")
            if error.code == "node_revoked" and isinstance(command, dict):
                raise NodeRemovalRequested(command) from error
            raise
        return None if response.status_code == 204 else response.json()

    def node_heartbeat(self, node_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"/vista/nodes/{node_id}/heartbeat", json=payload).json()

    def acknowledge_node_revocation(self, node_id: str, command_id: str) -> dict[str, Any]:
        return self._request(
            "POST", f"/onboarding/nodes/{node_id}/revocation-acknowledgement",
            json={"schema_version": 1, "command_id": command_id, "observed_state": "STOPPED"}, attempts=3,
        ).json()

    def heartbeat_vista(self, lease_id: str, execution_token: str) -> dict[str, Any]:
        return self._request("POST", f"/vista/leases/{lease_id}/heartbeat", json={"execution_token": execution_token}).json()

    def fail_vista(self, lease_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"/vista/leases/{lease_id}/fail", json=payload, attempts=3).json()

    def complete_vista(self, lease_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"/vista/leases/{lease_id}/complete", json=payload, attempts=3).json()

    def heartbeat(self, lease_id: str, generation: int) -> dict[str, Any]:
        return self._request("POST", f"/leases/{lease_id}/heartbeat", json={"generation": generation}).json()

    def complete(self, lease_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"/leases/{lease_id}/complete", json=payload, attempts=3).json()

    def commit(self, lease_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"/leases/{lease_id}/commit", json=payload, attempts=3).json()

    def _request(self, method: str, path: str, *, json: dict[str, Any] | None = None, headers: dict[str, str] | None = None, attempts: int = 2) -> httpx.Response:
        last_error: Exception | None = None
        for attempt in range(attempts):
            try:
                response = self._client.request(method, path, json=json, headers=headers)
                if response.status_code >= 400:
                    body = _problem_body(response)
                    code = _problem_code(body)
                    detail = str(body.get("detail", response.text[:500]))[:500]
                    raise VericoApiError(response.status_code, code, detail, body)
                return response
            except (httpx.ConnectError, httpx.ReadTimeout, httpx.WriteError) as error:
                last_error = error
                if attempt + 1 < attempts:
                    time.sleep(0.5 * (2**attempt))
        raise RuntimeError("Verico API request failed") from last_error


def _problem_body(response: httpx.Response) -> dict[str, Any]:
    try:
        body = response.json()
        return body if isinstance(body, dict) else {}
    except ValueError:
        return {}


def _problem_code(body: dict[str, Any]) -> str:
    for key in ("code", "title"):
        value = body.get(key)
        if isinstance(value, str) and value:
            return value.lower().replace(" ", "_")
    problem_type = body.get("type")
    if isinstance(problem_type, str) and problem_type.rstrip("/"):
        return problem_type.rstrip("/").rsplit("/", 1)[-1].lower()
    return "api_request_failed"


# Compatibility alias for one release so existing deployments do not silently break.
ProoflaneNodeApi = VericoNodeApi
