#!/usr/bin/env python3
"""Server-side administration for the private dept-kb people directory.

This is a local operator CLI, not a chat command. It only edits the JSON
roster in the private dept-kb checkout; it never adds access by itself.
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any

from identity import (
    DEFAULT_KB_ROLE,
    VALID_KB_ROLES,
    IdentityDirectory,
    load_directory,
    resolve_tag,
)
from isolation import IsolationError, ensure_department_kb


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_KB_ROOT = Path.home() / "workspace" / "dept-kb"


class RosterAdminError(Exception):
    """Expected, user-facing validation or lookup error."""


def load_env_files(root: Path = ROOT) -> None:
    for path in (root / ".env", root / ".bot.env"):
        if not path.exists():
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] in "'\"" and value[-1] == value[0]:
                value = value[1:-1]
            os.environ.setdefault(key.strip(), value)


def kb_root() -> Path:
    return Path(os.getenv("DEPT_KB_DIR", str(DEFAULT_KB_ROOT))).expanduser()


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _actor() -> str:
    return os.getenv("ROSTER_ADMIN_USER") or getpass.getuser()


def _read_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise RosterAdminError(f"找不到文件：{path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise RosterAdminError(f"无法读取 {path}：{exc}") from exc
    if not isinstance(data, dict):
        raise RosterAdminError(f"{path} 顶层必须是 JSON 对象")
    return data


def _write_json_atomic(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


def _load_raw_roster(root: Path) -> dict[str, Any]:
    data = _read_json(root / "people" / "roster.json")
    if not isinstance(data.get("people"), dict):
        raise RosterAdminError("people/roster.json 缺少 people 对象")
    return data


def _mattermost_json(method: str, path: str, token: str, payload: dict | None = None):
    url = os.getenv("MATTERMOST_URL", "").rstrip("/")
    if not url:
        raise RosterAdminError("未设置 MATTERMOST_URL，无法查询 Mattermost 用户")
    body = None
    headers = {"Authorization": "Bearer " + token}
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        url + path, data=body, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        raise RosterAdminError(f"Mattermost API {method} {path} 返回 {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RosterAdminError(f"无法连接 Mattermost：{exc.reason}") from exc


def _lookup_mattermost_user(username: str) -> dict[str, Any]:
    token = os.getenv("MATTERMOST_BOT_TOKEN", "").strip()
    if not token:
        raise RosterAdminError("未设置 MATTERMOST_BOT_TOKEN，无法查询该用户名")
    user = _mattermost_json(
        "GET",
        "/api/v4/users/username/" + urllib.parse.quote(username, safe=""),
        token,
    )
    if not isinstance(user, dict) or not user.get("id"):
        raise RosterAdminError(f"Mattermost 未返回用户：{username}")
    return user


def _display_name_from_mattermost(user: dict[str, Any]) -> str:
    first = str(user.get("first_name") or "").strip()
    last = str(user.get("last_name") or "").strip()
    full = " ".join(part for part in (first, last) if part)
    return full or str(user.get("nickname") or "").strip()


def _find_by_username(raw: dict[str, Any], username: str) -> tuple[str, dict[str, Any]] | None:
    wanted = username.casefold()
    for user_id, person in raw["people"].items():
        if isinstance(person, dict) and str(person.get("username", "")).casefold() == wanted:
            return user_id, person
    return None


def _get_or_create(
    raw: dict[str, Any], username: str
) -> tuple[str, dict[str, Any], bool]:
    found = _find_by_username(raw, username)
    if found:
        return found[0], found[1], False
    user = _lookup_mattermost_user(username)
    user_id = str(user["id"])
    existing = raw["people"].get(user_id)
    if isinstance(existing, dict):
        return user_id, existing, False
    person = {
        "username": str(user.get("username") or username),
        "display_name": _display_name_from_mattermost(user),
        "kb_role": DEFAULT_KB_ROLE,
        "primary_tag": None,
        "additional_tags": [],
        "active": True,
        "updated_at": _now(),
        "updated_by": _actor(),
    }
    raw["people"][user_id] = person
    return user_id, person, True


def _touch(person: dict[str, Any]) -> None:
    person["updated_at"] = _now()
    person["updated_by"] = _actor()


def _active_owner_count(raw: dict[str, Any], excluding_user_id: str | None = None) -> int:
    count = 0
    for user_id, person in raw["people"].items():
        if user_id == excluding_user_id or not isinstance(person, dict):
            continue
        if person.get("kb_role") == "owner" and person.get("active", True):
            count += 1
    return count


def _tag_names(directory: IdentityDirectory, person: dict[str, Any]) -> tuple[str, str]:
    def label_of(tag_id: object) -> str:
        if not isinstance(tag_id, str):
            return "-"
        tag = directory.tags.get(tag_id)
        return tag.label if tag else f"{tag_id}（未知）"

    primary = label_of(person.get("primary_tag")) if person.get("primary_tag") else "-"
    additional = person.get("additional_tags") or []
    extras = "、".join(label_of(item) for item in additional) if additional else "-"
    return primary, extras


def cmd_list(args: argparse.Namespace) -> int:
    root = kb_root()
    directory = load_directory(root)
    raw = _load_raw_roster(root)
    rows = []
    for user_id, person in raw["people"].items():
        if not isinstance(person, dict):
            continue
        primary, extras = _tag_names(directory, person)
        rows.append(
            (
                str(person.get("username", "?")),
                str(person.get("kb_role", DEFAULT_KB_ROLE)),
                "yes" if person.get("active", True) else "no",
                primary,
                extras,
                user_id,
            )
        )
    rows.sort(key=lambda row: row[0].casefold())
    print("USERNAME\tROLE\tACTIVE\tPRIMARY\tADDITIONAL\tUSER_ID")
    for row in rows:
        print("\t".join(row))
    if not rows:
        print("(empty roster)")
    return 0


def cmd_set_tags(args: argparse.Namespace) -> int:
    root = kb_root()
    directory = load_directory(root)
    primary_tag = resolve_tag(directory, args.primary)
    if primary_tag is None:
        raise RosterAdminError(f"未知标签：{args.primary}")
    if not primary_tag.enabled:
        raise RosterAdminError(f"标签未启用：{primary_tag.label}（{primary_tag.id}）")

    additional_tags: list[str] = []
    for value in args.additional or []:
        for item in value.replace("，", ",").split(","):
            item = item.strip()
            if not item:
                continue
            tag = resolve_tag(directory, item)
            if tag is None:
                raise RosterAdminError(f"未知标签：{item}")
            if not tag.enabled:
                raise RosterAdminError(f"标签未启用：{tag.label}（{tag.id}）")
            if tag.id == primary_tag.id:
                raise RosterAdminError("主标签不能同时作为附标签")
            if tag.id not in additional_tags:
                additional_tags.append(tag.id)

    raw = _load_raw_roster(root)
    _, person, created = _get_or_create(raw, args.username)
    person["primary_tag"] = primary_tag.id
    person["additional_tags"] = additional_tags
    _touch(person)
    _write_json_atomic(root / "people" / "roster.json", raw)
    verb = "创建并设置" if created else "更新"
    print(f"已{verb} {person.get('username')}：主={primary_tag.label}" + (
        "；附=" + "、".join(directory.tags[tag_id].label for tag_id in additional_tags)
        if additional_tags else ""
    ))
    return 0


def cmd_clear_tags(args: argparse.Namespace) -> int:
    root = kb_root()
    raw = _load_raw_roster(root)
    found = _find_by_username(raw, args.username)
    if not found:
        raise RosterAdminError(f"roster 中没有用户：{args.username}")
    _, person = found
    person["primary_tag"] = None
    person["additional_tags"] = []
    _touch(person)
    _write_json_atomic(root / "people" / "roster.json", raw)
    print(f"已清除 {person.get('username')} 的职业标签；权限角色未改变")
    return 0


def cmd_set_role(args: argparse.Namespace) -> int:
    if args.role not in VALID_KB_ROLES:
        raise RosterAdminError("kb_role 只能是 owner、editor 或 member")
    root = kb_root()
    raw = _load_raw_roster(root)
    user_id, person, _ = _get_or_create(raw, args.username)
    old_role = person.get("kb_role", DEFAULT_KB_ROLE)
    if old_role == "owner" and args.role != "owner":
        if _active_owner_count(raw, excluding_user_id=user_id) == 0:
            raise RosterAdminError("不能降级最后一个 active owner；请先把另一人设为 owner")
    person["kb_role"] = args.role
    _touch(person)
    _write_json_atomic(root / "people" / "roster.json", raw)
    print(f"已设置 {person.get('username')} 的 kb_role：{old_role} -> {args.role}")
    return 0


def cmd_set_active(args: argparse.Namespace) -> int:
    root = kb_root()
    raw = _load_raw_roster(root)
    found = _find_by_username(raw, args.username)
    if not found:
        raise RosterAdminError(f"roster 中没有用户：{args.username}")
    user_id, person = found
    if not args.active and person.get("active", True):
        if person.get("kb_role") == "owner" and _active_owner_count(raw, excluding_user_id=user_id) == 0:
            raise RosterAdminError("不能停用最后一个 active owner")
    person["active"] = args.active
    _touch(person)
    _write_json_atomic(root / "people" / "roster.json", raw)
    print(f"{person.get('username')} active -> {args.active}")
    return 0


def _admin_credentials() -> dict[str, str]:
    path = Path(
        os.getenv("ADMIN_CREDENTIALS_FILE", str(ROOT / "ADMIN_CREDENTIALS.txt"))
    ).expanduser()
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise RosterAdminError(f"读不到 ADMIN_CREDENTIALS_FILE：{exc}") from exc
    values: dict[str, str] = {}
    for line in lines:
        if "=" in line:
            key, value = line.split("=", 1)
            values[key.strip().lower()] = value.strip()
    if not values.get("username") or not values.get("password"):
        raise RosterAdminError("ADMIN_CREDENTIALS_FILE 缺少 username 或 password")
    return values


def cmd_sync_profile(args: argparse.Namespace) -> int:
    root = kb_root()
    directory = load_directory(root)
    person = directory.by_username(args.username)
    if person is None:
        raise RosterAdminError(f"roster 中没有用户：{args.username}")
    labels = []
    for tag_id in (person.primary_tag, *person.additional_tags):
        if tag_id:
            tag = directory.tags.get(tag_id)
            if tag is not None and tag.enabled and tag.label not in labels:
                labels.append(tag.label)
    position = " / ".join(labels)

    creds = _admin_credentials()
    url = os.getenv("MATTERMOST_URL", "").rstrip("/")
    request = urllib.request.Request(
        url + "/api/v4/users/login",
        data=json.dumps(
            {"login_id": creds["username"], "password": creds["password"]}
        ).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            token = response.headers.get("Token")
    except (urllib.error.HTTPError, urllib.error.URLError) as exc:
        raise RosterAdminError(f"管理员登录 Mattermost 失败：{exc}") from exc
    if not token:
        raise RosterAdminError("管理员登录 Mattermost 未返回 Token")
    _mattermost_json(
        "PUT",
        "/api/v4/users/" + urllib.parse.quote(person.user_id, safe="") + "/patch",
        token,
        {"position": position},
    )
    try:
        _mattermost_json("POST", "/api/v4/users/logout", token)
    except RosterAdminError:
        pass
    print(f"已同步 {person.username} 的 Mattermost position 为：{position or '（空）'}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="管理 dept-kb/people/roster.json（职业标签与 kb_role）；仅服务器本地使用"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("list", help="列出成员、角色和标签")
    p.set_defaults(func=cmd_list)

    p = sub.add_parser("set-tags", help="设置主标签和可选附标签")
    p.add_argument("username")
    p.add_argument("--primary", required=True, help="标签 label、alias 或 id")
    p.add_argument(
        "--additional",
        action="append",
        default=[],
        help="附标签，可重复或逗号分隔",
    )
    p.set_defaults(func=cmd_set_tags)

    p = sub.add_parser("clear-tags", help="清除职业标签，保留 kb_role")
    p.add_argument("username")
    p.set_defaults(func=cmd_clear_tags)

    p = sub.add_parser("set-role", help="设置知识库角色 kb_role")
    p.add_argument("username")
    p.add_argument("role", choices=VALID_KB_ROLES)
    p.set_defaults(func=cmd_set_role)

    p = sub.add_parser("activate", help="把成员标记为在岗")
    p.add_argument("username")
    p.set_defaults(func=lambda a: cmd_set_active(argparse.Namespace(username=a.username, active=True)))

    p = sub.add_parser("deactivate", help="把成员标记为离岗，不再被推荐")
    p.add_argument("username")
    p.set_defaults(func=lambda a: cmd_set_active(argparse.Namespace(username=a.username, active=False)))

    p = sub.add_parser("sync-profile", help="把标签同步为 Mattermost 个人资料的 position 显示")
    p.add_argument("username")
    p.set_defaults(func=cmd_sync_profile)
    return parser


def main(argv: list[str] | None = None) -> int:
    load_env_files()
    args = build_parser().parse_args(argv)
    try:
        ensure_department_kb(kb_root())
        return int(args.func(args) or 0)
    except (RosterAdminError, IsolationError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
