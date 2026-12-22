#!/usr/bin/env python3
"""Fetch today's Mattermost posts for the dept-kb chat digest, desensitized.

The daily digest job must never let the curator agent touch the network, so
this fetcher does all API work: log in with the 0600 credentials file, pull
each configured channel's posts since local midnight, drop bot/system posts,
collect attachment metadata (names and sizes only, never contents), replace
secret-looking strings with ``[已脱敏]`` and write one 0600 JSON export.

Subcommands:
  fetch     --creds FILE --url URL --channels ID:NAME,... --since-ms MS --out FILE
  selftest  run the desensitization filter over built-in samples
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

REDACTED = "[已脱敏]"

SECRET_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9._-]{8,}"),
    re.compile(r"(?i)(api[_-]?key|token|password|passwd|secret)\s*[=:]\s*\S+"),
    re.compile(r"Bearer\s+[A-Za-z0-9._-]{8,}"),
    re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
        re.S,
    ),
]


def desensitize(text: str) -> tuple[str, int]:
    """Replace secret-looking runs; returns (text, replacement count)."""
    out = text
    count = 0
    for pattern in SECRET_PATTERNS:
        out, hits = pattern.subn(REDACTED, out)
        count += hits
    return out, count


def _request(url: str, method: str = "GET", body: Any = None, token: str | None = None) -> Any:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(request, timeout=30) as response:
        raw = response.read()
    return json.loads(raw) if raw else None


def _login(base: str, creds_path: Path) -> str:
    values: dict[str, str] = {}
    for line in creds_path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.strip().startswith("#"):
            key, _, value = line.partition("=")
            values[key.strip()] = value.strip()
    if not values.get("username") or not values.get("password"):
        raise SystemExit(f"credentials file {creds_path} lacks username/password")
    body = {"login_id": values["username"], "password": values["password"]}
    request = urllib.request.Request(
        f"{base}/api/v4/users/login",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        token = response.headers.get("Token")
    if not token:
        raise SystemExit("Mattermost login returned no Token header")
    return token


def fetch(base: str, creds_path: Path, channels: list[tuple[str, str]], since_ms: int, out: Path) -> dict[str, Any]:
    token = _login(base, creds_path)
    bots = {b["user_id"] for b in (_request(f"{base}/api/v4/bots?page=0&per_page=200", token=token) or [])}
    users = {
        u["id"]: u.get("username", "")
        for u in (_request(f"{base}/api/v4/users?page=0&per_page=200", token=token) or [])
    }
    report: dict[str, Any] = {
        "date": datetime.now().astimezone().strftime("%F"),
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "redaction_count": 0,
        "channels": [],
    }
    for channel_id, channel_name in channels:
        posts: list[dict[str, Any]] = []
        page = 0
        while True:
            response = _request(
                f"{base}/api/v4/channels/{channel_id}/posts?since={since_ms}&page={page}&per_page=200",
                token=token,
            ) or {}
            if isinstance(response, dict) and "posts" in response:
                batch = list(response["posts"].values())
                has_more = bool(response.get("has_more"))
            else:
                batch = list(response.values()) if isinstance(response, dict) else response
                has_more = len(batch) >= 200
            if not batch:
                break
            for post in batch:
                if post.get("type"):
                    continue
                if post.get("user_id") in bots or post.get("delete_at"):
                    continue
                files = []
                for file_id in post.get("file_ids") or []:
                    try:
                        info = _request(f"{base}/api/v4/files/{file_id}/info", token=token) or {}
                    except urllib.error.HTTPError:
                        info = {}
                    files.append({"name": info.get("name", ""), "size": info.get("size", 0)})
                text, hits = desensitize(post.get("message") or "")
                report["redaction_count"] += hits
                posts.append({
                    "id": post["id"],
                    "author": users.get(post.get("user_id", ""), post.get("user_id", "")),
                    "time": datetime.fromtimestamp(post["create_at"] / 1000).astimezone().isoformat(timespec="seconds"),
                    "text": text,
                    "files": files,
                })
            if not has_more:
                break
            page += 1
        posts.sort(key=lambda item: item["time"])
        report["channels"].append({
            "id": channel_id,
            "name": channel_name,
            "message_count": len(posts),
            "participants": sorted({p["author"] for p in posts}),
            "first_time": posts[0]["time"] if posts else None,
            "last_time": posts[-1]["time"] if posts else None,
            "posts": posts,
        })
    out.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=1)
    return report


def selftest() -> int:
    samples = [
        ("api sk-abc123456789xy 结尾", True),
        ("token=hunter2 泄露", True),
        ("Bearer abcdefgh12345678", True),
        ("正常中文讨论，sk- 太短不算", False),
        ("今天部署了 deploy_1，run id e2869a69", False),
    ]
    failed = 0
    for text, should_redact in samples:
        out, hits = desensitize(text)
        ok = (hits > 0) == should_redact
        failed += 0 if ok else 1
        print(f"{'ok ' if ok else 'FAIL'} {text!r} -> {out!r}")
    print(f"selftest: {len(samples) - failed}/{len(samples)} passed")
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    fetch_parser = sub.add_parser("fetch", help="fetch desensitized chat export")
    fetch_parser.add_argument("--creds", required=True, type=Path)
    fetch_parser.add_argument("--url", required=True)
    fetch_parser.add_argument("--channels", required=True, help="ID:NAME,ID:NAME")
    fetch_parser.add_argument("--since-ms", required=True, type=int)
    fetch_parser.add_argument("--out", required=True, type=Path)
    sub.add_parser("selftest", help="run desensitization filter samples")
    args = parser.parse_args(argv)
    if args.command == "selftest":
        return selftest()
    channels = []
    for entry in args.channels.split(","):
        entry = entry.strip()
        if not entry:
            continue
        channel_id, _, name = entry.partition(":")
        channels.append((channel_id.strip(), name.strip() or channel_id.strip()))
    if not channels:
        raise SystemExit("no channels configured")
    report = fetch(args.url, args.creds, channels, args.since_ms, args.out)
    for channel in report["channels"]:
        print(f"channel {channel['name']}: {channel['message_count']} posts, "
              f"{len(channel['participants'])} participants")
    print(f"redactions: {report['redaction_count']}; export: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
