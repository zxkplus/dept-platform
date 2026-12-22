#!/usr/bin/env python3
"""Controlled one-shot bridge for DSH business tools.

Reads ONE JSON request from stdin, dispatches to an allowlisted operation, and writes ONE JSON
response to stdout.  It never imports ``superagent_bot`` (no Mattermost/LLM/network client), never
accepts arbitrary module names or commands, and only exposes the read-only code helpers, the existing
Docker Python sandbox and the attachment text extractor.  Write/device operations are added by the
device-tools task and must check the actor against ``SUPERAGENT_WRITE_USERS`` here as well.

Invocation from the Node wrapper::

    python3 -E -s -B bot/dsh_tool_bridge.py

``-E -s -B`` ignores PYTHON* environment variables/user site and skips bytecode; the script directory
is kept on sys.path so sibling modules (code_access.py, code_runner.py, chat_files.py) import normally.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import traceback
from pathlib import Path
from typing import Any, Callable

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import chat_files  # noqa: E402
import code_access  # noqa: E402
import code_runner  # noqa: E402
import device_access  # noqa: E402

MAX_REQUEST_BYTES = 256 * 1024
MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
MAX_NAME_CHARS = 200
PROTOCOL_VERSION = 1

# Fixed dispatch table; adding an op requires editing this table and the Node tool schema.
OPS: dict[str, str] = {
    "code.search": "read",
    "code.read": "read",
    "code.list_files": "read",
    "code.repo_info": "read",
    "device.system_status": "read",
    "device.docker_ps": "read",
    "device.docker_logs": "read",
    "device.disk": "read",
    "device.uptime": "read",
    "device.list_models": "read",
    "device.list_runs": "read",
    "device.get_run": "read",
    "device.gantt_data": "read",
    "device.get_model": "read",
    "device.read_model": "read",
    "device.update_model": "write",
    "device.trial_model": "write",
    "python.run": "read",
    "chat.extract_text": "read",
}

WRITE_OPS = frozenset({"device.update_model", "device.trial_model"})
DEVICE_TOOLS = {
    "device.system_status": "deploy1_system_status",
    "device.docker_ps": "deploy1_docker_ps",
    "device.docker_logs": "deploy1_docker_logs",
    "device.disk": "deploy1_disk",
    "device.uptime": "deploy1_uptime",
    "device.list_models": "deploy1_list_models",
    "device.list_runs": "deploy1_list_runs",
    "device.get_run": "deploy1_get_run",
    "device.gantt_data": "deploy1_get_gantt_data",
    "device.get_model": "deploy1_get_model",
    "device.read_model": "deploy1_read_model",
    "device.update_model": "deploy1_update_model",
    "device.trial_model": "deploy1_trial_model",
}
ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,96}$")


class BridgeError(Exception):
    """A declared bridge failure with a stable error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}


def emit(payload: dict[str, Any]) -> None:
    """Write one UTF-8 JSON response regardless of the child process locale."""
    sys.stdout.buffer.write(json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_str(args: dict[str, Any], key: str, *, max_chars: int | None = None) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise BridgeError("invalid", f"{key} must be a non-empty string")
    if max_chars is not None and len(value) > max_chars:
        raise BridgeError("invalid", f"{key} is longer than {max_chars} characters")
    if "\x00" in value:
        raise BridgeError("invalid", f"{key} must not contain a NUL byte")
    return value


def _optional_int(args: dict[str, Any], key: str, default: int, *, minimum: int, maximum: int) -> int:
    value = args.get(key, default)
    if not _is_int(value):
        raise BridgeError("invalid", f"{key} must be an integer")
    if value < minimum or value > maximum:
        raise BridgeError("invalid", f"{key} must be between {minimum} and {maximum}")
    return value


def _optional_str(args: dict[str, Any], key: str, default: str = "") -> str:
    value = args.get(key, default)
    if not isinstance(value, str):
        raise BridgeError("invalid", f"{key} must be a string")
    if "\x00" in value:
        raise BridgeError("invalid", f"{key} must not contain a NUL byte")
    return value


def _optional_bool(args: dict[str, Any], key: str, default: bool = False) -> bool:
    value = args.get(key, default)
    if not isinstance(value, bool):
        raise BridgeError("invalid", f"{key} must be a boolean")
    return value


def _require_id(args: dict[str, Any], key: str) -> str:
    value = _require_str(args, key)
    if not ID_PATTERN.fullmatch(value):
        raise BridgeError("invalid", f"{key} is not a valid identifier")
    return value


def _validate_changes(value: Any, *, required: bool = True) -> list[dict[str, Any]]:
    if value is None:
        if required:
            raise BridgeError("invalid", "changes must be a non-empty list")
        return []
    if not isinstance(value, list):
        raise BridgeError("invalid", "changes must be a list")
    if required and not value:
        raise BridgeError("invalid", "changes must be a non-empty list")
    for change in value:
        if not isinstance(change, dict) or "path" not in change or "value" not in change:
            raise BridgeError("invalid", "each change must contain path and value")
        if not isinstance(change.get("path"), str) or not change["path"].strip():
            raise BridgeError("invalid", "change path must be a non-empty string")
    return value


def _repo_available_error(exc: Exception) -> BridgeError:
    message = str(exc)
    lowered = message.lower()
    if "not available" in lowered or "not configured" in lowered or "does not exist" in lowered:
        return BridgeError("unavailable", message)
    if "timed out" in lowered:
        return BridgeError("timeout", message)
    if (
        "must be" in lowered
        or "must not" in lowered
        or "not found" in lowered
        or "not an integer" in lowered
        or "binary" in lowered
        or "past end of file" in lowered
        or "blocked by" in lowered
    ):
        return BridgeError("invalid", message)
    return BridgeError("backend", message)


def _runner_error(exc: Exception) -> BridgeError:
    message = str(exc)
    lowered = message.lower()
    if "timed out" in lowered:
        return BridgeError("timeout", message)
    if "docker is not available" in lowered or "cannot start sandbox" in lowered:
        return BridgeError("unavailable", message)
    if "must be" in lowered or "longer than" in lowered or "integer" in lowered:
        return BridgeError("invalid", message)
    return BridgeError("backend", message)


def _device_error(exc: Exception) -> BridgeError:
    message = str(exc)
    lowered = message.lower()
    if "revision conflict" in lowered:
        return BridgeError("conflict", message)
    if "timed out" in lowered:
        return BridgeError("timeout", message)
    if "not configured" in lowered:
        return BridgeError("unavailable", message)
    if (
        "not a valid identifier" in lowered
        or "must be" in lowered
        or "must contain" in lowered
        or "protected" in lowered
        or "not writable" in lowered
        or "json pointer" in lowered
        or "not found" in lowered
        or "out of range" in lowered
        or "belongs to model" in lowered
        or "no default archived image" in lowered
        or "no archived images" in lowered
        or "has no " in lowered
        or "cannot replace the whole" in lowered
        or "trial job" in lowered
    ):
        return BridgeError("invalid", message)
    return BridgeError("backend", message)


def _code_handler(op: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    def access():
        instance = code_access.code_access_from_env()
        if instance is None:
            raise BridgeError("unavailable", "code access is not configured")
        return instance

    def run(args: dict[str, Any]) -> dict[str, Any]:
        try:
            if op == "code.search":
                query = _require_str(args, "query", max_chars=code_access.MAX_QUERY_LENGTH)
                if "\n" in query or "\r" in query:
                    raise BridgeError("invalid", "query must be a single line")
                repo = args.get("repo") if args.get("repo") is not None else None
                if repo is not None and not isinstance(repo, str):
                    raise BridgeError("invalid", "repo must be a string")
                max_results = _optional_int(args, "max_results", 12, minimum=1, maximum=code_access.MAX_SEARCH_RESULTS)
                hits = access().search(query, repo=repo, max_results=max_results)
                return {
                    "ok": True,
                    "query": query,
                    "count": len(hits),
                    "results": [hit.as_dict() for hit in hits],
                }
            if op == "code.read":
                repo = _require_str(args, "repo")
                path = _require_str(args, "path")
                start = _optional_int(args, "start_line", 1, minimum=1, maximum=1_000_000)
                end = _optional_int(args, "end_line", 80, minimum=1, maximum=1_000_000)
                if end < start:
                    raise BridgeError("invalid", "end_line must be >= start_line")
                return {"ok": True, **access().read_file(repo, path, start, end)}
            if op == "code.list_files":
                repo = _require_str(args, "repo")
                prefix = _optional_str(args, "prefix", "")
                limit = _optional_int(args, "limit", 80, minimum=1, maximum=200)
                return {"ok": True, **access().list_files(repo, prefix, limit)}
            if op == "code.repo_info":
                repo = args.get("repo") if args.get("repo") is not None else None
                if repo is not None and not isinstance(repo, str):
                    raise BridgeError("invalid", "repo must be a string")
                return {"ok": True, "repos": access().repo_info(repo)}
            raise BridgeError("invalid", f"unknown code op: {op}")
        except code_access.CodeAccessError as exc:
            mapped = _repo_available_error(exc)
            raise mapped from exc

    return run


def _python_handler(args: dict[str, Any], limits: dict[str, Any]) -> dict[str, Any]:
    code = _require_str(args, "code", max_chars=code_runner.MAX_CODE_CHARS)
    timeout = _optional_int(args, "timeout", 20, minimum=1, maximum=30)

    raw_artifact_dir = args.get("artifact_dir")
    if not isinstance(raw_artifact_dir, str) or not raw_artifact_dir:
        raise BridgeError("invalid", "artifact_dir is required")
    if "\x00" in raw_artifact_dir or not os.path.isabs(raw_artifact_dir):
        raise BridgeError("invalid", "artifact_dir must be an absolute path")
    artifact_dir = Path(raw_artifact_dir)
    if artifact_dir.is_symlink() or not artifact_dir.is_dir():
        raise BridgeError("invalid", "artifact_dir must be an existing non-symlink directory")

    sandbox = code_runner.code_runner_from_env()
    if sandbox is None:
        raise BridgeError("unavailable", "python sandbox is not configured or unavailable")

    token = code_runner.code_artifacts.set([])
    html_token = code_runner.code_html_artifacts.set([])
    images: list[Any] = []
    html: list[Any] = []
    result: dict[str, Any] | None = None
    try:
        try:
            result = sandbox.run(code, timeout)
        except code_runner.CodeRunnerError as exc:
            raise _runner_error(exc) from exc
        images = list(code_runner.code_artifacts.get() or [])
        html = list(code_runner.code_html_artifacts.get() or [])
        out_images: list[dict[str, Any]] = []
        out_html: list[dict[str, Any]] = []
        used_names: set[str] = set()
        try:
            for image in images[: code_runner.MAX_IMAGE_COUNT]:
                source = Path(image.path)
                try:
                    info = source.stat()
                except OSError:
                    continue
                if not source.is_file() or info.st_size > code_runner.MAX_IMAGE_BYTES:
                    continue
                original = Path(image.name).name
                name = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in original)[:MAX_NAME_CHARS]
                if not name or name in {".", ".."}:
                    name = source.name
                if name in used_names:
                    stem = Path(name).stem
                    suffix = Path(name).suffix
                    index = 2
                    while f"{stem}-{index}{suffix}" in used_names:
                        index += 1
                    name = f"{stem}-{index}{suffix}"
                target = artifact_dir / name
                if target.exists() or target.is_symlink():
                    raise BridgeError("backend", f"artifact name already exists in artifact_dir: {name}")
                shutil.copyfile(source, target)
                os.chmod(target, 0o600)
                used_names.add(name)
                out_images.append(
                    {
                        "name": name,
                        "mime_type": image.mime_type,
                        "width": image.width,
                        "height": image.height,
                        "path": name,
                    }
                )
            for artifact in html[: code_runner.MAX_HTML_COUNT]:
                source = Path(artifact.path)
                try:
                    info = source.stat()
                except OSError:
                    continue
                if not source.is_file() or info.st_size > code_runner.MAX_HTML_BYTES:
                    continue
                original = Path(artifact.name).name
                name = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in original)[:MAX_NAME_CHARS]
                if not name or name in {".", ".."}:
                    name = source.name
                if name in used_names:
                    stem = Path(name).stem
                    suffix = Path(name).suffix
                    index = 2
                    while f"{stem}-{index}{suffix}" in used_names:
                        index += 1
                    name = f"{stem}-{index}{suffix}"
                target = artifact_dir / name
                if target.exists() or target.is_symlink():
                    raise BridgeError("backend", f"artifact name already exists in artifact_dir: {name}")
                shutil.copyfile(source, target)
                os.chmod(target, 0o600)
                used_names.add(name)
                out_html.append({
                    "name": name,
                    "mime_type": artifact.mime_type,
                    "path": name,
                })
        finally:
            code_runner.cleanup_artifacts(images + html)
        return {
            "ok": bool(result.get("ok", False)),
            "exit_code": result.get("exit_code"),
            "stdout": result.get("stdout", ""),
            "stderr": result.get("stderr", ""),
            "images": out_images,
            "html": out_html,
        }
    finally:
        code_runner.code_artifacts.reset(token)
        code_runner.code_html_artifacts.reset(html_token)


def _chat_handler(args: dict[str, Any], limits: dict[str, Any]) -> dict[str, Any]:
    raw_path = _require_str(args, "path", max_chars=4096)
    raw_root = _require_str(args, "allowed_root", max_chars=4096)
    if not os.path.isabs(raw_path) or not os.path.isabs(raw_root):
        raise BridgeError("invalid", "path and allowed_root must be absolute")
    try:
        root_real = Path(os.path.realpath(raw_root))
        file_real = Path(os.path.realpath(raw_path))
    except OSError as exc:
        raise BridgeError("invalid", f"cannot resolve attachment path: {exc}") from exc
    if not root_real.is_dir():
        raise BridgeError("invalid", "allowed_root is not a directory")
    try:
        file_real.relative_to(root_real)
    except ValueError as exc:
        raise BridgeError("invalid", "attachment path is outside allowed_root") from exc
    if file_real == root_real:
        raise BridgeError("invalid", "attachment path is not a regular file")
    try:
        stat_result = file_real.stat()
    except OSError as exc:
        raise BridgeError("invalid", f"attachment is not readable: {exc}") from exc
    if not file_real.is_file():
        raise BridgeError("invalid", "attachment path is not a regular file")
    max_bytes = MAX_ATTACHMENT_BYTES
    requested_limit = limits.get("maxAttachmentBytes")
    if _is_int(requested_limit) and requested_limit > 0:
        max_bytes = min(max_bytes, requested_limit)
    if stat_result.st_size > max_bytes:
        raise BridgeError("limit", f"attachment is {stat_result.st_size} bytes, over the {max_bytes}-byte limit")

    name = args.get("name") if isinstance(args.get("name"), str) and args.get("name") else file_real.name
    extension = args.get("extension") if isinstance(args.get("extension"), str) else Path(name).suffix.lstrip(".")
    extension = extension.lower()
    try:
        text, note = chat_files.extract_text(file_real, str(name), extension)
    except Exception as exc:  # noqa: BLE001 - extraction errors are reported, not fatal
        raise BridgeError("backend", f"attachment extraction failed: {type(exc).__name__}: {exc}") from exc
    return {
        "ok": True,
        "path": str(args.get("display_path") or str(file_real)),
        "name": str(name),
        "extension": extension,
        "bytes": stat_result.st_size,
        "text": text,
        "note": note,
    }


def _actor_user_id(actor: Any) -> str:
    if not isinstance(actor, dict):
        raise BridgeError("unauthorized", "model writes require an authorized user")
    user_id = actor.get("mattermostUserId")
    if not isinstance(user_id, str) or not ID_PATTERN.fullmatch(user_id):
        raise BridgeError("unauthorized", "model writes require an authorized user")
    return user_id


def _device_handler(op: str, args: dict[str, Any], actor: Any) -> dict[str, Any]:
    writing = op in WRITE_OPS
    if writing:
        # Double check in the bridge: Node already resolved the current turn's Mattermost user
        # through the identity tracker and checked writeUsers.  Missing/unknown actor fails closed
        # before any device read/write call.
        user_id = _actor_user_id(actor)
        if user_id not in device_access.device_write_users_from_env():
            raise BridgeError("unauthorized", "model writes require an authorized user")

    device = device_access.device_access_from_env()
    if device is None:
        raise BridgeError("unavailable", "deploy_1 is not configured")
    tool = DEVICE_TOOLS[op]
    try:
        if op == "device.system_status":
            result: dict[str, Any] = {"data": device.system_status()}
        elif op == "device.docker_ps":
            result = {"containers": device.docker_ps()[:12000]}
        elif op == "device.docker_logs":
            container = _require_str(args, "container")
            if container not in device_access.DEVICE_CONTAINERS:
                raise BridgeError("invalid", "container is not an allowed deploy_1 container")
            tail = _optional_int(args, "tail", 80, minimum=1, maximum=200)
            result = {"container": container, "logs": device.docker_logs(container, tail)[:20000]}
        elif op == "device.disk":
            result = {"df": device.disk()[:6000]}
        elif op == "device.uptime":
            result = {"uptime": device.uptime()[:2000]}
        elif op == "device.list_models":
            result = device.list_models()
        elif op == "device.list_runs":
            model_id = _require_id(args, "model_id")
            limit = _optional_int(args, "limit", 20, minimum=1, maximum=100)
            result = device.list_runs(model_id, limit)
        elif op == "device.get_run":
            run_id = _require_id(args, "run_id")
            tail_logs = _optional_int(args, "tail_logs", 0, minimum=0, maximum=50)
            result = device.get_run(run_id, tail_logs)
        elif op == "device.gantt_data":
            run_id = _require_id(args, "run_id")
            result = device.get_gantt_data(run_id)
        elif op == "device.get_model":
            model_id = _require_id(args, "model_id")
            result = device.get_model_summary(model_id)
        elif op == "device.read_model":
            model_id = _require_id(args, "model_id")
            path = _optional_str(args, "path", "")
            result = device.read_model_path(model_id, path)
        elif op == "device.update_model":
            model_id = _require_id(args, "model_id")
            expected_revision = args.get("expected_revision")
            if not _is_int(expected_revision):
                raise BridgeError("invalid", "expected_revision must be an integer")
            changes = _validate_changes(args.get("changes"), required=True)
            dry_run = _optional_bool(args, "dry_run", False)
            result = device.update_model(model_id, expected_revision, changes, dry_run=dry_run)
        elif op == "device.trial_model":
            model_id = _require_id(args, "model_id")
            run_id = _require_id(args, "run_id")
            role = _require_str(args, "role")
            if role not in {"localization", "direction", "measurement", "search"}:
                raise BridgeError("invalid", "role must be localization, direction, measurement, or search")
            image_index = args.get("image_index")
            if image_index is not None and (not _is_int(image_index) or image_index < 0):
                raise BridgeError("invalid", "image_index must be a non-negative integer")
            item_id = _optional_str(args, "item_id", "")
            changes = _validate_changes(args.get("changes"), required=False)
            job_kind = _optional_str(args, "job_kind", "")
            if job_kind and job_kind not in {"localization_preview", "run"}:
                raise BridgeError("invalid", "job_kind must be localization_preview or run")
            result = device.trial_model(
                model_id,
                run_id,
                role,
                image_index=image_index,
                item_id=item_id,
                changes=changes,
                job_kind=job_kind,
            )
        else:  # pragma: no cover - guarded by OPS
            raise BridgeError("invalid", f"unknown device op: {op}")
    except device_access.DeviceAccessError as exc:
        raise _device_error(exc) from exc
    return {"ok": True, "tool": tool, "device": "deploy_1", "fetched_at": device.fetched_at(), **result}


def _validate_args(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise BridgeError("invalid", "args must be a JSON object")
    return value


def _validate_limits(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise BridgeError("invalid", "limits must be a JSON object")
    return value


def handle_request(request: Any) -> dict[str, Any]:
    """Handle one decoded request object and return a response object."""
    if not isinstance(request, dict):
        return _error("invalid", "request must be a JSON object")
    if request.get("v") != PROTOCOL_VERSION:
        return _error("invalid", "unsupported bridge protocol version")
    op = request.get("op")
    if not isinstance(op, str) or op not in OPS:
        return _error("invalid", f"unknown op: {op!r}")
    try:
        args = _validate_args(request.get("args"))
        limits = _validate_limits(request.get("limits"))
        if op.startswith("code."):
            result = _code_handler(op)(args)
        elif op.startswith("device."):
            result = _device_handler(op, args, request.get("actor"))
        elif op == "python.run":
            result = _python_handler(args, limits)
        elif op == "chat.extract_text":
            result = _chat_handler(args, limits)
        else:  # pragma: no cover - guarded by OPS
            raise BridgeError("invalid", f"unknown op: {op}")
        return {"ok": True, "result": result}
    except BridgeError as exc:
        return _error(exc.code, exc.message)
    except Exception as exc:  # noqa: BLE001 - never leak tracebacks to the model; log to stderr
        traceback.print_exc(file=sys.stderr)
        return _error("internal", f"tool bridge failed: {type(exc).__name__}")


def main() -> int:
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        emit(_error("limit", "request is too large"))
        return 0
    try:
        request = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        emit(_error("invalid", f"malformed JSON request: {exc}"))
        return 0
    response = handle_request(request)
    emit(response)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
