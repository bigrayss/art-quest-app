# -*- coding: utf-8 -*-
"""The task table — one row, two readings.

A row is a **Creative Mission** to the child and an **experimental condition**
to the researcher; `task_id == quest.id` is the same key in both readings, so
the game and the study never drift apart.

Rows come from `missions.build_library()` (families M1–M9, see `missions.py`)
and can be added to or overridden by a researcher's `$ARTQUEST_DATA_DIR/tasks.json`
without touching code. Every row is validated at load: an unknown 9D dimension,
a dimension claimed as two roles at once, or a not-applicable dimension with no
reason stops the task from entering the library rather than producing data
nobody can interpret later.

Open creation is still expressible — it is simply the permissive value of every
research field (`stimulus: none`, `time_limit_sec: null`, `allowed_tools: null`)
— so `user effect` and `task effect` stay separable inside one table.
"""
import copy
import json
import logging
from typing import Any, Dict, List, Optional

from .config import DATA_DIR, STATIC_DIR
from .missions import FAMILIES, TASK_VERSION, build_library
from .rubric import RubricError, applicable, normalize, summary

log = logging.getLogger("artquest")

# Every field a task carries, with the permissive default for open creation.
TASK_DEFAULTS: Dict[str, Any] = {
    "family": "", "family_slug": "", "family_name": "", "form_id": "",
    "version": TASK_VERSION, "prompt_style": "story",
    "category": "open", "difficulty": 2,
    "time_limit_sec": None,    # None = untimed
    "allowed_tools": None,     # None = every tool available
    "stimulus": {"kind": "none"},
    "reference": None,         # legacy view of a `reference` stimulus
    "phases": None,
    "condition": {},
    "process_targets": [],
    "research_goal": "",
    "hint": "", "icon": "🎨", "color": "#f79433", "enabled": True,
    # v2.2：tiers = 哪一版的孩子看到（simple / full）；legacy = v1 的题，只给旧数据查 id
    "tiers": [], "anchor": False, "legacy": False,
    # 首访任务库（2026-10-12）：按需提示、必要条件、反思问题；M 族这些都是空的
    "bank": "", "band": "", "hints": [], "requirements": "", "card": "", "reflection": "", "post_config": "",
}

CUSTOM_TASKS_PATH = DATA_DIR / "tasks.json"
STIMULUS_MANIFEST = STATIC_DIR / "refs" / "manifest.json"


def _placeholder_ids() -> set:
    """Stimulus ids still served by a generated stand-in.

    A study run against a placeholder is not invalid data, it is *pilot* data —
    so it is marked, not blocked, and the flag travels into QC.
    """
    try:
        return set(json.loads(STIMULUS_MANIFEST.read_text(encoding="utf-8")).get("placeholders") or [])
    except (OSError, json.JSONDecodeError):
        return set()


def _normalize(task: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(TASK_DEFAULTS)
    out.update(task)
    tid = out.get("task_id") or out.get("id")
    out["task_id"] = out["id"] = tid
    # accept either name on the way in; both are present on the way out
    out["instruction"] = out.get("instruction") or out.get("prompt") or ""
    out["prompt"] = out["instruction"]
    out["title"] = out.get("title") or tid

    # 条件决定哪些维度不可能产生，所以 rubric 要看见 allowed_tools
    out["rubric"] = normalize(out.get("rubric"), task_id=tid, allowed_tools=out.get("allowed_tools"))
    # the dimensions the task is built to elicit, for the scorer and the UI
    out["focus_dims"] = list(out["rubric"]["primary_dimensions"])
    out["applicable_dims"] = applicable(out["rubric"])
    out["rubric_summary"] = summary(out["rubric"])

    stim = out.get("stimulus") or {"kind": "none"}
    if stim.get("kind") == "reference" and not out.get("reference"):
        out["reference"] = {"id": stim.get("stimulus_id") or f"{tid}_ref",
                            "file": stim.get("file", ""), "mode": stim.get("mode", "always")}
    if out.get("reference") and not out["reference"].get("id"):
        out["reference"]["id"] = f"{tid}_ref"
    out["stimulus_id"] = stim.get("stimulus_id") or (out.get("reference") or {}).get("id") or ""
    if out["stimulus_id"] and out["stimulus_id"] in _PLACEHOLDERS:
        stim = dict(stim); stim["placeholder"] = True
        out["stimulus"] = stim
    out["stimulus_placeholder"] = bool((out.get("stimulus") or {}).get("placeholder"))
    return out


def _load_custom() -> List[Dict[str, Any]]:
    if not CUSTOM_TASKS_PATH.exists():
        return []
    try:
        data = json.loads(CUSTOM_TASKS_PATH.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as e:
        log.warning("ignoring %s: %s", CUSTOM_TASKS_PATH, e)
        return []
    return [t for t in data if isinstance(t, dict) and (t.get("task_id") or t.get("id"))]


def load_quests() -> List[Dict[str, Any]]:
    """The built-in library merged with researcher-supplied tasks (custom wins)."""
    merged: Dict[str, Dict[str, Any]] = {}
    for row in build_library():
        merged[row["task_id"]] = dict(row)
    for t in _load_custom():
        tid = t.get("task_id") or t.get("id")
        merged[tid] = {**merged.get(tid, {}), **t}

    out = []
    for tid, row in merged.items():
        try:
            task = _normalize(row)
        except RubricError as e:
            # a task nobody can interpret is worse than a missing task
            log.error("task %s rejected: %s", tid, e)
            continue
        if task["enabled"]:
            out.append(task)
    return out


def condition_snapshot(task: Dict[str, Any], *, app_version: str = "",
                       protocol: Optional[Dict[str, Any]] = None,
                       condition: Optional[Dict[str, Any]] = None,
                       task_order: Optional[int] = None) -> Dict[str, Any]:
    """The complete task definition **as this child actually saw it**.

    Frozen per session into `condition.json`. `tasks.json` will be edited and
    the library will grow; without this, a later reader would resolve a task_id
    against a definition the child never saw and silently misread the data.
    """
    stim = task.get("stimulus") or {"kind": "none"}
    return {
        "task_id": task["task_id"], "task_version": task.get("version", TASK_VERSION),
        "family": task.get("family", ""), "mission_family": task.get("family_slug", ""),
        "form_id": task.get("form_id", ""),
        "prompt_id": f"{task.get('family', '')}_{task.get('form_id', '')}".strip("_"),
        "prompt_style": task.get("prompt_style", ""),
        "title": task.get("title", ""), "instruction": task.get("instruction", ""),
        "hint": task.get("hint", ""),
        # 首访任务库：孩子能看到的必要条件和提示原文也冻进来——分析时不能补加文案里没有的要求
        "bank": task.get("bank", ""), "band": task.get("band", ""),
        "requirements": task.get("requirements", ""), "hints": list(task.get("hints") or []),
        "reflection": task.get("reflection", ""), "post_config": task.get("post_config", ""),
        "stimulus": stim, "stimulus_id": task.get("stimulus_id", ""),
        "reference_id": (task.get("reference") or {}).get("id", ""),
        "time_limit_sec": task.get("time_limit_sec"),
        "allowed_tools": task.get("allowed_tools"),
        "phases": task.get("phases"),
        "task_condition": dict(task.get("condition") or {}),
        "tiers": list(task.get("tiers") or []), "anchor": bool(task.get("anchor")),
        "rubric": task.get("rubric"),
        "process_targets": list(task.get("process_targets") or []),
        "study_condition": dict(condition or {}),
        "protocol": dict(protocol or {}),
        "task_order": task_order,
        "app_version": app_version,
    }


_PLACEHOLDERS = _placeholder_ids()
QUESTS: List[Dict[str, Any]] = load_quests()
QUESTS_BY_ID: Dict[str, Dict[str, Any]] = {q["id"]: q for q in QUESTS}

# 「自由创作」：任务页上一直钉在第一位的那一道（2026-12-21 用户）。没有题面要求，画完也不挪走、可以一直再画。
# 它从开放创作的形状长出来（九维都看、没有印好的图形、不限工具），不进 QUESTS——不参加轮换、不进任务空间报告，
# 只登记在 QUESTS_BY_ID 里（建局、画廊、导出都查得到），由 /quests 接口单独带给前端。
FREE_TASK_ID = "FREE_1"
_FREE_TEMPLATE = "M0_A1"


def free_task() -> Optional[Dict[str, Any]]:
    return QUESTS_BY_ID.get(FREE_TASK_ID)


def _register_free() -> None:
    base = QUESTS_BY_ID.get(_FREE_TEMPLATE)
    if not base:
        return
    q = copy.deepcopy(base)
    text = "想画什么就画什么，题材和画法都由你定。"
    q.update({
        "id": FREE_TASK_ID, "task_id": FREE_TASK_ID, "form_id": "free",
        "family": "M0", "type": "自由创作", "title": "自由创作", "instruction": text, "prompt": text,
        "hint": "", "card": "想画什么就画什么。", "anchor": False, "legacy": False, "tiers": [], "pinned": True,
        "research_goal": "自由创作：没有题面要求，常驻任务页第一位",
        "i18n_en": {"title": "Free drawing", "instruction": "Draw anything you like. The subject and the way you draw it are up to you.",
                    "hint": "", "card": "Draw anything you like."},
    })
    q["condition"] = dict(q.get("condition") or {}, anchor=False)
    QUESTS_BY_ID[FREE_TASK_ID] = q


_register_free()


def get_quest(task_id: str) -> Optional[Dict[str, Any]]:
    return QUESTS_BY_ID.get(task_id)


def reload_quests() -> List[Dict[str, Any]]:
    """Re-read `tasks.json` and the stimulus manifest (edited between runs)."""
    global QUESTS, QUESTS_BY_ID, _PLACEHOLDERS
    _PLACEHOLDERS = _placeholder_ids()
    QUESTS = load_quests()
    QUESTS_BY_ID = {q["id"]: q for q in QUESTS}
    _register_free()
    return QUESTS


def families() -> List[Dict[str, Any]]:
    """Family-level metadata, for protocols and for the map UI."""
    counts: Dict[str, int] = {}
    by_tier: Dict[str, Dict[str, int]] = {}
    for q in QUESTS:
        if q.get("legacy"):
            continue            # 地图上不再有 v1 的题
        fam = q.get("family", "")
        counts[fam] = counts.get(fam, 0) + 1
        for t in q.get("tiers") or []:
            by_tier.setdefault(fam, {})[t] = by_tier.setdefault(fam, {}).get(t, 0) + 1
    return [{"id": fid, "name": f["name"], "slug": f["slug"], "icon": f["icon"],
             "color": f["color"], "difficulty": f["difficulty"],
             "research_goal": f["research_goal"], "n_forms": counts.get(fid, 0),
             "n_forms_by_tier": by_tier.get(fid, {})}
            for fid, f in FAMILIES.items()]


# 都是两个字：一排八颗 chip 才排得齐。「难说」= 原来的「说不清」（2026-09-26 改的，旧数据里仍是旧词）
EMOTIONS = ["开心", "平静", "兴奋", "好奇", "期待", "紧张", "难过", "生气", "累了", "难说"]   # 十个，一行五个
