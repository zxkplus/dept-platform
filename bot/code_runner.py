"""Sandboxed Python execution for generated images and small calculations.

User-supplied Python runs in a one-shot Docker container with no network,
a read-only root filesystem, a small tmpfs and only a temporary work
directory mounted writable.  Only image files produced in that directory are
returned to the bot; the caller decides whether to attach them to a reply.
"""

from __future__ import annotations

import contextvars
import os
import shutil
import subprocess
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image


IMAGE_MIME_BY_SUFFIX = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
HTML_MIME_BY_SUFFIX = {
    ".html": "text/html",
    ".htm": "text/html",
}
MAX_CODE_CHARS = 20000
MAX_IMAGE_COUNT = 6
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_HTML_COUNT = 2
MAX_HTML_BYTES = 5 * 1024 * 1024
MAX_OUTPUT_CHARS = 12000


class CodeRunnerError(Exception):
    """Code execution failed or was unavailable."""


@dataclass
class GeneratedImage:
    path: Path
    name: str
    mime_type: str
    width: int
    height: int
    workdir: Path


@dataclass
class GeneratedHtml:
    path: Path
    name: str
    mime_type: str
    workdir: Path


code_artifacts: contextvars.ContextVar[list[GeneratedImage] | None] = (
    contextvars.ContextVar("superagent_code_artifacts", default=None)
)
code_html_artifacts: contextvars.ContextVar[list[GeneratedHtml] | None] = (
    contextvars.ContextVar("superagent_code_html_artifacts", default=None)
)


def cleanup_artifacts(images: list[GeneratedImage | GeneratedHtml]) -> None:
    for workdir in {image.workdir for image in images}:
        shutil.rmtree(workdir, ignore_errors=True)


class PythonSandbox:
    def __init__(
        self,
        image: str = "superagent-code-sandbox:latest",
        timeout: int = 20,
        memory: str = "512m",
        cpus: str = "1",
    ) -> None:
        self.image = image
        self.timeout = timeout
        self.memory = memory
        self.cpus = cpus

    def available(self) -> bool:
        docker = shutil.which("docker")
        if not docker:
            return False
        try:
            result = subprocess.run(
                [docker, "image", "inspect", self.image],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            return False
        return result.returncode == 0

    def run(self, code: str, timeout: int | None = None) -> dict[str, Any]:
        if not isinstance(code, str) or not code.strip():
            raise CodeRunnerError("code must be a non-empty string")
        if len(code) > MAX_CODE_CHARS:
            raise CodeRunnerError(f"code is longer than {MAX_CODE_CHARS} characters")
        try:
            seconds = max(1, min(int(timeout or self.timeout), 30))
        except (TypeError, ValueError) as exc:
            raise CodeRunnerError("timeout must be an integer") from exc

        docker = shutil.which("docker")
        if not docker:
            raise CodeRunnerError("docker is not available")
        workdir = Path(tempfile.mkdtemp(prefix="superagent-code-"))
        container = "superagent-code-" + uuid.uuid4().hex[:16]
        images: list[GeneratedImage] = []
        try:
            (workdir / "main.py").write_text(code, encoding="utf-8")
            command = [
                docker,
                "run",
                "--rm",
                "--name",
                container,
                "--pull=never",
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "--memory",
                self.memory,
                "--memory-swap",
                self.memory,
                "--cpus",
                str(self.cpus),
                "--pids-limit",
                "128",
                "--tmpfs",
                "/tmp:rw,noexec,nosuid,size=64m",
                "--user",
                "1000:1000",
                "-e",
                "HOME=/tmp",
                "-e",
                "MPLCONFIGDIR=/tmp/mpl",
                "-e",
                "MPLBACKEND=Agg",
                "-v",
                f"{workdir}:/work:rw",
                "-w",
                "/work",
                self.image,
                "python3",
                "/opt/superagent/run.py",
                "/work/main.py",
            ]
            try:
                result = subprocess.run(
                    command,
                    capture_output=True,
                    text=True,
                    errors="replace",
                    timeout=seconds,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                subprocess.run(
                    [docker, "rm", "-f", container],
                    capture_output=True,
                    timeout=10,
                    check=False,
                )
                shutil.rmtree(workdir, ignore_errors=True)
                raise CodeRunnerError(
                    f"code execution timed out after {seconds}s"
                ) from exc
            except OSError as exc:
                shutil.rmtree(workdir, ignore_errors=True)
                raise CodeRunnerError(f"cannot start sandbox: {exc}") from exc

            images = self._collect_images(workdir)
            html_collector = code_html_artifacts.get()
            html = self._collect_html(workdir) if html_collector is not None else []
            collector = code_artifacts.get()
            keep_images = collector is not None and bool(images)
            keep_html = html_collector is not None and bool(html)
            if keep_images:
                collector.extend(images)
            if keep_html:
                html_collector.extend(html)
            if keep_images or keep_html:
                pass
            else:
                shutil.rmtree(workdir, ignore_errors=True)
                images = []
                html = []

            return {
                "ok": result.returncode == 0,
                "exit_code": result.returncode,
                "stdout": result.stdout[-MAX_OUTPUT_CHARS:],
                "stderr": result.stderr[-MAX_OUTPUT_CHARS:],
                "images": [
                    {
                        "name": image.name,
                        "mime_type": image.mime_type,
                        "width": image.width,
                        "height": image.height,
                    }
                    for image in images
                ],
                "html": [
                    {
                        "name": artifact.name,
                        "mime_type": artifact.mime_type,
                    }
                    for artifact in html
                ],
            }
        finally:
            if not images:
                shutil.rmtree(workdir, ignore_errors=True)

    @staticmethod
    def _collect_images(workdir: Path) -> list[GeneratedImage]:
        images: list[GeneratedImage] = []
        for path in sorted(workdir.rglob("*")):
            if not path.is_file() or path.name == "main.py":
                continue
            mime_type = IMAGE_MIME_BY_SUFFIX.get(path.suffix.lower())
            if not mime_type:
                continue
            try:
                if path.stat().st_size > MAX_IMAGE_BYTES:
                    continue
                with Image.open(path) as image:
                    width, height = image.size
                    image.verify()
            except Exception:
                continue
            images.append(
                GeneratedImage(
                    path=path,
                    name=path.name,
                    mime_type=mime_type,
                    width=width,
                    height=height,
                    workdir=workdir,
                )
            )
            if len(images) >= MAX_IMAGE_COUNT:
                break
        return images

    @staticmethod
    def _collect_html(workdir: Path) -> list[GeneratedHtml]:
        artifacts: list[GeneratedHtml] = []
        for path in sorted(workdir.rglob("*")):
            if not path.is_file() or path.name == "main.py":
                continue
            mime_type = HTML_MIME_BY_SUFFIX.get(path.suffix.lower())
            if not mime_type:
                continue
            try:
                if path.stat().st_size > MAX_HTML_BYTES:
                    continue
            except OSError:
                continue
            artifacts.append(
                GeneratedHtml(
                    path=path,
                    name=path.name,
                    mime_type=mime_type,
                    workdir=workdir,
                )
            )
            if len(artifacts) >= MAX_HTML_COUNT:
                break
        return artifacts


def code_runner_from_env() -> PythonSandbox | None:
    if os.getenv("SUPERAGENT_CODE_SANDBOX", "").strip().lower() not in {
        "1",
        "true",
        "yes",
        "on",
    }:
        return None
    try:
        timeout = int(os.getenv("CODE_SANDBOX_TIMEOUT", "20") or "20")
    except ValueError:
        timeout = 20
    return PythonSandbox(
        image=os.getenv("CODE_SANDBOX_IMAGE", "superagent-code-sandbox:latest").strip()
        or "superagent-code-sandbox:latest",
        timeout=timeout,
    )
