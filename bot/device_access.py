#!/usr/bin/env python3
"""Access to the deploy_1 measurement device.

The bot talks to deploy_1 over the existing SSH channel for docker/disk
inspection and over the local measurement HTTP API for live service status.
The SSH tools are fixed and read-only.  Authorized bot users may also update
the machine model/recipe through the HTTP API; there is no arbitrary command
tool and no upload/restart path.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shlex
import subprocess
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests


DEVICE_CONTAINERS = ("profilometer-measurement", "measure-v2")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")
MODEL_WRITE_ROOTS = {
    "name",
    "bottleHeight",
    "gripperPickupOffset",
    "positions",
    "positionsLoaded",
    "photoXY",
    "photoZTaught",
    "cameraScales",
    "cameraExposures",
    "localization",
    "direction",
    "items",
}
PROTECTED_ITEM_FIELDS = {"id", "teaching", "scaleSample"}


def _validate_id(value: Any, label: str) -> str:
    text = str(value or "").strip()
    if not ID_RE.fullmatch(text):
        raise DeviceAccessError(f"{label} is not a valid identifier")
    return text


def _iso_utc(value: Any) -> datetime | None:
    """Parse a deploy_1 ISO timestamp without guessing its timezone."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _pointer_parts(path: Any) -> list[str]:
    text = str(path or "")
    if text in ("", "/"):
        return []
    if not text.startswith("/"):
        raise DeviceAccessError("path must be a JSON Pointer starting with /")
    return [part.replace("~1", "/").replace("~0", "~") for part in text[1:].split("/")]


def _pointer_escape(token: str) -> str:
    return token.replace("~", "~0").replace("/", "~1")


def _get_pointer(data: Any, parts: list[str]) -> Any:
    current = data
    for part in parts:
        if isinstance(current, list):
            if not part.isdigit():
                raise DeviceAccessError("JSON Pointer array index must be numeric")
            index = int(part)
            if index < 0 or index >= len(current):
                raise DeviceAccessError("JSON Pointer array index out of range")
            current = current[index]
        elif isinstance(current, dict):
            if part not in current:
                raise DeviceAccessError(f"JSON Pointer not found: {part!r}")
            current = current[part]
        else:
            raise DeviceAccessError("JSON Pointer traverses a non-container value")
    return current


def _set_pointer(data: Any, parts: list[str], value: Any) -> None:
    if not parts:
        raise DeviceAccessError("cannot replace the whole model")
    current = data
    for part in parts[:-1]:
        if isinstance(current, list):
            if not part.isdigit():
                raise DeviceAccessError("JSON Pointer array index must be numeric")
            index = int(part)
            if index < 0 or index >= len(current):
                raise DeviceAccessError("JSON Pointer array index out of range")
            current = current[index]
        elif isinstance(current, dict):
            if part not in current:
                raise DeviceAccessError(f"JSON Pointer parent not found: {part!r}")
            current = current[part]
        else:
            raise DeviceAccessError("JSON Pointer traverses a non-container value")
    last = parts[-1]
    if isinstance(current, list):
        if not last.isdigit():
            raise DeviceAccessError("JSON Pointer array index must be numeric")
        index = int(last)
        if index < 0 or index >= len(current):
            raise DeviceAccessError("JSON Pointer array index out of range")
        current[index] = value
    elif isinstance(current, dict):
        if last not in current:
            raise DeviceAccessError(f"JSON Pointer leaf not found: {last!r}")
        current[last] = value
    else:
        raise DeviceAccessError("JSON Pointer parent is not a container")


def _validate_model_write_path(parts: list[str]) -> None:
    if not parts:
        raise DeviceAccessError("cannot replace the whole model")
    root = parts[0]
    if root not in MODEL_WRITE_ROOTS:
        raise DeviceAccessError(f"top-level field is not writable: {root}")
    if root == "items":
        if len(parts) < 3 or not parts[1].isdigit():
            raise DeviceAccessError("item writes must target /items/<index>/<field>")
        if parts[2] in PROTECTED_ITEM_FIELDS:
            raise DeviceAccessError(f"item field is protected: {parts[2]}")
        if parts[2] in {"algorithm", "searchAlgorithm", "additionalOutputs"} and len(parts) < 5:
            raise DeviceAccessError(
                f"item field {parts[2]} must be edited through a nested parameter path"
            )
    if root in {"localization", "direction"} and len(parts) < 4:
        raise DeviceAccessError(
            f"{root} must be edited through /{root}/algorithm/edit/..."
        )


def _measurement_summary(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    result: dict[str, Any] = {}
    for key in ("outputID", "value", "unit", "jobID", "reason"):
        if key in value:
            result[key] = value[key]
    return result


def _search_candidate_summaries(candidates: Any) -> list[dict[str, Any]]:
    summaries: list[dict[str, Any]] = []
    if not isinstance(candidates, list):
        return summaries
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        image = candidate.get("image") or {}
        measurements = [
            _measurement_summary(value)
            for value in candidate.get("measurements") or []
            if isinstance(value, dict)
        ]
        reasons = [str(value.get("reason") or "") for value in measurements if value.get("reason")]
        valid = (
            bool(candidate.get("qualified"))
            and bool(measurements)
            and all(value.get("value") is not None and not value.get("reason") for value in measurements)
        )
        summary: dict[str, Any] = {
            "frame_index": image.get("searchFrameIndex") if isinstance(image, dict) else None,
            "angle": candidate.get("angle"),
            "score": candidate.get("score"),
            "qualified": candidate.get("qualified"),
            "valid": valid,
            "job_id": candidate.get("jobID"),
            "reason": candidate.get("reason"),
            "measurements": measurements,
        }
        if reasons:
            summary["measurement_reasons"] = reasons
        if isinstance(image, dict) and image.get("captureID"):
            summary["capture_id"] = image.get("captureID")
        summaries.append(summary)
    summaries.sort(key=lambda value: (value["frame_index"] is None, value["frame_index"] or 0))
    return summaries


def _search_algorithm_failures(logs: Any) -> dict[str, list[dict[str, Any]]]:
    failures: dict[str, dict[str, dict[str, Any]]] = {}
    if not isinstance(logs, list):
        return {}
    for log in logs:
        if not isinstance(log, dict) or log.get("step") != "algorithm_call":
            continue
        detail = log.get("detail") or {}
        if not isinstance(detail, dict):
            continue
        image = detail.get("Image") or {}
        if not isinstance(image, dict):
            continue
        item_id = image.get("itemID")
        frame_index = image.get("searchFrameIndex")
        job = detail.get("Job") or {}
        if not item_id or frame_index is None or not isinstance(job, dict):
            continue
        observations = job.get("observations") or []
        tool_names: dict[str, str] = {}
        algorithm = detail.get("Algorithm") or {}
        tools = ((algorithm.get("edit") or {}).get("tools") or []) if isinstance(algorithm, dict) else []
        for tool in tools:
            if isinstance(tool, dict) and tool.get("id"):
                tool_names[str(tool["id"])] = str(tool.get("name") or "")
        failed_observations: list[dict[str, Any]] = []
        for observation in observations:
            if not isinstance(observation, dict):
                continue
            reason = observation.get("reason") or observation.get("error")
            if not reason and observation.get("state") in ("succeeded", "completed"):
                continue
            failed_observations.append(
                {
                    "kind": observation.get("kind"),
                    "tool_id": observation.get("toolID"),
                    "tool_name": tool_names.get(str(observation.get("toolID") or ""), ""),
                    "state": observation.get("state"),
                    "reason": observation.get("reason"),
                    "error": observation.get("error"),
                }
            )
        if not failed_observations and job.get("status") in ("completed", "succeeded", "success"):
            continue
        key = f"{frame_index}:{job.get('id') or ''}"
        item_failures = failures.setdefault(str(item_id), {})
        existing = item_failures.setdefault(
            key,
            {
                "frame_index": frame_index,
                "job_id": job.get("id"),
                "job_status": job.get("status"),
                "failed_observations": [],
            },
        )
        if not existing.get("job_status"):
            existing["job_status"] = job.get("status")
        existing["failed_observations"].extend(failed_observations)
    result: dict[str, list[dict[str, Any]]] = {}
    for item_id, entries in failures.items():
        ordered = sorted(
            entries.values(),
            key=lambda value: (value.get("frame_index") is None, value.get("frame_index") or 0),
        )
        result[item_id] = ordered
    return result


DIAGNOSTIC_FIELDS = (
    "code",
    "message",
    "stage",
    "severity",
    "itemID",
    "outputID",
    "frameIndex",
    "captureID",
    "jobID",
    "traceID",
    "toolID",
    "toolName",
    "toolKind",
    "targetID",
)
MAX_DIAGNOSTICS = 60
MAX_DIAGNOSTIC_MESSAGE = 500
MAX_DIAGNOSTIC_TEXT = 160
MAX_DIAGNOSTIC_DETAIL_KEYS = 16
MAX_DIAGNOSTIC_DETAIL_CHARS = 200


def _bounded_text(value: Any, limit: int) -> str:
    text = value if isinstance(value, str) else str(value)
    if len(text) > limit:
        return text[:limit] + "…"
    return text


def _frame_index(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if text.lstrip("-").isdigit():
            return int(text)
    return None


def _root_cause_flag(value: Any) -> bool:
    """Read the backend's explicit rootCause marker; never infer it from order."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"true", "1", "yes", "root", "root_cause", "rootcause"}
    return False


def _diagnostic_details(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    details: dict[str, Any] = {}
    for key, item in value.items():
        if len(details) >= MAX_DIAGNOSTIC_DETAIL_KEYS:
            break
        if item is None:
            continue
        if isinstance(item, bool) or isinstance(item, (int, float)):
            details[str(key)] = item
        elif isinstance(item, str):
            details[str(key)] = _bounded_text(item, MAX_DIAGNOSTIC_DETAIL_CHARS)
    return details


def _diagnostic_summary(value: Any) -> dict[str, Any] | None:
    """Project one backend Diagnostic into a bounded, agent-readable shape."""
    if not isinstance(value, dict):
        return None
    result: dict[str, Any] = {}
    for field in DIAGNOSTIC_FIELDS:
        if field not in value:
            continue
        item = value[field]
        if item is None:
            continue
        if field == "frameIndex":
            frame_index = _frame_index(item)
            if frame_index is not None:
                result[field] = frame_index
        elif isinstance(item, (bool, int, float)):
            result[field] = item
        elif isinstance(item, str) and item:
            limit = (
                MAX_DIAGNOSTIC_MESSAGE
                if field == "message"
                else MAX_DIAGNOSTIC_TEXT
            )
            result[field] = _bounded_text(item, limit)
    details = _diagnostic_details(value.get("details"))
    if not result and not details:
        return None
    result["rootCause"] = _root_cause_flag(value.get("rootCause"))
    if details:
        result["details"] = details
    return result


def _unique_values(values: Any) -> list[Any]:
    seen: set[tuple[str, Any]] = set()
    result: list[Any] = []
    for value in values:
        if value is None or value == "":
            continue
        marker = (type(value).__name__, value)
        if marker in seen:
            continue
        seen.add(marker)
        result.append(value)
    return result


def diagnosis_summary(diagnostics: Any, run_id: Any) -> dict[str, Any] | None:
    """Summarize Run.diagnostics into primary/rootCauses/chain/invalidFrames/evidence.

    Only runs whose JSON contains non-empty ``diagnostics`` get a projection.  A run
    without it (all runs recorded before the diagnostics contract, or runs with an
    empty/invalid list) returns ``None`` so callers fall back to the existing
    ``search_items`` / ``algorithm_failures`` fields and never invent a root cause.
    """
    if not isinstance(diagnostics, list):
        return None
    records = [
        projected
        for projected in (
            _diagnostic_summary(value) for value in diagnostics
        )
        if projected is not None
    ]
    if not records:
        return None
    # Chain order is root cause -> downstream.  Within each group keep the
    # backend's own order so multiple items/frames stay deterministic.
    ordered = [item for item in records if item["rootCause"]] + [
        item for item in records if not item["rootCause"]
    ]
    truncated = len(ordered) > MAX_DIAGNOSTICS
    chain = ordered[:MAX_DIAGNOSTICS]
    root_causes = [item for item in chain if item["rootCause"]]

    invalid_frames: list[dict[str, Any]] = []
    frames_by_key: dict[tuple[Any, int, Any], dict[str, Any]] = {}
    for item in chain:
        frame_index = item.get("frameIndex")
        if frame_index is None:
            continue
        key = (item.get("itemID"), frame_index, item.get("captureID"))
        entry = frames_by_key.get(key)
        if entry is None:
            entry = {"frameIndex": frame_index}
            if item.get("itemID") is not None:
                entry["itemID"] = item["itemID"]
            if item.get("captureID") is not None:
                entry["captureID"] = item["captureID"]
            entry["rootCause"] = False
            entry["codes"] = []
            frames_by_key[key] = entry
            invalid_frames.append(entry)
        code = item.get("code")
        if code and code not in entry["codes"]:
            entry["codes"].append(code)
        entry["rootCause"] = entry["rootCause"] or item["rootCause"]

    def values(field: str) -> list[Any]:
        return _unique_values(item.get(field) for item in chain)

    evidence = {
        "runID": run_id if run_id not in (None, "") else None,
        "itemIDs": values("itemID"),
        "outputIDs": values("outputID"),
        "frameIndexes": values("frameIndex"),
        "captureIDs": values("captureID"),
        "jobIDs": values("jobID"),
        "traceIDs": values("traceID"),
        "toolIDs": values("toolID"),
        "toolNames": values("toolName"),
        "toolKinds": values("toolKind"),
        "targetIDs": values("targetID"),
    }
    return {
        "primary": root_causes[0] if root_causes else None,
        "rootCauses": root_causes,
        "chain": chain,
        "invalidFrames": invalid_frames,
        "evidence": evidence,
        "count": len(records),
        "truncated": truncated,
        "rootCauseMarked": bool(root_causes),
    }


def search_item_summaries(data: dict[str, Any], searches: dict[str, Any], logs: Any) -> list[dict[str, Any]]:
    item_meta: dict[str, dict[str, Any]] = {}
    input_value = data.get("input") or {}
    if isinstance(input_value, dict):
        for item in input_value.get("items") or []:
            if isinstance(item, dict) and item.get("id"):
                item_meta[str(item["id"])] = item
    failures = _search_algorithm_failures(logs)
    summaries: list[dict[str, Any]] = []
    for item_id, value in searches.items():
        if not isinstance(value, dict):
            continue
        meta = item_meta.get(item_id) or {}
        candidates = _search_candidate_summaries(value.get("candidates"))
        extrema: list[dict[str, Any]] = []
        for aggregate in value.get("extrema") or []:
            if not isinstance(aggregate, dict):
                continue
            ext: dict[str, Any] = {
                "output_id": aggregate.get("outputID"),
                "valid_frames": aggregate.get("validFrames"),
                "complete": aggregate.get("complete"),
            }
            for end in ("minimum", "maximum"):
                endpoint = aggregate.get(end)
                if not isinstance(endpoint, dict):
                    continue
                image = endpoint.get("image") or {}
                ext[end] = {
                    "value": endpoint.get("value"),
                    "unit": endpoint.get("unit"),
                    "job_id": endpoint.get("jobID"),
                    "frame_index": image.get("searchFrameIndex") if isinstance(image, dict) else None,
                }
            extrema.append(ext)
        summary: dict[str, Any] = {
            "item_id": item_id,
            "item_name": meta.get("name"),
            "measurement_name": meta.get("measurementName"),
            "selectedCaptureID": value.get("selectedCaptureID"),
            "candidate_count": len(value.get("candidates") or []),
            "total": value.get("total"),
            "received": value.get("received"),
            "detected": value.get("detected"),
            "saved": value.get("saved"),
            "scored": value.get("scored"),
            "extrema_error": value.get("extremaError"),
            "extrema": extrema,
            "candidates": candidates,
        }
        item_failures = failures.get(item_id) or []
        if item_failures:
            summary["algorithm_failures"] = item_failures
        summaries.append(summary)
    return summaries


class DeviceAccessError(Exception):
    """A read-only deploy_1 lookup failed or was invalid."""


@dataclass
class DeviceAccess:
    host: str
    user: str
    http_base: str
    ssh_key: str = ""
    backup_dir: str = ""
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

    def _http_put(self, path: str, body: dict) -> dict:
        session = requests.Session()
        session.trust_env = False
        try:
            response = session.put(
                self.http_base.rstrip("/") + path, json=body, timeout=30
            )
        except Exception as exc:  # noqa: BLE001
            raise DeviceAccessError(f"deploy_1 HTTP write failed: {exc}") from exc
        if not response.ok:
            detail = response.text[:1000].strip()
            raise DeviceAccessError(
                f"deploy_1 HTTP write failed (HTTP {response.status_code}): {detail}"
            )
        try:
            data = response.json()
        except Exception as exc:  # noqa: BLE001
            raise DeviceAccessError("deploy_1 write returned non-JSON response") from exc
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 write returned non-object JSON")
        return data

    def _http_post(self, path: str, body: dict, timeout: int = 30) -> dict:
        session = requests.Session()
        session.trust_env = False
        try:
            response = session.post(
                self.http_base.rstrip("/") + path, json=body, timeout=timeout
            )
        except Exception as exc:  # noqa: BLE001
            raise DeviceAccessError(f"deploy_1 HTTP POST failed: {exc}") from exc
        if not response.ok:
            detail = response.text[:1000].strip()
            raise DeviceAccessError(
                f"deploy_1 HTTP POST failed (HTTP {response.status_code}): {detail}"
            )
        try:
            data = response.json()
        except Exception as exc:  # noqa: BLE001
            raise DeviceAccessError("deploy_1 POST returned non-JSON response") from exc
        if isinstance(data, dict):
            return data
        raise DeviceAccessError("deploy_1 POST returned non-object JSON")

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

    def _search_parameter_sets(self, data: dict) -> list[dict]:
        found: list[dict] = []

        def walk(node: Any, path: list[str]) -> None:
            if isinstance(node, dict):
                search = node.get("search")
                if isinstance(search, dict):
                    found.append(
                        {
                            "path": "/" + "/".join(_pointer_escape(part) for part in path + ["search"]),
                            "values": search,
                        }
                    )
                for key, value in node.items():
                    if key in {"teaching", "images", "searchRotationPreview"}:
                        continue
                    walk(value, path + [str(key)])
            elif isinstance(node, list):
                for index, value in enumerate(node):
                    walk(value, path + [str(index)])

        walk(data, [])
        found.sort(key=lambda item: item["path"])
        return found

    def _model_summary(self, model: dict) -> dict:
        items = []
        for index, item in enumerate(model.get("items") or []):
            if not isinstance(item, dict):
                continue
            items.append(
                {
                    "index": index,
                    "id": item.get("id"),
                    "name": item.get("name"),
                    "kind": item.get("kind"),
                    "serial": item.get("serial"),
                    "measurementName": item.get("measurementName"),
                    "unit": item.get("unit"),
                    "actualMillimeters": item.get("actualMillimeters"),
                    "minimumScore": item.get("minimumScore"),
                }
            )
        localization = model.get("localization") or {}
        direction = model.get("direction") or {}
        return {
            "id": model.get("id"),
            "name": model.get("name"),
            "revision": model.get("revision"),
            "updatedAt": model.get("updatedAt"),
            "bottleHeight": model.get("bottleHeight"),
            "gripperPickupOffset": model.get("gripperPickupOffset"),
            "positions": model.get("positions"),
            "photoXY": model.get("photoXY"),
            "cameraScales": model.get("cameraScales"),
            "cameraExposures": model.get("cameraExposures"),
            "measurementReadiness": model.get("measurementReadiness"),
            "localization": {
                "serial": localization.get("serial"),
                "cameraID": localization.get("cameraID"),
                "width": localization.get("width"),
                "height": localization.get("height"),
            },
            "direction": {
                "referenceAngle": direction.get("referenceAngle"),
                "before": direction.get("before"),
                "after": direction.get("after"),
                "period": direction.get("period"),
                "minimumScore": direction.get("minimumScore"),
            },
            "items": items,
            "search_parameters": self._search_parameter_sets(model),
        }

    def get_model_summary(self, model_id: Any) -> dict:
        model = _validate_id(model_id, "model_id")
        data = self._http_get("/machine-mvp/models/" + model)
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 model response is not an object")
        return self._model_summary(data)

    def read_model_path(self, model_id: Any, path: str = "") -> dict:
        model = _validate_id(model_id, "model_id")
        data = self._http_get("/machine-mvp/models/" + model)
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 model response is not an object")
        parts = _pointer_parts(path)
        if not parts:
            summary = self._model_summary(data)
            summary["path"] = "/"
            return summary
        value = _get_pointer(data, parts)
        serialized = json.dumps(value, ensure_ascii=False)
        truncated = len(serialized) > 12000
        if truncated:
            value = serialized[:12000]
        return {
            "model_id": model,
            "revision": data.get("revision"),
            "path": "/" + "/".join(_pointer_escape(part) for part in parts),
            "value": value,
            "truncated": truncated,
        }

    def _backup_model(self, model: dict) -> str:
        directory = Path(
            self.backup_dir
            or (Path.home() / ".local" / "share" / "superagent" / "model-backups")
        ).expanduser()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            filename = (
                f"{_validate_id(model.get('id'), 'model_id')}"
                f"-rev{model.get('revision')}"
                f"-{datetime.now().strftime('%Y%m%d-%H%M%S-%f')}.json"
            )
            path = directory / filename
            path.write_text(json.dumps(model, ensure_ascii=False, indent=2), encoding="utf-8")
            os.chmod(path, 0o600)
        except Exception as exc:  # noqa: BLE001
            raise DeviceAccessError(f"cannot back up model before write: {exc}") from exc
        return str(path)

    def update_model(
        self,
        model_id: Any,
        expected_revision: Any,
        changes: Any,
        dry_run: bool = False,
    ) -> dict:
        model_id = _validate_id(model_id, "model_id")
        try:
            revision = int(expected_revision)
        except (TypeError, ValueError) as exc:
            raise DeviceAccessError("expected_revision must be an integer") from exc
        if not isinstance(changes, list) or not changes:
            raise DeviceAccessError("changes must be a non-empty list")

        current = self._http_get("/machine-mvp/models/" + model_id)
        if not isinstance(current, dict):
            raise DeviceAccessError("deploy_1 model response is not an object")
        current_revision = int(current.get("revision") or 0)
        if current_revision != revision:
            raise DeviceAccessError(
                f"revision conflict: expected {revision}, current {current_revision}; "
                "read the model again before saving"
            )

        updated = copy.deepcopy(current)
        applied: list[dict] = []
        for change in changes:
            if not isinstance(change, dict) or "path" not in change or "value" not in change:
                raise DeviceAccessError("each change must contain path and value")
            path = str(change["path"])
            parts = _pointer_parts(path)
            _validate_model_write_path(parts)
            old = copy.deepcopy(_get_pointer(updated, parts))
            _set_pointer(updated, parts, copy.deepcopy(change["value"]))
            new = _get_pointer(updated, parts)
            if old != new:
                applied.append(
                    {
                        "path": "/" + "/".join(_pointer_escape(part) for part in parts),
                        "old": old,
                        "new": new,
                    }
                )
        if not applied:
            return {
                "model_id": model_id,
                "revision": current_revision,
                "changed": False,
                "dry_run": bool(dry_run),
                "changes": [],
            }
        if dry_run:
            return {
                "model_id": model_id,
                "revision": current_revision,
                "changed": True,
                "dry_run": True,
                "changes": applied,
            }

        backup = self._backup_model(current)
        saved = self._http_put("/machine-mvp/models/" + model_id, updated)
        return {
            "model_id": model_id,
            "before_revision": current_revision,
            "after_revision": saved.get("revision"),
            "changed": True,
            "dry_run": False,
            "changes": applied,
            "backup": backup,
        }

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
        images = []
        for index, image in enumerate(data.get("images") or []):
            if not isinstance(image, dict):
                continue
            images.append(
                {
                    "index": index,
                    "captureID": image.get("captureID"),
                    "acquisitionRunID": image.get("acquisitionRunID"),
                    "cameraID": image.get("cameraID"),
                    "serial": image.get("serial"),
                    "purpose": image.get("purpose"),
                    "itemID": image.get("itemID"),
                    "imageIndex": image.get("imageIndex"),
                    "searchRotation": image.get("searchRotation"),
                }
            )
        if images:
            summary["images"] = images
        manual = data.get("manual") or {}
        searches = manual.get("searches") if isinstance(manual, dict) else None
        if isinstance(searches, dict) and searches:
            summary["search_items"] = search_item_summaries(data, searches, logs)
        diagnosis = diagnosis_summary(
            data.get("diagnostics"), data.get("id") or run
        )
        if diagnosis is not None:
            summary["diagnosis"] = diagnosis
        return summary

    def get_gantt_data(self, run_id: Any) -> dict:
        """Compact, read-only call timings for the fixed software→algorithm gantt.

        A run record can contain 600+ logs and dozens of oversized algorithm_call
        evidence objects.  The gantt only needs five timestamps per call, so this
        method keeps that compact projection instead of sending the whole record
        through the DSH tool bridge.
        """
        run = _validate_id(run_id, "run_id")
        data = self._http_get("/machine-mvp/runs/" + run)
        if not isinstance(data, dict):
            raise DeviceAccessError("deploy_1 run response is not an object")
        logs = data.get("logs")
        if not isinstance(logs, list):
            logs = []
        cycle_start = _iso_utc(data.get("cycleStartedAt")) or _iso_utc(data.get("startedAt"))
        cycle_end = _iso_utc(data.get("cycleEndedAt")) or _iso_utc(data.get("finishedAt"))
        excluded = {
            "missing_timings": 0,
            "invalid_timings": 0,
            "before_cycle": 0,
            "after_cycle": 0,
        }
        rows: list[dict[str, Any]] = []
        versions: set[str] = set()
        total_calls = 0
        for index, log in enumerate(logs):
            if not isinstance(log, dict) or log.get("step") != "algorithm_call":
                continue
            total_calls += 1
            detail = log.get("detail")
            detail = detail if isinstance(detail, dict) else {}
            job = detail.get("Job")
            job = job if isinstance(job, dict) else {}
            timings = job.get("timings")
            if not isinstance(timings, dict):
                excluded["missing_timings"] += 1
                continue
            parsed: dict[str, datetime] = {}
            for key in ("submitStartedAt", "submitReturnedAt", "claimedAt",
                        "terminalObservedAt", "resultSavedAt"):
                moment = _iso_utc(timings.get(key))
                if moment is None:
                    excluded["invalid_timings"] += 1
                    break
                parsed[key] = moment
            if len(parsed) != 5:
                continue
            ss = parsed["submitStartedAt"]
            if cycle_start is not None and ss < cycle_start:
                excluded["before_cycle"] += 1
                continue
            if cycle_end is not None and ss > cycle_end:
                excluded["after_cycle"] += 1
                continue
            raw_kind = str(detail.get("Kind") or job.get("kind") or "").strip()
            runtime = job.get("runtime")
            if isinstance(runtime, dict):
                version = str(runtime.get("algorithmVersion") or "").strip()
                if version:
                    versions.add(version)
            snapshot = job.get("snapshot")
            tools = snapshot.get("tools") if isinstance(snapshot, dict) else None
            names = [
                str(tool.get("name")).strip()
                for tool in (tools if isinstance(tools, list) else [])
                if isinstance(tool, dict) and str(tool.get("name") or "").strip()
            ]
            execution_order = job.get("executionOrder")
            count = len(execution_order) if isinstance(execution_order, list) and execution_order else len(names)
            if names:
                label = names[0] if count <= 1 else f"{names[0]} 等{count}项"
            elif raw_kind == "localization_preview":
                label = "定位图匹配"
            else:
                label = raw_kind or "算法调用"
            kind = "match" if raw_kind in ("localization_preview", "reference_match") else "run"
            ss_ms = int(ss.timestamp() * 1000)
            se_ms = int(parsed["submitReturnedAt"].timestamp() * 1000)
            cl_ms = int(parsed["claimedAt"].timestamp() * 1000)
            tm_ms = int(parsed["terminalObservedAt"].timestamp() * 1000)
            sv_ms = int(parsed["resultSavedAt"].timestamp() * 1000)
            rows.append({
                "index": len(rows) + 1,
                "log_index": index,
                "call_id": str(job.get("id") or ""),
                "label": label,
                "kind": kind,
                # ISO strings preserve the exact source values; the *_ms values
                # are derived from a single UTC parse and are convenient for plotting.
                "ss": timings.get("submitStartedAt"),
                "se": timings.get("submitReturnedAt"),
                "cl": timings.get("claimedAt"),
                "tm": timings.get("terminalObservedAt"),
                "sv": timings.get("resultSavedAt"),
                "ss_ms": ss_ms,
                "se_ms": se_ms,
                "cl_ms": cl_ms,
                "tm_ms": tm_ms,
                "sv_ms": sv_ms,
                "submit_ms": se_ms - ss_ms,
                "compute_ms": tm_ms - cl_ms,
                "archive_ms": sv_ms - tm_ms,
            })
        rows.sort(key=lambda row: row["ss_ms"])
        for number, row in enumerate(rows, 1):
            row["index"] = number
        return {
            "run_id": data.get("id") or run,
            "model_id": data.get("modelID"),
            "status": data.get("status"),
            "started_at": data.get("startedAt"),
            "finished_at": data.get("finishedAt"),
            "cycle_started_at": data.get("cycleStartedAt"),
            "cycle_ended_at": data.get("cycleEndedAt"),
            "cycle_started_ms": int(cycle_start.timestamp() * 1000) if cycle_start else None,
            "cycle_ended_ms": int(cycle_end.timestamp() * 1000) if cycle_end else None,
            "algorithm_versions": sorted(versions),
            "total_algorithm_calls": total_calls,
            "included_calls": len(rows),
            "excluded_calls": excluded,
            "calls": rows,
        }

    def trial_model(
        self,
        model_id: Any,
        run_id: Any,
        role: Any,
        image_index: Any = None,
        item_id: Any = "",
        changes: Any = None,
        job_kind: Any = "",
        timeout: int = 120,
    ) -> dict:
        """Run the measurement trial workbench against an archived run image.

        The trial uses the *current* model's algorithm project and the chosen
        archived image.  Candidate changes use the same JSON Pointer paths as
        update_model; they are applied to the copied project only and never
        saved to the model.
        """

        model = _validate_id(model_id, "model_id")
        run = _validate_id(run_id, "run_id")
        role = str(role or "").strip()
        if role not in {"localization", "direction", "measurement", "search"}:
            raise DeviceAccessError(
                "role must be localization, direction, measurement, or search"
            )
        if changes is None:
            changes = []
        if not isinstance(changes, list):
            raise DeviceAccessError("changes must be a list")

        model_data = self._http_get("/machine-mvp/models/" + model)
        run_data = self._http_get("/machine-mvp/runs/" + run)
        if not isinstance(model_data, dict) or not isinstance(run_data, dict):
            raise DeviceAccessError("deploy_1 model/run response is not an object")
        if run_data.get("modelID") != model:
            raise DeviceAccessError(
                f"run {run} belongs to model {run_data.get('modelID')}, not {model}"
            )

        prefix: list[str]
        if role == "localization":
            binding = (model_data.get("localization") or {}).get("algorithm")
            prefix = ["localization", "algorithm", "edit"]
        elif role == "direction":
            binding = (model_data.get("direction") or {}).get("algorithm")
            prefix = ["direction", "algorithm", "edit"]
        else:
            item_id = str(item_id or "").strip()
            if not item_id:
                raise DeviceAccessError(
                    f"role {role} requires item_id (for example tooth-outer)"
                )
            items = model_data.get("items") or []
            found = next(
                (
                    (index, item)
                    for index, item in enumerate(items)
                    if isinstance(item, dict) and item.get("id") == item_id
                ),
                None,
            )
            if found is None:
                raise DeviceAccessError(f"model item not found: {item_id}")
            item_index, item = found
            field = "algorithm" if role == "measurement" else "searchAlgorithm"
            binding = item.get(field)
            prefix = ["items", str(item_index), field, "edit"]
        if not isinstance(binding, dict):
            raise DeviceAccessError(f"model has no {role} algorithm binding")
        project_id = _validate_id(binding.get("projectID"), "projectID")
        if not isinstance(binding.get("edit"), dict):
            raise DeviceAccessError(f"model has no frozen {role} edit")

        images = run_data.get("images") or []
        if not isinstance(images, list) or not images:
            raise DeviceAccessError("the historical run has no archived images")
        if image_index is None:
            if role == "localization":
                image = next(
                    (
                        item
                        for item in images
                        if isinstance(item, dict) and item.get("purpose") == "定位图"
                    ),
                    None,
                )
            elif role == "measurement":
                image = next(
                    (
                        item
                        for item in images
                        if isinstance(item, dict) and item.get("itemID") == item_id
                    ),
                    None,
                )
            elif role == "search":
                selected = (
                    ((run_data.get("manual") or {}).get("searches") or {}).get(item_id)
                    or {}
                ).get("selectedCaptureID")
                image = next(
                    (
                        item
                        for item in images
                        if isinstance(item, dict) and item.get("captureID") == selected
                    ),
                    None,
                ) or next(
                    (
                        item
                        for item in images
                        if isinstance(item, dict) and item.get("searchRotation")
                    ),
                    None,
                )
            else:
                image = None
            if image is None:
                raise DeviceAccessError(
                    f"no default archived image for role {role}; pass image_index"
                )
        else:
            try:
                index = int(image_index)
            except (TypeError, ValueError) as exc:
                raise DeviceAccessError("image_index must be an integer") from exc
            if index < 0 or index >= len(images):
                raise DeviceAccessError("image_index is out of range")
            image = images[index]
            if not isinstance(image, dict):
                raise DeviceAccessError("selected archived image is invalid")
        try:
            selected_run_image_index = next(
                position for position, candidate in enumerate(images) if candidate is image
            )
        except StopIteration:
            selected_run_image_index = None

        image_index_actual = image.get("imageIndex")
        if image_index_actual is None:
            image_index_actual = 0
        try:
            image_index_actual = int(image_index_actual)
        except (TypeError, ValueError):
            image_index_actual = 0
        capture_id = str(image.get("captureID") or "")
        acquisition_run_id = str(image.get("acquisitionRunID") or "")
        camera_id = str(image.get("cameraID") or "")
        if not capture_id or not acquisition_run_id or not camera_id:
            raise DeviceAccessError("archived image is missing capture/acquisition metadata")

        source = self._http_get("/measurement-projects/" + project_id)
        if not isinstance(source, dict):
            raise DeviceAccessError("source measurement project response is not an object")
        base_edit = copy.deepcopy(binding["edit"])
        base_edit["detectionAssetID"] = ""
        copied = self._http_post(
            "/measurement-projects/" + project_id + "/copy",
            {
                "requestID": str(uuid.uuid4()),
                "expectedRevision": source.get("revision"),
                "name": f"试算 · {model_data.get('name', model)} · {role} · {run[:8]}",
                "editDTO": base_edit,
                "uiState": {"hiddenToolIDs": [], "toolOrder": []},
            },
        )
        trial_project_id = _validate_id(copied.get("id"), "trial project id")
        asset = self._http_post(
            "/measurement-assets/from-capture",
            {
                "projectID": trial_project_id,
                "name": str(image.get("purpose") or "试算图"),
                "purpose": "detection",
                "captureID": capture_id,
                "runID": acquisition_run_id,
                "cameraID": camera_id,
                "imageIndex": image_index_actual,
                "conversion": {
                    "pixelFormat": "GRAY8",
                    "alpha": "reject",
                    "bitDepth": "shift_valid_bits",
                },
            },
            timeout=60,
        )
        asset_id = _validate_id(asset.get("id"), "trial asset id")
        trial_edit = copy.deepcopy(copied.get("edit") or base_edit)
        trial_edit["detectionAssetID"] = asset_id

        applied: list[dict] = []
        for change in changes:
            if not isinstance(change, dict) or "path" not in change or "value" not in change:
                raise DeviceAccessError("each change must contain path and value")
            parts = _pointer_parts(change["path"])
            if parts[: len(prefix)] != prefix:
                raise DeviceAccessError(
                    "trial change path must start with /"
                    + "/".join(_pointer_escape(part) for part in prefix)
                )
            relative = parts[len(prefix) :]
            if not relative:
                raise DeviceAccessError("trial change cannot replace the whole edit")
            old = copy.deepcopy(_get_pointer(trial_edit, relative))
            _set_pointer(trial_edit, relative, copy.deepcopy(change["value"]))
            new = _get_pointer(trial_edit, relative)
            if old != new:
                applied.append(
                    {
                        "path": "/" + "/".join(_pointer_escape(part) for part in parts),
                        "old": old,
                        "new": new,
                    }
                )

        kind = str(job_kind or "").strip() or (
            "localization_preview"
            if role in {"localization", "direction"}
            else "run"
        )
        if kind not in {"localization_preview", "run"}:
            raise DeviceAccessError("job_kind must be localization_preview or run")
        job = self._http_post(
            "/measurement-projects/" + trial_project_id + "/jobs",
            {
                "requestID": str(uuid.uuid4()),
                "kind": kind,
                "expectedRevision": copied.get("revision"),
                "editRevision": str(uuid.uuid4()),
                "previewToken": str(uuid.uuid4()),
                "editDTO": trial_edit,
            },
            timeout=60,
        )
        job_id = _validate_id(job.get("id"), "job id")
        final = job
        deadline = time.time() + max(10, int(timeout))
        while time.time() < deadline:
            state = str(final.get("state") or "")
            if state in {"succeeded", "failed", "cancelled", "completed"}:
                break
            time.sleep(1.5)
            final = self._http_get("/measurement-jobs/" + job_id)
            if not isinstance(final, dict):
                raise DeviceAccessError("trial job response is not an object")
        else:
            raise DeviceAccessError(
                f"trial job {job_id} timed out; project {trial_project_id}"
            )

        state = str(final.get("state") or "")
        if state not in {"succeeded", "completed"}:
            error = final.get("error") or final.get("status") or ""
            raise DeviceAccessError(
                f"trial job {job_id} ended {state}: {str(error)[:1000]}"
            )
        targets = []
        for target in final.get("targets") or []:
            if not isinstance(target, dict):
                continue
            targets.append(
                {
                    key: target.get(key)
                    for key in (
                        "id",
                        "valid",
                        "reason",
                        "evaluation",
                        "score",
                        "center",
                        "angleDegrees",
                        "scale",
                    )
                    if key in target
                }
            )
        return {
            "model_id": model,
            "run_id": run,
            "role": role,
            "image": {
                "run_image_index": selected_run_image_index,
                "imageIndex": image.get("imageIndex"),
                "captureID": capture_id,
                "purpose": image.get("purpose"),
                "itemID": image.get("itemID"),
                "cameraID": camera_id,
            },
            "job_kind": kind,
            "job_state": state,
            "trial_project_id": trial_project_id,
            "job_id": job_id,
            "changes": applied,
            "targets": targets[:16],
            "template_search_diagnostics": final.get("templateSearchDiagnostics"),
            "diagnostics": final.get("diagnostics"),
            "performance_summary": final.get("performanceSummary"),
            "error": final.get("error"),
        }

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
    backup_dir = os.getenv("DEPLOY1_BACKUP_DIR", "").strip()
    return DeviceAccess(
        host=host,
        user=user,
        http_base=http_base,
        ssh_key=key,
        backup_dir=backup_dir,
    )


def device_write_users_from_env() -> set[str]:
    """Mattermost user IDs allowed to modify models/recipes."""
    return {
        item.strip()
        for item in os.getenv("SUPERAGENT_WRITE_USERS", "").split(",")
        if item.strip()
    }
