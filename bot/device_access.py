#!/usr/bin/env python3
"""Read-only access to the deploy_1 measurement device.

The bot talks to deploy_1 over the existing SSH channel for docker/disk
inspection and over the local measurement HTTP API for live service status.
Only fixed, read-only operations are exposed; there is no arbitrary command
tool, no write operation, and no upload/restart path.
"""

from __future__ import annotations

import os
import shlex
import subprocess
from dataclasses import dataclass
from datetime import datetime

import requests


DEVICE_CONTAINERS = ("profilometer-measurement", "measure-v2")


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
        session = requests.Session()
        session.trust_env = False  # deploy_1 is on the LAN; do not use local proxy
        try:
            response = session.get(
                self.http_base.rstrip("/") + "/system/status", timeout=15
            )
            response.raise_for_status()
            data = response.json()
        except Exception as exc:  # noqa: BLE001 - surface a concise tool error
            raise DeviceAccessError(f"deploy_1 system/status failed: {exc}") from exc
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 system/status returned non-object JSON")
        return data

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
