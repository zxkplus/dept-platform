#!/usr/bin/env python3
"""Read-only access to the deploy_1 measurement device.

The bot talks to deploy_1 over the existing SSH channel for docker/disk
inspection and over the local measurement HTTP API for live service status.
Only fixed, read-only operations are exposed; there is no arbitrary command
tool, no write operation, and no upload/restart path.
"""

from __future__ import annotations

import os
import re
import shlex
import subprocess
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import requests


DEVICE_CONTAINERS = ("profilometer-measurement", "measure-v2")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")


def _validate_id(value: Any, label: str) -> str:
    text = str(value or "").strip()
    if not ID_RE.fullmatch(text):
        raise DeviceAccessError(f"{label} is not a valid identifier")
    return text


class DeviceAccessError(Exception):
    """A read-only deploy_1 lookup failed or was invalid."""


@dataclass
class DeviceAccess:
    host: str
    user: str
    http_base: str
    ssh_key: str = ""
    timeout: int = 20

    def fetched_at(self) -> str:
        return datetime.now().astimezone().isoformat(timespec="seconds")

    def _ssh(self, command: str, timeout: int | None = None) -> str:
        args = [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "StrictHostKeyChecking=accept-new",
        ]
        if self.ssh_key:
            args.extend(["-i", self.ssh_key, "-o", "IdentitiesOnly=yes"])
        args.extend([f"{self.user}@{self.host}", command])
        try:
            result = subprocess.run(
                args,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout or self.timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise DeviceAccessError("deploy_1 SSH command timed out") from exc
        except OSError as exc:
            raise DeviceAccessError(f"cannot run ssh: {exc}") from exc
        if result.returncode != 0:
            detail = (result.stderr or result.stdout).strip()[:500]
            raise DeviceAccessError(
                f"deploy_1 SSH command failed ({result.returncode}): {detail}"
            )
        return result.stdout

    def system_status(self) -> dict:
        data = self._http_get("/system/status")
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 system/status returned non-object JSON")
        return data

    def _http_get(self, path: str) -> Any:
        session = requests.Session()
        session.trust_env = False  # deploy_1 is on the LAN; do not use local proxy
        try:
            response = session.get(
                self.http_base.rstrip("/") + path, timeout=20
            )
            response.raise_for_status()
            return response.json()
        except Exception as exc:  # noqa: BLE001 - surface a concise tool error
            raise DeviceAccessError(f"deploy_1 HTTP read failed: {exc}") from exc

    def list_models(self) -> dict:
        data = self._http_get("/machine-mvp/models")
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list):
            raise DeviceAccessError("deploy_1 models response has no items list")
        summaries = []
        for model in items:
            if not isinstance(model, dict):
                continue
            summaries.append(
                {
                    "id": model.get("id"),
                    "name": model.get("name"),
                    "revision": model.get("revision"),
                    "updatedAt": model.get("updatedAt"),
                    "measurementReadiness": model.get("measurementReadiness"),
                }
            )
        return {"total": len(summaries), "items": summaries}

    def list_runs(self, model_id: Any, limit: int = 20) -> dict:
        model = _validate_id(model_id, "model_id")
        try:
            max_items = max(1, min(int(limit), 100))
        except (TypeError, ValueError) as exc:
            raise DeviceAccessError("limit must be an integer") from exc
        data = self._http_get("/machine-mvp/models/" + model + "/runs")
        items = data.get("items") if isinstance(data, dict) else None
        if not isinstance(items, list):
            raise DeviceAccessError("deploy_1 runs response has no items list")
        runs = [item for item in items if isinstance(item, dict)]
        runs.sort(key=lambda item: str(item.get("startedAt") or ""), reverse=True)
        summaries = []
        for run in runs[:max_items]:
            summaries.append(
                {
                    "id": run.get("id"),
                    "status": run.get("status"),
                    "step": run.get("step"),
                    "startedAt": run.get("startedAt"),
                    "finishedAt": run.get("finishedAt"),
                    "cycleStartedAt": run.get("cycleStartedAt"),
                    "error": (str(run.get("error") or "")[:600] or None),
                }
            )
        return {"model_id": model, "total": len(runs), "items": summaries}

    def get_run(self, run_id: Any, tail_logs: int = 0) -> dict:
        run = _validate_id(run_id, "run_id")
        try:
            log_tail = max(0, min(int(tail_logs or 0), 50))
        except (TypeError, ValueError) as exc:
            raise DeviceAccessError("tail_logs must be an integer") from exc
        data = self._http_get("/machine-mvp/runs/" + run)
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 run response is not an object")
        results = data.get("results")
        logs = data.get("logs")
        summary: dict[str, Any] = {
            "id": data.get("id"),
            "modelID": data.get("modelID"),
            "mode": data.get("mode"),
            "action": data.get("action"),
            "status": data.get("status"),
            "step": data.get("step"),
            "startedAt": data.get("startedAt"),
            "finishedAt": data.get("finishedAt"),
            "cycleStartedAt": data.get("cycleStartedAt"),
            "error": (str(data.get("error") or "")[:2000] or None),
            "completionWritten": data.get("completionWritten"),
            "results_count": len(results) if isinstance(results, list) else 0,
            "logs_count": len(logs) if isinstance(logs, list) else 0,
            "stages": data.get("stages"),
        }
        if isinstance(results, list) and results:
            serialized = str(results)
            if len(serialized) <= 8000:
                summary["results"] = results
            else:
                summary["results_note"] = "结果过大，已只保留 results_count"
        if isinstance(logs, list) and log_tail:
            summary["logs_tail"] = logs[-log_tail:]
        return summary

    def docker_ps(self) -> str:
        return self._ssh(
            "sudo -n /usr/bin/docker ps --format '{{.Names}}|{{.Status}}|{{.Image}}'"
        )

    def docker_logs(self, container: str, tail: int = 80) -> str:
        if container not in DEVICE_CONTAINERS:
            raise DeviceAccessError(
                "container must be one of: " + ", ".join(DEVICE_CONTAINERS)
            )
        try:
            lines = max(1, min(int(tail), 200))
        except (TypeError, ValueError) as exc:
            raise DeviceAccessError("tail must be an integer") from exc
        return self._ssh(
            "sudo -n /usr/bin/docker logs --timestamps --tail "
            + str(lines)
            + " "
            + shlex.quote(container)
            + " 2>&1"
        )

    def disk(self) -> str:
        return self._ssh("df -h / /data")

    def uptime(self) -> str:
        return self._ssh("uptime")


def device_access_from_env() -> DeviceAccess | None:
    """Build the device accessor only when DEPLOY1_HOST is configured."""
    host = os.getenv("DEPLOY1_HOST", "").strip()
    if not host:
        return None
    user = os.getenv("DEPLOY1_USER", "industai").strip()
    http_base = os.getenv(
        "DEPLOY1_HTTP_BASE", f"http://{host}:6510/api/measurement/v1"
    ).strip()
    key = os.getenv("DEPLOY1_SSH_KEY", "").strip()
    return DeviceAccess(host=host, user=user, http_base=http_base, ssh_key=key)
