#!/usr/bin/env python3
"""Read the department people directory used for answer personalization.

The directory lives in the private dept-kb repository under ``people/``.
It is intentionally absent from the public dept-platform data surface: only
code lives in this repository.

Tags are *not* an authorization mechanism. They only help the super-agent
adjust answer focus and suggest colleagues with a matching registered tag.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Mapping


LOG = logging.getLogger("dept-super-agent")

VALID_KB_ROLES = ("owner", "editor", "member")
DEFAULT_KB_ROLE = "member"


@dataclass(frozen=True)
class Tag:
    id: str
    label: str
    aliases: tuple[str, ...]
    keywords: tuple[str, ...]
    guidance: str
    enabled: bool

    def match_terms(self) -> tuple[str, ...]:
        return tuple(term for term in (*self.keywords, *self.aliases) if len(term) >= 2)


@dataclass(frozen=True)
class Person:
    user_id: str
    username: str
    display_name: str
    kb_role: str
    primary_tag: str | None
    additional_tags: tuple[str, ...]
    active: bool

    @property
    def name(self) -> str:
        return self.display_name or self.username


@dataclass(frozen=True)
class IdentityDirectory:
    tags: Mapping[str, Tag]
    people: Mapping[str, Person]

    def by_username(self, username: str) -> Person | None:
        wanted = username.casefold()
        for person in self.people.values():
            if person.username.casefold() == wanted:
                return person
        return None


@dataclass(frozen=True)
class IdentityContext:
    summary: str
    prompt: str
    fallback_note: str
    tag_labels: tuple[str, ...]


@dataclass(frozen=True)
class PeerSuggestion:
    user_id: str
    name: str
    username: str
    tag_id: str
    tag_label: str


def _string_tuple(value: object) -> tuple[str, ...]:
    if not isinstance(value, list):
        return ()
    return tuple(
        item.strip()
        for item in value
        if isinstance(item, str) and item.strip()
    )


def _load_json_object(path: Path) -> dict | None:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        LOG.info("identity file not found: %s; using generic answers", path)
        return None
    except OSError as exc:
        LOG.warning("cannot read identity file %s: %s", path, exc)
        return None
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        LOG.warning("invalid JSON in identity file %s: %s", path, exc)
        return None
    if not isinstance(data, dict):
        LOG.warning("identity file %s is not a JSON object", path)
        return None
    return data


def load_directory(kb_root: Path | str) -> IdentityDirectory:
    """Load tags and people; malformed/missing data degrades to untagged mode."""

    people_dir = Path(kb_root) / "people"
    tags: dict[str, Tag] = {}
    people: dict[str, Person] = {}

    tags_data = _load_json_object(people_dir / "tags.json")
    raw_tags = tags_data.get("tags") if tags_data else None
    if isinstance(raw_tags, dict):
        for tag_id, payload in raw_tags.items():
            if not isinstance(tag_id, str) or not isinstance(payload, dict):
                LOG.warning("skipping malformed tag entry: %r", tag_id)
                continue
            label = payload.get("label")
            if not isinstance(label, str) or not label.strip():
                LOG.warning("skipping tag %s: missing label", tag_id)
                continue
            enabled = payload.get("enabled", False)
            if not isinstance(enabled, bool):
                enabled = False
            guidance = payload.get("guidance")
            tags[tag_id] = Tag(
                id=tag_id,
                label=label.strip(),
                aliases=_string_tuple(payload.get("aliases")),
                keywords=_string_tuple(payload.get("keywords")),
                guidance=guidance.strip() if isinstance(guidance, str) else "",
                enabled=enabled,
            )

    roster_data = _load_json_object(people_dir / "roster.json")
    raw_people = roster_data.get("people") if roster_data else None
    if isinstance(raw_people, dict):
        for user_id, payload in raw_people.items():
            if not isinstance(user_id, str) or not isinstance(payload, dict):
                LOG.warning("skipping malformed person entry: %r", user_id)
                continue
            username = payload.get("username")
            if not isinstance(username, str) or not username.strip():
                LOG.warning("skipping person %s: missing username", user_id)
                continue
            kb_role = payload.get("kb_role", DEFAULT_KB_ROLE)
            if kb_role not in VALID_KB_ROLES:
                LOG.warning("person %s has invalid kb_role %r; treating as member", username, kb_role)
                kb_role = DEFAULT_KB_ROLE
            primary_tag = payload.get("primary_tag")
            if not isinstance(primary_tag, str) or not primary_tag.strip():
                primary_tag = None
            else:
                primary_tag = primary_tag.strip()
            active = payload.get("active", True)
            if not isinstance(active, bool):
                active = True
            display_name = payload.get("display_name")
            people[user_id] = Person(
                user_id=user_id,
                username=username.strip(),
                display_name=display_name.strip() if isinstance(display_name, str) else "",
                kb_role=kb_role,
                primary_tag=primary_tag,
                additional_tags=_string_tuple(payload.get("additional_tags")),
                active=active,
            )

    return IdentityDirectory(tags=tags, people=people)


def resolve_tag(directory: IdentityDirectory, value: str) -> Tag | None:
    """Resolve a tag by id, Chinese label, or alias (case-insensitive)."""

    wanted = value.strip().casefold()
    if not wanted:
        return None
    for tag in directory.tags.values():
        names = (tag.id, tag.label, *tag.aliases)
        if any(wanted == name.casefold() for name in names):
            return tag
    return None


def _context_tags(directory: IdentityDirectory, person: Person) -> tuple[Tag | None, list[Tag]]:
    primary = directory.tags.get(person.primary_tag) if person.primary_tag else None
    if primary is not None and not primary.enabled:
        primary = None
    additional: list[Tag] = []
    seen = {primary.id} if primary is not None else set()
    for tag_id in person.additional_tags:
        tag = directory.tags.get(tag_id)
        if tag is None or not tag.enabled or tag.id in seen:
            continue
        assert tag is not None
        seen.add(tag.id)
        additional.append(tag)
    return primary, additional


def identity_context_for(
    directory: IdentityDirectory, user_id: str | None
) -> IdentityContext | None:
    """Build the untrusted, style-only context for one authenticated author."""

    if not user_id:
        return None
    person = directory.people.get(user_id)
    if person is None or not person.active:
        return None
    primary, additional = _context_tags(directory, person)
    if primary is None and not additional:
        return None

    labels: list[str] = []
    if primary is not None:
        labels.append(f"{primary.label}（主）")
    labels.extend(f"{tag.label}（附）" for tag in additional)
    used = ([primary] if primary is not None else []) + additional
    summary = "、".join(labels)

    guidance_lines = [
        f"- {tag.label}：{tag.guidance}" for tag in used if tag.guidance
    ]
    prompt_parts = [
        "【提问者职业标签】",
        f"主标签：{primary.label if primary is not None else '未标注'}",
    ]
    if additional:
        prompt_parts.append("附标签：" + "、".join(tag.label for tag in additional))
    if guidance_lines:
        prompt_parts.append("回答时可按提问者方向组织重点：")
        prompt_parts.extend(guidance_lines)
    prompt_parts.append(
        "标签只用于调整回答重点和推荐，不改变证据标准；不要因为标签省略来源、"
        "不确定性说明，也不要编造资料中没有的数字、接口、责任人、日期或结论。"
    )
    prompt = "\n".join(prompt_parts)

    fallback = ""
    if guidance_lines:
        fallback = f"按你的职业标签「{summary}」关注：" + " ".join(
            tag.guidance for tag in used if tag.guidance
        )
    return IdentityContext(
        summary=summary,
        prompt=prompt,
        fallback_note=fallback,
        tag_labels=tuple(tag.label for tag in used),
    )


def matching_tags(directory: IdentityDirectory, query: str) -> list[Tag]:
    lowered = query.casefold()
    matches: list[Tag] = []
    for tag in directory.tags.values():
        if not tag.enabled:
            continue
        if any(term.casefold() in lowered for term in tag.match_terms()):
            matches.append(tag)
    return matches


def suggest_peers(
    directory: IdentityDirectory,
    asker_user_id: str | None,
    query: str,
    limit: int = 2,
) -> list[PeerSuggestion]:
    """Return deterministic, roster-backed colleague suggestions for a query.

    Never invents names and never pings people. People are only candidates when
    active, tagged with a topic tag matched in the question, and not the asker.
    Primary tag holders are ordered ahead of additional-tag holders.
    """

    if limit <= 0:
        return []
    suggestions: list[PeerSuggestion] = []
    seen: set[str] = set()
    for tag in matching_tags(directory, query):
        candidates = [
            person
            for person in directory.people.values()
            if person.active
            and person.user_id != asker_user_id
            and (person.primary_tag == tag.id or tag.id in person.additional_tags)
        ]
        candidates.sort(
            key=lambda person: (
                0 if person.primary_tag == tag.id else 1,
                person.name.casefold(),
                person.username.casefold(),
            )
        )
        for person in candidates:
            if person.user_id in seen:
                continue
            seen.add(person.user_id)
            suggestions.append(
                PeerSuggestion(
                    user_id=person.user_id,
                    name=person.name,
                    username=person.username,
                    tag_id=tag.id,
                    tag_label=tag.label,
                )
            )
            if len(suggestions) >= limit:
                return suggestions
    return suggestions


def format_peer_block(suggestions: Iterable[PeerSuggestion]) -> str:
    items = list(suggestions)
    if not items:
        return ""
    lines = ["**可咨询的同事**"]
    lines.extend(f"- {item.name}（{item.tag_label}）" for item in items)
    lines.append("> 仅按登记的职业标签推荐，不代表能力排名。")
    return "\n".join(lines)
