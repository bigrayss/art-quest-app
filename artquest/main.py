"""FastAPI application: serves the drawing UI and the session / research API."""
import hashlib
import json
import logging
import re
import secrets
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import __version__
from . import config as cfg
from . import missions_bank   # 不叫 config：下面 /api/config 那个端点函数就叫这个名字
from . import events as ev
from . import gallery as gallery_mod
from . import history as history_mod
from . import llm as llm_mod
from . import selection as sel
from . import selection_llm
from . import selection_agent
from . import study as study_mod
from .accounts import AccountError, AccountStore
from . import i18n
from . import post_use, teacher_pool
from .config import (LLM_BACKEND, LLM_MODEL, LLM_PROVIDER, SESSIONS_DIR, SNAPSHOT_INTERVAL_SEC, STATIC_DIR,
                     llm_available)
from .assist import get_assist_engine
from .feedback import get_feedback_engine
from .personalize import MODES as HISTORY_MODES, get_personalizer
from .qc import check as qc_check
from starlette.concurrency import run_in_threadpool

from . import classroom
from .quests import (EMOTIONS, QUESTS, QUESTS_BY_ID, condition_snapshot,
                     families as task_families, free_task)
from .reconstruct import check_final, rebuild
from .rubric import apply_contract, check_rating
from .revision import attribute as attribute_revision
from .schemas import (
    Opinion, ClassCreate, ClassJoin, ClassLessons, LessonNew,
    TeacherPoolUpdate,
    AssistClick, AssistIn,Abandon, Annotation, ClaimDevice, CreateSession, Curate, DrawEvent, EarnedBadges,
                      FeaturedAnswer, FeedbackIn, Finalize, HARDEST_PARTS_SHOWN, IssueTickets, TaskOptions, Login, LogBatch,
                      PROCESS_LABELS, ProfileUpdate, Questionnaire, Rating, Register, ResetPin, Snapshot, TeacherGrade, StudyAssign,
                      Stroke, Submit, TokenOnly)
from .scoring import DIMENSIONS, SCALE_MAX, get_scorer
from .scoring.levels import rubric_payload
from .storage import (SCHEMA_VERSION, SessionStore, belongs_to as storage_belongs_to, is_blank_shell,
                      decode_data_url, now_iso, sid_of)

log = logging.getLogger("artquest")
# uvicorn 只配自己的 logger；应用这边不配的话 INFO 全丢，模型每次调用的耗时就看不见。
if not logging.getLogger().handlers:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(name)s: %(message)s")
log.setLevel(logging.INFO)

# Bumped whenever the feedback prompts change, so text generated under different
# instructions is never pooled in analysis.
from .prompts import VERSION as PROMPT_VERSION   # 提示词文件的版本号，跟着 docs 那份走

# 外壳（HTML/CSS/JS）的版本号 = 这几个文件内容的哈希。
# 谁也不用记得去改它：改了任何一个文件，版本就变了。
# 两个地方用它——Service Worker 的缓存名，和「我的 → 这台设备」里显示的那一行。
# 以前 sw.js 里写死一个 `v3`，改完前端忘了跟着 bump，装在 iPad 主屏上的那份
# 就一直拿旧外壳；而且当时**没有任何地方看得出设备上跑的是哪一版**，
# 于是「到底更新了没有」只能靠猜。
_SHELL_FILES = ("index.html", "app.js", "paint.js", "log.js", "style.css", "sw.js", "i18n.js", "lang/en.js",
                "art/buddy/hero.webp", "art/buddy/hero-hand.webp",
                "art/buddy/hero-feet.webp", "art/buddy/hero-eyes.webp",
                # 字体子集重裁了也得换外壳，不然装在主屏上的那份还拿旧字体，新文案的字照旧掉成黑体
                "fonts/rhr-sc-400.woff2", "fonts/rhr-sc-700.woff2", "fonts/nunito-latin.woff2")


def shell_version() -> str:
    h = hashlib.sha256()
    for name in _SHELL_FILES:
        p = STATIC_DIR / name
        if p.exists():
            h.update(p.read_bytes())
    return h.hexdigest()[:10]


class Utf8JSON(JSONResponse):
    """JSON 一律声明 `charset=utf-8`。

    RFC 8259 说 JSON 默认就是 UTF-8，浏览器也这么认，所以不写也能用。
    但这个接口的内容**大部分是中文**（任务名、孩子写的一句话、伙伴的名字），
    而「导出 JSON」那条链接是给人下载下来看的——存成文件之后，
    中文系统上的记事本、Excel、某些编辑器会按本地编码（GBK）去猜，然后满屏乱码。
    多写这一句，下游就不用猜。
    """
    media_type = "application/json; charset=utf-8"


app = FastAPI(title="KidsArtQuest", version=__version__, default_response_class=Utf8JSON)
# 接口全部挂在一个 router 上，文件末尾同时挂到 `/api/v1` 和 `/api`：
# app 上架之后，孩子手机上的旧版本会一直调着它发布那天的接口，版本号得**先于** 1.0 存在，
# 不然等要改的时候就得同时伺候两套没名字的接口。网页版和 app 都调 `/api/v1`；
# 不带版本号的 `/api` 是「当前版本」的别名，给 curl 和旧书签用。
api = APIRouter()
# iOS 壳从 `artquest://app` 发请求（外壳打在 app 包里，不是从服务器载入的），
# 这是跨源；`Authorization` 头要在预检里点名放行。
# 文本按 gzip 压过再出门。装在这儿而不是 Caddy 里，是因为那台机器上的 Caddyfile 是 root 的、
# 没有免密 sudo，改不动；Caddy 反代会把 Content-Encoding 原样透传。
# 实测原来全是裸传：app.js 234 KB、style.css 134 KB、/quests 102 KB、index.html 38 KB，
# 加起来占冷启动的大头。压完 /quests 9.6 KB、index.html 11.9 KB。
# 图片、字体、视频由 GZipMiddleware 自己的 exclude_content_types 跳过，不用管。
app.add_middleware(GZipMiddleware, minimum_size=1024)


class GunzipRequest:
    """请求体带 `Content-Encoding: gzip` 的先解开再往下交（2026-12-20）。

    客户端把大的笔画日志和交画的请求体压了再传：一笔几千个采样点的日志是几百 KB 的 JSON，上行慢的网络上
    交画前要等半分钟。解开之后下面看到的和没压过的一模一样。上限 64 MB（解压后），超了 413。
    """
    LIMIT = 64 * 1024 * 1024

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or dict(scope.get("headers") or []).get(b"content-encoding", b"").lower() != b"gzip":
            return await self.app(scope, receive, send)
        import zlib
        chunks, more = [], True
        while more:
            msg = await receive()
            if msg["type"] != "http.request":
                # 传到一半对面断了：人已经不在，回一个 400 只是让这条请求有个了结（不然外层中间件会报「没有回应」）
                return await _plain(send, 400, "client disconnected")
            chunks.append(msg.get("body", b""))
            more = msg.get("more_body", False)
        try:
            z = zlib.decompressobj(16 + zlib.MAX_WBITS)
            raw = z.decompress(b"".join(chunks), self.LIMIT + 1)
            if len(raw) > self.LIMIT or z.unconsumed_tail:
                raise OverflowError
        except OverflowError:
            return await _plain(send, 413, "request body too large")
        except zlib.error:
            return await _plain(send, 400, "bad gzip body")
        scope = dict(scope, headers=[(k, v) for k, v in scope["headers"] if k not in (b"content-encoding", b"content-length")]
                     + [(b"content-length", str(len(raw)).encode())])
        sent = False

        async def replay():
            nonlocal sent
            if sent:
                return await receive()          # 之后只会是 http.disconnect
            sent = True
            return {"type": "http.request", "body": raw, "more_body": False}
        return await self.app(scope, replay, send)


async def _plain(send, status: int, text: str) -> None:
    body = json.dumps({"detail": text}).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})


app.add_middleware(GunzipRequest)


@app.on_event("startup")
def _start_llm_probe() -> None:
    """模型健康探测线程：启动时一次，之后每 LLM_PROBE_SEC 一次。没配 key 或间隔为 0 就不起。"""
    if not (llm_available() and cfg.LLM_PROBE_SEC > 0):
        return

    def run():
        while True:
            try:
                h = llm_mod.probe()
                log.info("llm probe: %s", h.get("state"))
            except Exception:
                log.exception("llm probe thread")
            time.sleep(cfg.LLM_PROBE_SEC)

    import threading
    threading.Thread(target=run, name="llm-probe", daemon=True).start()

app.add_middleware(CORSMiddleware, allow_origins=cfg.CORS_ORIGINS,
                   allow_methods=["GET", "POST", "OPTIONS"],
                   allow_headers=["Authorization", "Content-Type", "Content-Encoding"], max_age=600)
store = SessionStore()
accounts = AccountStore()
SESSIONS_DIR.mkdir(parents=True, exist_ok=True)

# `before.png` / `after.png` / `final.png` are *phases*, not file names: since
# schema 3 a session stores one artwork plus, when a revision happened, the
# pre-feedback checkpoint. This route resolves a phase against whichever layout
# the session was written in, so every existing URL keeps working. Registered
# before the mount, which still serves everything else (reference/, checkpoints/).
@app.get("/files/{sid}/{phase}.png")
def phase_image(sid: str, phase: str):
    if phase not in ("before", "after", "final"):
        raise HTTPException(404, "not found")
    try:
        png = store.read_image(sid, phase)
    except KeyError:
        raise HTTPException(404, "session not found")
    if png is None:
        raise HTTPException(404, "not found")
    return Response(content=png, media_type="image/png",
                    headers={"Cache-Control": "no-cache"})


app.mount("/files", StaticFiles(directory=SESSIONS_DIR), name="files")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.middleware("http")
async def revalidate_the_app_shell(request, call_next):
    """外壳一律带 `no-cache`。

    没有这个头，`StaticFiles` 什么缓存指令都不发，浏览器就按**启发式**自己决定
    存多久——于是改完 CSS 之后，客户端可能拿到「新的 HTML 配旧的 CSS」，
    按钮画出来了却没有样式也没有事件，看起来就是坏的。这不是理论：
    iPad 上真碰到了一次。

    `no-cache` 不是「不缓存」，是「每次都回来问一句」。文件没变就是一个 304，
    几十字节；`StaticFiles` 本来就在发 ETag 和 Last-Modified，白用。
    这条只管外壳（`/static` 和首页），孩子的画（`/files`）另有自己的头。
    """
    response = await call_next(request)
    path = request.url.path
    if path in ("/", "/teacher", "/teacher/") or path.startswith("/static/"):
        response.headers.setdefault("Cache-Control", "no-cache")
    return response


def _quest_for_engines(meta: Dict[str, Any]) -> Dict[str, Any]:
    """评分 / 反馈 / 陪伴引擎看到的任务：按会话语言翻好，再带上 `ui`（simple 时话要短）。
    是一份拷贝，引擎只读。"""
    quest = i18n.quest_for(QUESTS_BY_ID[meta["quest_id"]], meta.get("lang", "zh"))
    return {**quest, "ui": (meta.get("condition") or {}).get("ui", "simple")}


def _sha(png: bytes) -> str:
    return hashlib.sha256(png).hexdigest()


def _settle_local(ctx, result: Optional[Dict[str, Any]], *, seconds: float, input: Dict[str, Any],
                  output: Dict[str, Any], error: Optional[str] = None, force: bool = False) -> None:
    """引擎跑完了、组里一条远程记录都没有 → 这次是本地执行（heuristic / template / no_history），
    补一条同形的 local 记录。远程跑过的（哪怕全失败）不补：失败本身已经一条条记着——
    除了 force（模型挂了退回本地引擎：远程的失败记录之后，再记一条真正答了的本地执行）。"""
    if ctx.count and not force:
        return
    backend = (result or {}).get("backend", "") or ""
    tags = {}
    if (result or {}).get("fallback_from"):
        tags = {"fallback_from": result["fallback_from"], "fallback_error": (result.get("fallback_error") or "")[:300]}
    ctx.local(backend=backend, seconds=seconds, input=input, output=output,
              outcome="error" if backend == "error" else "ok", error=error, tags=tags)


def _offline_engine(kind: str):
    """模型挂了时顶上的本地引擎。孩子那一屏不能是错误文字（2026-10-18，ecnu key 失效那几天的教训）。"""
    if kind == "scorer":
        from .scoring.heuristic_scorer import HeuristicScorer
        return HeuristicScorer()
    if kind == "feedback":
        from .feedback.template_feedback import TemplateFeedback
        return TemplateFeedback()
    from .assist.template_assist import TemplateAssist
    return TemplateAssist()


def _with_fallback(sid: str, purpose: str, kind: str, primary, fallback, elapsed_ms: int = 0):
    """先试配置的引擎；挂了就用本地引擎再答一次，结果上标 fallback_from / fallback_error，时间线上记 MODEL_FALLBACK。
    本地引擎也挂了才回 (None, error)。返回 (result, error_of_primary)。"""
    try:
        return primary(), None
    except Exception as e:
        log.exception("%s failed, falling back", purpose)
        err = f"{type(e).__name__}: {e}"[:300]
    try:
        out = fallback(_offline_engine(kind))
    except Exception as e2:                      # 本地引擎也挂了：只能照旧报错
        log.exception("%s fallback failed too", purpose)
        return None, err
    primary_name = LLM_BACKEND
    out = dict(out, fallback_from=primary_name, fallback_error=err)
    try:
        store.add_server_event(sid, ev.MODEL_FALLBACK, elapsed_ms,
                               {"purpose": purpose, "from": primary_name, "to": out.get("backend", ""), "error": err})
    except Exception:
        log.exception("could not record MODEL_FALLBACK")
    return out, err


def _session_or_404(sid: str) -> Dict[str, Any]:
    try:
        return store.load(sid)
    except KeyError:
        raise HTTPException(404, "session not found")


def _ingest(sid: str, events: List[DrawEvent], strokes: List[Stroke]) -> Dict[str, Any]:
    """Append a client batch to the append-only logs (idempotent by seq)."""
    out = {}
    if events:
        out["events"] = store.append_client(sid, "events", [e.record() for e in events])
    if strokes:
        out["strokes"] = store.append_client(sid, "strokes", [{k: v for k, v in s.model_dump().items() if k not in ("brush", "pcurve") or v} for s in strokes])   # 没用自定义笔刷的笔画不多一个空项
    return out


def _reference_available(sid: str, meta: Dict[str, Any]) -> Optional[bool]:
    """None when the task had no reference; False when it had one and it is gone."""
    if (meta.get("task") or {}).get("stimulus_kind") != "reference":
        return None
    return bool((meta.get("task") or {}).get("reference_file"))


def _run_qc(sid: str, pending: int = 0) -> Dict[str, Any]:
    meta = store.load(sid)
    try:
        # rebuild the artwork from the logs and hold it against what was saved
        built = rebuild(store.dir(sid))
        replay = check_final(store.dir(sid), built)
    except Exception:
        log.exception("reconstruction failed for %s", sid)
        built, replay = None, None
    # The process frames the teacher looks at come out of the same replay:
    # the client no longer uploads periodic snapshots (encoding the canvas on
    # the main thread stuttered the drawing), and the log holds every moment.
    if built is not None:
        try:
            store.save_process_frames(sid, built["process"])
        except Exception:
            log.exception("process frames failed for %s", sid)
    result = qc_check(
        meta,
        strokes=store._strokes_summary(sid),
        events=store.log(sid, "events").count(),
        known_task=meta.get("quest_id") in QUESTS_BY_ID,
        has_final_image=(store.dir(sid) / "final.png").exists(),
        pending_uploads=pending,
        replay=replay,
        condition_frozen=bool((store.condition_snapshot(sid) or {}).get("task_id")),
        reference_available=_reference_available(sid, meta),
        checksum=store.log_checksum(sid),
    )
    result["at"] = now_iso()
    store.save_quality(sid, result)          # into session.json, beside what it judges
    # `server_verified` means the logs agree with each other and with the artwork,
    # and nothing is still queued on the client — not merely "the child finished"
    verified = {"log_streams_agree", "replay_matches_final", "uploads_flushed"}
    if not (verified & set(result["failed"])):
        store.set_lifecycle(sid, "server_verified")
        store.finalize(sid)                  # nothing more is coming: compress the logs
    if not result["ok"]:
        log.warning("session %s failed QC: %s", sid, result["failed"])
    return result


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")


# -- 课后问卷：Post-use Structured Questionnaire ------------------------------
# 题目在 post_use.py（一份，界面和研究员都读它）。一条一个文件，放 data/opinions/。研究员令牌能列全部。
# 2026-10-09 之前存的是五道开放题（answers 的 key 是 liked/stuck/feedback/change/more，没有 instrument 字段），
# 列的时候照旧端出来，分析时按 instrument 分开。
OPINIONS_DIR = SESSIONS_DIR.parent / "opinions"


@api.post("/opinions", status_code=201)
def post_opinion(body: Opinion, request: Request):
    if body.instrument and body.instrument != post_use.INSTRUMENT:
        raise HTTPException(422, f"问卷版本不对：{body.instrument}，现在是 {post_use.INSTRUMENT}")
    try:
        answers = post_use.clean(body.answers)
    except ValueError as e:
        raise HTTPException(422, str(e))
    if not answers:
        raise HTTPException(422, "尚未填写")
    OPINIONS_DIR.mkdir(parents=True, exist_ok=True)
    # 年龄：登录着就以账号为准（令牌说了算，不信 body 里的 account_id）；没登录或账号没填，用问卷里问到的
    acc = accounts.by_token(_token(request, "")) if _token(request, "") else None
    age, age_source = None, ""
    if acc and acc.get("age") is not None:
        age, age_source = acc["age"], "account"
    elif body.age is not None:
        age, age_source = body.age, "asked"
    rec = {"opinion_id": "op-" + secrets.token_hex(6), "ts": now_iso(), "instrument": post_use.INSTRUMENT,
           "answers": answers, "fill_ms": body.fill_ms, "age": age, "age_source": age_source,
           "account_id": body.account_id, "anon_id": body.anon_id, "participant_id": body.participant_id, "lang": body.lang}
    (OPINIONS_DIR / f"{rec['ts'][:19].replace(':', '-')}-{rec['opinion_id']}.json").write_text(
        json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"ok": True, "opinion_id": rec["opinion_id"]}


@api.get("/opinions")
def list_opinions(request: Request):
    _require_admin(request)
    out = []
    if OPINIONS_DIR.exists():
        for f in sorted(OPINIONS_DIR.glob("*.json")):
            try:
                rec = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            acc = accounts.load(rec.get("account_id") or "") if rec.get("account_id") else None
            rec["account_name"] = acc.get("name", "") if acc else ""
            out.append(rec)
    return {"opinions": out, "questions": list(post_use.ITEM_IDS), "instrument": post_use.definition()}


# 隐私政策：一页静态 HTML，门口和「我的」里链到它；TestFlight / App Store 也要这个地址。
@app.get("/privacy")
def privacy_page():
    return FileResponse(STATIC_DIR / "privacy.html")


# 老师的入口：同一份 app，只是从这个路径打开时门口是老师的登录/注册。
# 不是第二个网站——同一份代码、同一个后端、同一批数据；路径归网站自己管，不用申请任何东西。
@app.get("/teacher")
@app.get("/teacher/")
def teacher_index():
    return FileResponse(STATIC_DIR / "index.html")


# Service Worker 必须从**根目录**发出来，它才管得了整个站（/static/sw.js 的作用域
# 只有 /static/）。文件本身仍然住在 static/ 里，这里只是换个路径端出去。
# no-cache 是故意的：浏览器拿旧的 sw.js 意味着旧的一整套外壳再也换不掉。
@app.get("/sw.js")
def service_worker():
    """把缓存版本号**当场换成外壳的哈希**再发出去。

    sw.js 里写的 `const VERSION = "dev"` 只是个占位。手写版本号这件事总会忘：
    改完 CSS 忘了 bump，装在主屏上的那份就抱着旧缓存不放，而人在 iPad 上
    根本看不出自己跑的是哪一版。现在文件一改哈希就变，SW 自己会去装新的。
    """
    src = (STATIC_DIR / "sw.js").read_text(encoding="utf-8")
    src = re.sub(r'const VERSION = "[^"]*";', f'const VERSION = "{shell_version()}";', src, count=1)
    return Response(src, media_type="application/javascript",
                    headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


def art_available() -> Dict[str, List[str]]:
    """`static/art/` 里已经有的彩色插画：families/M1.png、badges/<徽章名>.png。

    有就用图，没有就退回代码画的线稿——所以美术可以一枚一枚地交，交一枚亮一枚，
    不用等 61 张齐了才换。清单在 docs/ART_LIST.md。
    """
    out: Dict[str, List[str]] = {}
    for kind in ("families", "badges", "map", "buddy"):
        d = STATIC_DIR / "art" / kind
        out[kind] = sorted(p.stem for p in list(d.glob("*.png")) + list(d.glob("*.jpg"))
                           + list(d.glob("*.webp"))) if d.is_dir() else []
    return out


@api.get("/config")
def config():
    scorer, fb = get_scorer(), get_feedback_engine()
    st = study_mod.load_study()
    return {
        "art": art_available(),
        "version": __version__,
        # 设备上跑的是哪一版外壳。「我的 → 这台设备」里显示它，
        # 这样在 iPad 上一眼就看得出更新到没有，不用靠猜。
        "shell": shell_version(),
        "schema_version": SCHEMA_VERSION,
        "snapshot_interval_sec": SNAPSHOT_INTERVAL_SEC,
        "scorer": scorer.name,
        "feedback": fb.name,
        "claude_available": llm_available(),   # 旧字段名，前端「离线」角标靠它
        "llm": {"provider": LLM_PROVIDER, "backend": LLM_BACKEND, "model": LLM_MODEL if llm_available() else "",
                # 「我的 → 这台设备」那一行：ok / key_expired / unreachable / untested，加个 since。
                # 不带错误原文，这个接口是公开的。
                "health": llm_mod.health()},
        "dimensions": DIMENSIONS,
        "scale_max": SCALE_MAX,
        "emotions": EMOTIONS,
        # the *resolved* default (study.json applies even outside Study Mode),
        # not the hardcoded one — otherwise the client believes a condition the
        # server is not running
        "default_condition": study_mod.resolve_condition(),
        "history_modes": list(HISTORY_MODES),
        "hardest_parts": [{"key": k, "label": v} for k, v in HARDEST_PARTS_SHOWN],
        "post_use": post_use.definition(),
        "process_labels": list(PROCESS_LABELS),
        "study": {"active": st["active"], "study_id": st["study_id"], "order": st["order"]},
        # 首访任务库：开关 + 年龄段表；题本身在 /quests 里（bank 字段）
        "first_visit": {"enabled": cfg.FIRST_VISIT_BANK, "bank": missions_bank.BANK, "version": missions_bank.BANK_VERSION,
                        "bands": missions_bank.BANDS, "order": missions_bank.ORDER, "post_config": missions_bank.POST_CONFIG},
        # 选题权威：client（浏览器算，服务端影子）/ server（服务端算好发给浏览器摆）。PR 4，默认 client。
        "selection": {"authority": cfg.SELECTION_AUTHORITY, "rules_version": sel.RULES_VERSION},
    }


@api.get("/families")
def get_families(request: Request):
    """Mission families — what the child picks from; a form is assigned below."""
    return i18n.families_for(task_families(), i18n.pick_lang(request))


# 孩子的界面真正读得到的字段。其余（rubric_summary / applicable_dims / process_targets /
# research_goal / prompt_style / form_id / phases / stimulus_placeholder / enabled /
# category / family_slug / anchor / version）是研究员元数据，app.js 里一处都没用到，
# 却占了这个接口一半的体积 —— 冷启动时它是最大的一笔，所以默认不发，
# 研究员用 `?full=1` 拿完整的那份（导出、protocol 工具都走它）。
# 2026-10-03 第一版把旧题（legacy）另裁成 9 个字段，结果破了一条契约：
# 「开放创作任务取的是每个研究字段的**宽松取值**（reference/time_limit_sec/allowed_tools 为
# null），这是合法条件取值而不是缺字段」—— 字段整个消失，和「缺字段」就分不开了
# （tests/test_research.py::test_open_task_gets_permissive_condition_values 抓到的）。
# 所以现在**所有任务一个字段表**，只去掉前端一处都读不到的那些研究员元数据。
QUEST_FIELDS_APP = (
    "id", "task_id", "family", "family_name", "type", "title", "instruction", "prompt", "hint",
    "icon", "color", "difficulty", "time_limit_sec", "allowed_tools",
    "stimulus", "reference", "condition", "rubric", "focus_dims", "tiers", "legacy", "lang",
    # 首访任务库（2026-10-12）：年龄段路由、必要条件、按需提示、反思问题、选题卡摘要
    "bank", "band", "age_min", "age_max", "order", "requirements", "hints", "reflection", "card", "post_config",
    "pinned",
)


def _slim(q: Dict[str, Any]) -> Dict[str, Any]:
    return {k: q[k] for k in QUEST_FIELDS_APP if k in q}


@api.get("/quests")
def quests(request: Request, full: int = 0):
    """英文界面拿英文题目；id、条件、刺激材料一样，只有给孩子看的字不同。

    默认只发孩子界面用得到的字段（`full=1` 发全部，给研究员和导出用）。
    """
    lang = i18n.pick_lang(request)
    rows = [i18n.quest_for(q, lang) for q in QUESTS]
    free = free_task()          # 钉在任务页第一位的「自由创作」：不在轮换里，单独带上
    if free:
        rows.append(i18n.quest_for(free, lang))
    return rows if full else [_slim(q) for q in rows]


# -- 课堂 ------------------------------------------------------------------
# 一节课 = 课件 + 课堂练习 + 课后作业（内容在 classroom.py）。接口按「谁在说话」归类：
#   · 课的内容：公开（它就是课件，没有任何人的数据）
#   · 建班、看全班作业、传课件、删课件：老师（且得是这个班的老师；研究员可替任何人）
#   · 看一个班的课件、加入一个班：知道班级码就行——班级码就是老师写在黑板上的那串字，和分享链接一个尺度
def _class_or_404(code: str) -> Dict[str, Any]:
    cls = classroom.load(code)
    if not cls:
        raise HTTPException(404, "没有这个班级码，请再看一下老师给的码")
    return cls


def _own_class(request: Request, code: str) -> Dict[str, Any]:
    me = _require_teacher(request)
    cls = _class_or_404(code)
    if me["rater_id"] != "admin" and cls.get("teacher_id") != me["rater_id"]:
        raise HTTPException(403, "这不是你的班级")
    return cls


def _routing_with_classroom(body: CreateSession, quest: Dict[str, Any]) -> Dict[str, Any]:
    """课堂任务的 session 带一个课堂标签。哪节课、练习还是作业以**任务**为准（不信客户端说的）；
    班级码是客户端带来的，查得到才留——没进班自己点开课件画的，班级码是空的。"""
    routing = dict(body.routing or {})
    routing.pop("classroom", None)
    cl = quest.get("classroom")
    if cl:
        code = classroom.norm_code(((body.routing or {}).get("classroom") or {}).get("class_code", ""))
        routing["classroom"] = {"lesson_id": cl["lesson_id"], "task_kind": cl["kind"], "task_key": cl["key"],
                                "class_code": code if classroom.load(code) else ""}
    return routing


def _class_teacher_view(cls: Dict[str, Any]) -> Dict[str, Any]:
    return dict(classroom.public(cls), created_at=cls.get("created_at"), n_members=len(cls.get("members") or []))


def _lesson_out(lesson: Dict[str, Any], request: Request) -> Dict[str, Any]:
    out = classroom.lesson_full(lesson)
    lang = i18n.pick_lang(request)
    for t in out["tasks"]:      # 任务按任务库的形状给，前端拿它直接开画
        t["quest"] = _slim(i18n.quest_for(QUESTS_BY_ID[t["task_id"]], lang))
    return out


def _own_lesson(request: Request, lesson_id: str) -> Dict[str, Any]:
    """老师自己录入的课：只有录它的老师（和研究员）能改。样板课谁也改不了，要改先复制一份。"""
    me = _require_teacher(request)
    lesson = classroom.get_lesson(lesson_id)
    if not lesson:
        raise HTTPException(404, "没有这节课")
    if not classroom.is_custom_id(lesson_id):
        raise HTTPException(403, "样板课不能直接改，请先复制一份")
    if me["rater_id"] != "admin" and lesson.get("owner_id") != me["rater_id"]:
        raise HTTPException(403, "这不是你的课")
    return lesson


@api.get("/classroom/lessons")
def classroom_lessons(request: Request):
    """样板课人人看得到；带着老师的令牌来，再加上这位老师自己录入的课（研究员看所有老师的）。"""
    rows = list(classroom.LESSONS)
    acc = accounts.by_token(_bearer(request)) if _bearer(request) else None
    if _is_admin(request):
        rows += classroom.custom_lessons(None)
    elif acc and acc.get("role") == "teacher":
        rows += classroom.custom_lessons(acc["account_id"])
    return [classroom.lesson_card(l) for l in rows]


@api.post("/classroom/lessons", status_code=201)
def classroom_lesson_new(body: LessonNew, request: Request):
    me = _require_teacher(request)
    try:
        lesson = classroom.new_lesson(me["rater_id"], me["name"], body.copy_of)
    except KeyError:
        raise HTTPException(404, "没有这节课")
    return _lesson_out(lesson, request)


@api.get("/classroom/lessons/{lesson_id}")
def classroom_lesson(lesson_id: str, request: Request):
    lesson = classroom.get_lesson(lesson_id)
    if not lesson:
        raise HTTPException(404, "没有这节课")
    return _lesson_out(lesson, request)


@api.put("/classroom/lessons/{lesson_id}")
async def classroom_lesson_save(lesson_id: str, request: Request):
    _own_lesson(request, lesson_id)
    try:
        data = await request.json()
        if not isinstance(data, dict):
            raise ValueError("格式不对")
        lesson = classroom.save_lesson(lesson_id, data)
    except ValueError as e:
        raise HTTPException(422, str(e))
    return _lesson_out(lesson, request)


@api.delete("/classroom/lessons/{lesson_id}")
def classroom_lesson_delete(lesson_id: str, request: Request):
    _own_lesson(request, lesson_id)
    classroom.delete_lesson(lesson_id)
    return {"ok": True}


@api.post("/classroom/lessons/{lesson_id}/files", status_code=201)
async def classroom_lesson_upload(lesson_id: str, request: Request, filename: str = ""):
    """课里的配图和附件。文件就是请求体本身，文件名走 `?filename=`。"""
    _own_lesson(request, lesson_id)
    if int(request.headers.get("content-length") or 0) > classroom.MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"文件太大了，最多 {classroom.MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    try:
        # PPT 要转一份放映用的 PDF，得等 LibreOffice 几秒到几十秒：放到线程里，别堵着别人的请求
        return await run_in_threadpool(classroom.add_lesson_file, lesson_id, filename, await request.body())
    except ValueError as e:
        raise HTTPException(422, str(e))


@api.get("/classroom/lessons/{lesson_id}/files/{fid}")
def classroom_lesson_file(lesson_id: str, fid: str, as_: str = Query("", alias="as")):
    f = classroom.lesson_file(lesson_id, fid, as_pdf=as_ == "pdf")
    if not f:
        raise HTTPException(404, "这个文件不在了")
    return FileResponse(f["path"], media_type=f["media_type"], filename=f["filename"],
                        content_disposition_type="inline" if f["viewable"] else "attachment",
                        headers={"X-Content-Type-Options": "nosniff"})


@api.delete("/classroom/lessons/{lesson_id}/files/{fid}")
def classroom_lesson_file_delete(lesson_id: str, fid: str, request: Request):
    _own_lesson(request, lesson_id)
    if not classroom.remove_lesson_file(lesson_id, fid):
        raise HTTPException(404, "这个文件不在了")
    return {"ok": True}


@api.post("/classroom/classes/{code}/lessons")
def classroom_class_lessons(code: str, body: ClassLessons, request: Request):
    """这个班上哪几节课。学生输了班级码，看到的就是这几节。"""
    cls = _own_class(request, code)
    return _class_teacher_view(classroom.set_lessons(cls["code"], body.lesson_ids))


@api.get("/classroom/classes")
def classroom_classes(request: Request):
    me = _require_teacher(request)
    rows = classroom.classes_of(None if me["rater_id"] == "admin" else me["rater_id"])
    return {"me": me, "classes": [_class_teacher_view(c) for c in rows]}


@api.post("/classroom/classes", status_code=201)
def classroom_create(body: ClassCreate, request: Request):
    me = _require_teacher(request)
    try:
        cls = classroom.create(body.name, me["rater_id"], me["name"], body.lesson_ids)
    except ValueError as e:
        raise HTTPException(422, str(e))
    return _class_teacher_view(cls)


@api.get("/classroom/classes/{code}")
def classroom_class(code: str):
    return classroom.public(_class_or_404(code))


@api.delete("/classroom/classes/{code}")
def classroom_class_delete(code: str, request: Request):
    """老师删自己的班。班级码作废、补充课件删掉；学生的画留着。"""
    cls = _own_class(request, code)
    if not classroom.delete_class(cls["code"]):
        raise HTTPException(404, "这个班不在了")
    return {"ok": True}


@api.post("/classroom/classes/{code}/join")
def classroom_join(code: str, body: ClassJoin, request: Request):
    _class_or_404(code)
    # 登录着就按账号记（令牌说了算），没登录按这台设备记
    acc = accounts.by_token(_token(request, "")) if _token(request, "") else None
    who = acc["account_id"] if acc else body.anon_id
    name = acc.get("name", "") if acc else body.name
    return classroom.public(classroom.join(code, who, name))


@api.post("/classroom/classes/{code}/courseware", status_code=201)
async def classroom_upload(code: str, request: Request, filename: str = "", lesson_id: str = ""):
    """老师传自己的课件。文件就是请求体本身（不是表单），文件名走 `?filename=`。"""
    cls = _own_class(request, code)
    declared = int(request.headers.get("content-length") or 0)
    if declared > classroom.MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"文件太大了，最多 {classroom.MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    data = await request.body()
    try:
        return await run_in_threadpool(classroom.add_upload, cls["code"], lesson_id, filename, data)
    except ValueError as e:
        raise HTTPException(422, str(e))


@api.get("/classroom/classes/{code}/courseware/{fid}")
def classroom_courseware(code: str, fid: str, as_: str = Query("", alias="as")):
    f = classroom.upload_file(code, fid, as_pdf=as_ == "pdf")
    if not f:
        raise HTTPException(404, "这份课件不在了")
    # PDF 和图片直接在页面里翻；PPT 浏览器打不开，只能下载
    return FileResponse(f["path"], media_type=f["media_type"], filename=f["filename"],
                        content_disposition_type="inline" if f["viewable"] else "attachment",
                        headers={"X-Content-Type-Options": "nosniff"})


@api.delete("/classroom/classes/{code}/courseware/{fid}")
def classroom_courseware_delete(code: str, fid: str, request: Request):
    cls = _own_class(request, code)
    if not classroom.remove_upload(cls["code"], fid):
        raise HTTPException(404, "这份课件不在了")
    return {"ok": True}


@api.get("/classroom/classes/{code}/work")
def classroom_work(code: str, request: Request):
    """这个班交上来的画：谁、哪节课、练习还是作业、画完没有。画完的可以直接去评分。"""
    cls = _own_class(request, code)
    rows = []
    for row in store.list():
        try:
            meta = store.load(row["session_id"])
        except KeyError:
            continue
        tag = classroom.tag_of(meta)
        if tag.get("class_code") != cls["code"]:
            continue
        sid, task, done = sid_of(meta), meta.get("task") or {}, meta.get("status") == "done"
        rows.append({"session_id": sid, "student": _student_name(meta), "created_at": meta.get("created_at"),
                     "lesson_id": tag.get("lesson_id"), "task_kind": tag.get("task_kind"), "task_key": tag.get("task_key"),
                     "task_title": task.get("title") or meta.get("quest_id"), "status": meta.get("status"),
                     "image": f"/files/{sid}/final.png" if done else "",
                     "edition": (meta.get("canvas") or {}).get("edition") or "daily"})
    rows.sort(key=lambda r: r.get("created_at") or "", reverse=True)
    return {"class": _class_teacher_view(cls), "members": cls.get("members") or [], "work": rows}


# -- study mode ------------------------------------------------------------
@api.get("/study")
def study_config():
    return study_mod.load_study()


@api.post("/study/assign")
def study_assign(body: StudyAssign):
    """Register a participant code and hand back their counterbalanced order."""
    return study_mod.assign(body.participant_id, body.anon_id, body.group)


# -- 账号 ------------------------------------------------------------------
# 只解决一件事：让画跟着**人**走。`anon_id` 是一台设备，孩子在 iPad 上画、
# 想在 iPhone 上看的时候它就失效了。设计取舍全部写在 accounts.py 开头。
def _account_error(e: AccountError) -> HTTPException:
    code = {"name_taken": 409, "device_taken": 409, "no_session": 401,
            "bad_credentials": 401, "locked": 429}.get(e.code, 400)
    return HTTPException(code, e.message)


def _scope(account_id: str = "") -> Dict[str, Any]:
    """一个账号在列表接口里的取景框：它自己 + 它认领过的设备。

    **认不出来的 account_id 原样带下去**，不要抹成空的：抹空了这一层筛选就整个消失，
    一个乱填的账号 id 会让「我的」接口退回研究员那份全量视图。认不出来的 id
    匹配不到任何作品，这才是它该有的结果。
    """
    acc = accounts.load(account_id) if account_id else None
    return {"account_id": account_id, "device_windows": accounts.device_windows(acc) if acc else {}}


# -- 谁在说话 ------------------------------------------------------------------
# 网页版一直靠「局域网 + SSH 隧道」这个信任假设兜着，应用层没有一处校验身份。
# app 直接调公网上的 API，每个请求都得自己证明是谁。三种身份，三条规矩：
#
#   * 研究员：`Authorization: Bearer <ARTQUEST_ADMIN_TOKEN>` —— 全量列表、打分、标注、策展。
#     没设这个环境变量这些接口就是关着的，不是开着的。
#   * 账号：  `Authorization: Bearer <登录令牌>` —— 凡是把 `account_id` 当筛选或归属参数
#     的地方，说自己是谁就得拿那个账号的令牌。以前 account_id 谁传谁生效。
#   * 设备：  只带 `anon_id` / 只知道 `session_id` —— 和以前一样。它们是猜不到的随机串，
#     相当于「不可猜的分享链接」，这个尺度可接受；要命的从来是全量列表把它们一次发光。
#
# 令牌走请求头不走查询串：URL 会原样进 Caddy 的 access log。
def _bearer(request: Request) -> str:
    h = request.headers.get("authorization", "")
    return h[7:].strip() if h[:7].lower() == "bearer " else ""


def _is_admin(request: Request) -> bool:
    tok = cfg.ADMIN_TOKEN
    return bool(tok) and secrets.compare_digest(_bearer(request), tok)


def _require_admin(request: Request) -> None:
    if _is_admin(request):
        return
    if not cfg.ADMIN_TOKEN:
        raise HTTPException(401, "研究员接口未启用：服务器未设置 ARTQUEST_ADMIN_TOKEN")
    raise HTTPException(401, "此接口仅供研究员使用：Authorization: Bearer <ARTQUEST_ADMIN_TOKEN>")


def _token(request: Request, legacy: str = "") -> str:
    """账号令牌：请求头优先；老客户端还放在 body / 查询串里的也认。"""
    return _bearer(request) or legacy


def _require_account(request: Request, legacy: str = "") -> Dict[str, Any]:
    try:
        return accounts.require(_token(request, legacy))
    except AccountError as e:
        raise _account_error(e)


def _check_owner(request: Request, account_id: str) -> None:
    """说自己是某个账号，就得拿那个账号的令牌。研究员可以替任何人问。

    401 和 403 分开：令牌本身不认（过期、别处退掉了）是 401，前端据此登出；
    令牌是好的但不是这个账号是 403——那是缓存里残留的别人的 account_id，不该把人踢下线。
    """
    if not account_id or _is_admin(request):
        return
    acc = accounts.by_token(_bearer(request))
    if not acc:
        raise HTTPException(401, "登录已过期，请重新登录")
    if acc["account_id"] != account_id:
        raise HTTPException(403, "不能访问其他人的账号")


@api.post("/accounts/register", status_code=201)
def account_register(body: Register):
    if body.role == "teacher":
        code = cfg.teacher_code()
        if not code:
            raise HTTPException(403, "当前服务器未开放老师注册")
        if not secrets.compare_digest(body.teacher_code or "", code):
            raise HTTPException(403, "邀请码不正确")
    elif body.age is None:
        # 年龄是学生账号最要紧的属性：按年龄分组是研究的主线，也决定推荐哪个版本。
        raise HTTPException(422, "请填写年龄")
    try:
        return accounts.register(body.name, body.pin, anon_id=body.anon_id, buddy_name=body.buddy_name,
                                 age=body.age, role=body.role)
    except AccountError as e:
        raise _account_error(e)


@api.post("/accounts/login")
def account_login(body: Login):
    try:
        return accounts.login(body.name, body.pin, anon_id=body.anon_id)
    except AccountError as e:
        raise _account_error(e)


@api.post("/accounts/reset")
def account_reset(body: ResetPin, request: Request):
    """忘了暗号。孩子在自己登录过的设备上可以直接改；老师带研究员令牌可以替任何人改。
    403 = 这台设备没登录过这个账号（不是「名字不存在」，那是 401）。"""
    try:
        return accounts.reset_pin(body.name, body.pin, anon_id=body.anon_id, by_admin=_is_admin(request))
    except AccountError as e:
        if e.code == "not_your_device":
            raise HTTPException(403, e.message)
        raise _account_error(e)


@api.get("/accounts/me")
def account_me(request: Request, token: str = "", anon_id: str = ""):
    """当前登录的是谁，外加「这台设备上还有几张没归属的画」——
    那个数字是「收进我的」按钮存在的全部理由，所以在这儿一起给。
    令牌从 `Authorization: Bearer` 来；`?token=` 只是给旧客户端留的。"""
    acc = _require_account(request, token)
    pub = accounts.public(acc)
    claimed = anon_id in accounts.device_windows(acc)
    return {"account": pub, "unclaimed_here": 0 if claimed else len(store.unowned(anon_id)),
            "claimed_here": claimed}


@api.post("/accounts/claim")
def account_claim(body: ClaimDevice, request: Request):
    """把这台设备上以前画的收进自己名下。**不改任何 session**：
    记的是「这个账号认领过这台设备，截止到此刻」，旧数据一个字节不动。"""
    acc = _require_account(request, body.token)
    try:
        pub = accounts.claim_device(acc["account_id"], body.anon_id)
    except AccountError as e:
        raise _account_error(e)
    return {"ok": True, "account": pub, "claimed": len(store.unowned(body.anon_id))}


@api.post("/accounts/profile")
def account_profile(body: ProfileUpdate, request: Request):
    """伙伴的名字跟着账号走，换台设备它还叫原来那个名字。"""
    acc = _require_account(request, body.token)
    try:
        pub = None
        if body.age is not None:
            pub = accounts.set_age(acc["account_id"], body.age)
        if body.buddy_name or body.age is None:        # 只改年龄的请求不动伙伴的名字
            pub = accounts.set_buddy_name(acc["account_id"], body.buddy_name)
        return {"ok": True, "account": pub}
    except AccountError as e:
        raise _account_error(e)


@api.post("/accounts/logout")
def account_logout(body: TokenOnly, request: Request):
    """只退这一台设备。别处仍然登录着——共用 iPad 上退出的那个孩子，
    不该把自己手机上的登录也一起弄掉。"""
    accounts.logout(_token(request, body.token))
    return {"ok": True}


# -- sessions --------------------------------------------------------------
# -- 教师端 ----------------------------------------------------------------
# 老师登录进来就是打分：最终图九维 + 评语，过程图各一句短评。数据是服务器上全部画完的作品。
# 凭证：老师账号的令牌（role=teacher），或研究员令牌。学生的令牌 403。
def _require_teacher(request: Request) -> Dict[str, str]:
    if _is_admin(request):
        return {"rater_id": "admin", "name": "研究员"}
    acc = accounts.by_token(_bearer(request))
    if not acc:
        raise HTTPException(401, "登录已过期，请重新登录")
    if acc.get("role") != "teacher":
        raise HTTPException(403, "此页面仅限老师使用")
    return {"rater_id": acc["account_id"], "name": acc.get("name", "")}


def _student_name(meta: Dict[str, Any]) -> str:
    p = meta.get("participant") or {}
    if isinstance(p, dict):
        acc = accounts.load(p.get("account_id") or "") if p.get("account_id") else None
        if acc:
            return acc.get("name", "")
        if p.get("participant_id"):
            return p["participant_id"]
        return "匿名 " + (p.get("anon_id") or "")[-4:]
    return str(p or "")


def _teacher_ratings(sid: str) -> List[Dict[str, Any]]:
    return [r for r in store.labels(sid, "rating") if r.get("source") == "teacher"]


def _session_images(meta: Dict[str, Any]) -> List[Dict[str, Any]]:
    """老师要看的图，按时间顺序：过程快照、（改过的话）改之前那张、最终作品。
    过程图只要一句短评；最终图要九维 + 评语。"""
    sid = sid_of(meta)
    out = []
    # 过程图从笔画日志重建（session 结束时 QC 顺手算的，1/4、1/2、3/4 处各一张）。
    # 客户端不再定时上传快照（主线程编码整张画布会让画画卡一下）；真传过的旧 session 仍用上传的那几张，
    # 多的话只抽三张——开头、中间、快结束。全部都存在服务器上，研究分析时都在；这只是老师界面上的抽样。
    snaps = list(meta.get("snapshots") or []) or list(meta.get("process_frames") or [])
    if len(snaps) > 3:
        snaps = [snaps[0], snaps[len(snaps) // 2], snaps[-1]]
    for s in snaps:
        out.append({"key": s["file"], "url": f"/files/{sid}/{s['file']}", "kind": "snapshot", "elapsed_ms": s.get("elapsed_ms")})
    if meta.get("revised"):
        out.append({"key": "before", "url": f"/files/{sid}/before.png", "kind": "before",
                    "elapsed_ms": (meta.get("before") or {}).get("elapsed_ms")})
    out.append({"key": "final", "url": f"/files/{sid}/final.png", "kind": "final",
                "elapsed_ms": (meta.get("times") or {}).get("duration_ms")})
    return out


@api.get("/teacher/rubric")
def teacher_rubric(request: Request):
    """老师打分时的参考：KidsArtBench 九维五档的原文与中译、1,046 幅作品的专家打分分布、评语示范。
    内容是静态的（scoring/levels.py），但只给老师——它是研究材料，不进学生界面。"""
    _require_teacher(request)
    return rubric_payload()


def _done_sessions() -> List[Dict[str, Any]]:
    out = []
    for row in store.list():
        if row.get("status") != "done":
            continue
        try:
            out.append(store.load(row["session_id"]))
        except KeyError:
            continue
    return out


@api.get("/teacher/sessions")
def teacher_sessions(request: Request, status: str = "all"):
    """老师的池子。todo = 没评满 K 次、我也没评过的（评得少的在前）；done = 我评过的。
    研究员看全部，每行带 n_ratings / full。评分数据一条不删，评满只是从待评里消失。"""
    me = _require_teacher(request)
    k = teacher_pool.ratings_per_work()
    admin = me["rater_id"] == "admin"
    rows = []
    n_total = 0
    for meta in _done_sessions():
        n_total += 1
        sid = sid_of(meta)
        ratings = _teacher_ratings(sid)
        n_ratings = len({r.get("rater_id") for r in ratings})
        graded = any(r.get("rater_id") == me["rater_id"] for r in ratings)
        full = n_ratings >= k
        if not admin:
            if status == "todo" and (graded or full):
                continue
            if status == "done" and not graded:
                continue
            if status == "all" and not graded and full:
                continue
        task = meta.get("task") or {}
        rows.append({
            "session_id": sid, "created_at": meta.get("created_at"),
            "task_id": task.get("task_id") or meta.get("quest_id"), "task_title": task.get("title") or meta.get("quest_id"),
            "student": _student_name(meta), "lang": meta.get("lang", "zh"),
            "image": f"/files/{sid}/final.png", "n_snapshots": len(meta.get("snapshots") or []),
            "revised": bool(meta.get("revised")), "duration_ms": (meta.get("times") or {}).get("duration_ms"),
            "graded_by_me": graded, "n_graders": n_ratings, "n_ratings": n_ratings, "full": full,
        })
    # 待评：评得少的在前、老的在前，每件尽快凑满；评过的：新的在前
    todo = sorted((r for r in rows if not r["graded_by_me"]), key=lambda r: (r["n_ratings"], r.get("created_at") or ""))
    done = sorted((r for r in rows if r["graded_by_me"]), key=lambda r: r.get("created_at") or "", reverse=True)
    rows = todo + done
    return {"me": me, "sessions": rows, "ratings_per_work": k, "n_total": n_total,
            "n_todo": sum(1 for r in rows if not r["graded_by_me"]) if status == "all" else None}


@api.get("/teacher/progress")
def teacher_progress(request: Request):
    """研究员看进度：每件评了几次、评满了几件；每位老师评了几件。"""
    _require_admin(request)
    k = teacher_pool.ratings_per_work()
    teachers = {a["account_id"]: {"account_id": a["account_id"], "name": a.get("name", ""), "n_graded": 0} for a in accounts.teachers()}
    works = []
    for meta in _done_sessions():
        sid = sid_of(meta)
        raters = {r.get("rater_id") for r in _teacher_ratings(sid)}
        for rid in raters:
            if rid in teachers:
                teachers[rid]["n_graded"] += 1
        works.append({"session_id": sid, "n_ratings": len(raters), "full": len(raters) >= k})
    return {"ratings_per_work": k, "n_works": len(works), "n_full": sum(1 for w in works if w["full"]),
            "teachers": list(teachers.values()), "works": works}


@api.post("/teacher/progress")
def teacher_progress_update(body: TeacherPoolUpdate, request: Request):
    """研究员改 K（每件要几份评分）。改小了，已经够数的作品立刻从待评里消失；改大了，回来。"""
    _require_admin(request)
    teacher_pool.set_ratings_per_work(body.ratings_per_work)
    return teacher_progress(request)


@api.get("/teacher/sessions/{sid}")
def teacher_session(sid: str, request: Request):
    """一件作品的全部：图（过程 + 最终）、任务、心愿、我上次的评分。**不给模型的分**——老师不该被它带着走。"""
    me = _require_teacher(request)
    meta = _session_or_404(sid)
    task = meta.get("task") or {}
    mine = [r for r in _teacher_ratings(sid) if r.get("rater_id") == me["rater_id"]]
    last = mine[-1] if mine else None
    rubric = task.get("rubric") or {}
    return {
        "session_id": sid, "student": _student_name(meta), "created_at": meta.get("created_at"),
        "lang": meta.get("lang", "zh"),
        "task": {"task_id": task.get("task_id"), "title": task.get("title"), "instruction": task.get("instruction") or task.get("prompt"),
                 "family_name": task.get("family_name") or task.get("type")},
        "intent": meta.get("intent") or {},
        "duration_ms": (meta.get("times") or {}).get("duration_ms"),
        "images": _session_images(meta),
        "dimensions": [{"key": d["key"], "zh": d["zh"], "en": d["en"], "desc": d["desc"]} for d in DIMENSIONS],
        "not_applicable": list(rubric.get("not_applicable_dimensions") or []),
        "scale_max": SCALE_MAX,
        "my_rating": ({"dims": last.get("dims") or {}, "comment": last.get("note") or "",
                       "image_notes": last.get("image_notes") or {},
                       "image_marks": last.get("image_marks") or {}, "at": last.get("ts")} if last else None),
        "n_graders": len({r.get("rater_id") for r in _teacher_ratings(sid)}),
    }


@api.post("/teacher/sessions/{sid}/grade")
def teacher_grade(sid: str, body: TeacherGrade, request: Request):
    """老师交卷。追加一条 rating（不覆盖别人的，也不覆盖自己上一次的——数据集要能报一致性）。"""
    me = _require_teacher(request)
    meta = _session_or_404(sid)
    if meta.get("status") != "done":
        raise HTTPException(409, "这幅作品尚未完成")
    rubric = (meta.get("task") or {}).get("rubric")
    bad = check_rating(body.dims, rubric)
    if bad:
        raise HTTPException(422, f"这个任务无法考察这些维度，不能打分：{bad}")
    if not body.dims and not body.comment and not body.image_notes and not body.image_marks:
        raise HTTPException(422, "尚未填写")
    # 过程图至少写一条（有过程图才要求）：写在哪一张老师自己挑。写了才算真看过过程，研究也留一个人工的过程判断。
    process_keys = {im["key"] for im in _session_images(meta) if im["kind"] != "final"}
    if process_keys and not (set(body.image_notes) & process_keys):
        raise HTTPException(422, "请至少为一张过程图写一条简短评语")
    rec = store.add_rating(sid, {
        "source": "teacher", "rater_id": me["rater_id"], "rater_name": me["name"],
        "phase": "after" if meta.get("revised") else "before",
        "overall": None, "dims": body.dims, "note": body.comment, "image_notes": body.image_notes,
        "image_marks": body.image_marks,
        "t_ms": body.t_ms, "featured": False, "rubric_version": (rubric or {}).get("version"),
    })
    store.add_server_event(sid, "RATING_ADDED", body.t_ms,
                           {"rating_id": rec["rating_id"], "source": "teacher", "rater_id": me["rater_id"],
                            "overall": None, "n_dims": len(body.dims), "n_image_notes": len(body.image_notes),
                            "n_image_marks": sum(len(v) for v in body.image_marks.values())})
    return {"ok": True, "rating_id": rec["rating_id"]}


@api.get("/sessions")
def list_sessions(request: Request, participant_id: str = "", anon_id: str = "", account_id: str = ""):
    """带上身份 = 这个孩子自己的那些（app 永远带）；不带任何身份 = 研究员的全量视图，
    要研究员令牌——以前这一条不带参数就把全服的 session id 一次发光，
    而 id 是 `/files/` 和 `/api/sessions/{id}` 唯一的门。"""
    if not (participant_id or anon_id or account_id):
        _require_admin(request)
    _check_owner(request, account_id)
    return store.list(participant_id=participant_id, anon_id=anon_id, **_scope(account_id))


# 删掉自己的一张画。**真删**，不是标记——隐私政策里写的「删除」就是这个意思。
#
# `tools/withdraw.py` 里写过一条相反的设计决定：撤回故意只做成 CLI，因为「一台能通过
# 网络删孩子作品的研究服务器比不能删的更糟」。那条针对的是**整个被试的批量撤回**，
# 一次管理动作。孩子在画廊里删掉自己刚画的一张是另一回事：范围是一件、主体是本人、
# 是产品本来就该有的东西。护栏按那条顾虑来设：
#
#   · 一次一张，没有批量接口
#   · 只能删**归自己**的（`storage.belongs_to` 那一份实现，说自己是某账号就得拿它的令牌）
#   · 不是自己的和不存在的回同一个 404 —— 403 等于告诉陌生人「这张画在」
#   · 留一张**不含任何内容**的回执：谁、什么时候、删了哪一条、里面有多少笔。
#     没有图、没有心愿、没有评语。研究员据此知道 protocol 上空了一格。
DELETIONS_DIR = SESSIONS_DIR.parent / "deletions"


def _owner_windows(account_id: str) -> Dict[str, str]:
    acc = accounts.load(account_id) if account_id else None
    return accounts.device_windows(acc) if acc else {}


@api.delete("/sessions/{sid}")
def delete_session(sid: str, request: Request, participant_id: str = "",
                   anon_id: str = "", account_id: str = ""):
    _check_owner(request, account_id)
    try:
        meta = store.load(sid)
    except KeyError:
        raise HTTPException(404, "找不到这幅画")
    mine = storage_belongs_to(meta, participant_id=participant_id, anon_id=anon_id,
                              account_id=account_id, windows=_owner_windows(account_id))
    if not (mine or _is_admin(request)):
        raise HTTPException(404, "找不到这幅画")
    rec = {
        "session_id": sid, "deleted_at": now_iso(), "by": "admin" if not mine else "owner",
        "account_id": (meta.get("participant") or {}).get("account_id", "") if isinstance(meta.get("participant"), dict) else "",
        "anon_id": (meta.get("participant") or {}).get("anon_id", "") if isinstance(meta.get("participant"), dict) else "",
        "participant_id": (meta.get("participant") or {}).get("participant_id", "") if isinstance(meta.get("participant"), dict) else "",
        "task_id": (meta.get("task") or {}).get("task_id") or meta.get("quest_id", ""),
        "created_at": meta.get("created_at", ""), "status": meta.get("status", ""),
        "n_strokes": len(store.strokes(sid) or []) if meta.get("status") else 0,
        "n_snapshots": len(meta.get("snapshots") or []),
    }
    store.delete(sid)
    DELETIONS_DIR.mkdir(parents=True, exist_ok=True)
    (DELETIONS_DIR / f"{rec['deleted_at'][:19].replace(':', '-')}-{sid}.json").write_text(
        json.dumps(rec, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"ok": True, "session_id": sid}


@api.get("/deletions")
def list_deletions(request: Request):
    """研究员看哪些作品被本人删掉了。回执里没有内容，只有「哪一条、什么时候、多少笔」。"""
    _require_admin(request)
    out = []
    if DELETIONS_DIR.exists():
        for f in sorted(DELETIONS_DIR.glob("*.json")):
            try:
                out.append(json.loads(f.read_text(encoding="utf-8")))
            except (OSError, ValueError):
                continue
    return {"deletions": out}


@api.get("/sessions/{sid}")
def get_session(sid: str):
    try:
        return store.load_full(sid)
    except KeyError:
        raise HTTPException(404, "session not found")


@api.get("/sessions/{sid}/strokes")
def get_strokes(sid: str):
    """Raw stroke log — enough on its own to replay the whole drawing."""
    _session_or_404(sid)
    return store.log(sid, "strokes").read()


def _personalize(sid: str, quest: Dict[str, Any], meta: Dict[str, Any]) -> Dict[str, Any]:
    """Build this child's representation and let the arm decide, before they draw.

    The representation is rebuilt from the logs every time (so it always
    reflects the current builder) but the copy used here is frozen into the
    session — `history.build(before=...)` with this session's timestamp
    reproduces the same input later.
    """
    cond = meta.get("condition") or {}
    mode = cond.get("history_mode", "none")
    who = meta.get("participant") or {}
    rep = None
    if mode != "none":
        sc = _scope(who.get("account_id", ""))
        try:
            rep = history_mod.build(who.get("participant_id", ""), who.get("anon_id", ""),
                                    account_id=sc["account_id"], windows=sc["device_windows"],
                                    before=meta.get("created_at") or "")
        except Exception:
            log.exception("representation build failed for %s", sid)
    err = None
    t0 = time.monotonic()
    with llm_mod.recording(store.call_sink(sid), purpose="personalize", stage="create") as ctx:
        try:
            decision = get_personalizer(mode).prepare(quest, rep)
        except Exception as e:                      # an arm must never lose the session
            log.exception("personalizer failed")
            err = str(e)[:300]
            decision = {"requested_mode": mode, "backend": "error", "available": False,
                        "note": str(e), "history_used": {}, "shown": [], "prediction": {}}
        _settle_local(ctx, decision, seconds=time.monotonic() - t0,
                      input={"mode": mode, "task_id": quest.get("id") or quest.get("task_id"),
                             "cold_start": bool((rep or {}).get("cold_start", rep is None)),
                             "n_tasks": len((rep or {}).get("tasks") or [])},
                      output={"shown": decision.get("shown"), "prediction": decision.get("prediction")}, error=err)
    # the whole representation goes in: a decision is only reproducible next to
    # the state it was made from
    decision["representation"] = rep
    decision["calls"] = ctx.summary()
    return store.save_personalization(sid, decision)


_last_reap = 0.0


def _reap_old_tickets() -> None:
    """发票时顺手把 30 天没花掉的票删了，一小时最多扫一次（2026-10-05 服务器上堆了 205 张空票）。"""
    global _last_reap
    import time as _t
    if _t.monotonic() - _last_reap < 3600:
        return
    _last_reap = _t.monotonic()
    try:
        n = store.reap_tickets(days=30)
        if n:
            log.info("reaped %d unspent tickets older than 30 days", n)
    except Exception:
        log.exception("ticket reap failed")


def _done_ids_for(who: Dict[str, Any]) -> List[str]:
    """这个身份在服务端做完了哪些题——和孩子那边 `mySessions()` 走同一条归属规则（storage.belongs_to）。"""
    sc = _scope(who.get("account_id", ""))
    rows = store.list(participant_id=who.get("participant_id", ""), anon_id=who.get("anon_id", ""),
                      account_id=sc["account_id"], device_windows=sc["device_windows"])
    return sorted({r.get("task_id") or r.get("quest_id") or "" for r in rows if r.get("status") == "done"} - {""})


# 上一张画完 / 放弃之后在后台预算下一次决策（模型臂在这里跑，地图加载路径上从不等模型）。测试里关掉异步。
PRECOMPUTE_ASYNC = True
# 同一个身份一次只算一个决策：后台预算和地图打开撞上时排队，不会两个线程各开一张票
_DECIDE_LOCKS: Dict[str, Any] = {}
_DECIDE_GUARD = __import__("threading").Lock()


def _decide_lock(key: str):
    with _DECIDE_GUARD:
        return _DECIDE_LOCKS.setdefault(key or "-", __import__("threading").Lock())


def _rep_for(who: Dict[str, Any], before: str = "") -> Dict[str, Any]:
    """选题用的 representation：和个性化那一臂同一个 builder、同一条归属规则；截止到 before（history_revision）。"""
    sc = _scope(who.get("account_id", ""))
    return history_mod.build(who.get("participant_id", ""), who.get("anon_id", ""),
                             account_id=sc["account_id"], windows=sc["device_windows"], before=before or now_iso())


def _decide(who: Dict[str, Any], st: Dict[str, Any], entrypoint: str, *, age: Optional[int], age_source: str = "",
            first_visit: bool = True, sequence: Optional[List[str]] = None, seq_index: int = 0, dim: str = "",
            allow_model: bool, skipped: Optional[List[str]] = None) -> Dict[str, Any]:
    """唯一的选题位置：规则算候选和排位 → 分到的策略在自由位上执行 → 冻进这个身份的决策票。
    同样的输入（含策略）→ 同一个决策，不重算、不重问模型。"""
    with _decide_lock(sel.identity_key(who)):
        for attempt in range(2):
            try:
                return _decide_once(who, st, entrypoint, age=age, age_source=age_source, first_visit=first_visit,
                                    sequence=sequence, seq_index=seq_index, dim=dim, allow_model=allow_model, skipped=skipped)
            except KeyError:
                # 票在算的时候被收走了（刚被消费 + reap）：缓存已经没它，再来一次就是新票
                if attempt:
                    raise
    raise RuntimeError("unreachable")


def _decide_once(who: Dict[str, Any], st: Dict[str, Any], entrypoint: str, *, age: Optional[int], age_source: str = "",
                 first_visit: bool = True, sequence: Optional[List[str]] = None, seq_index: int = 0, dim: str = "",
                 allow_model: bool, skipped: Optional[List[str]] = None) -> Dict[str, Any]:
    done = _done_ids_for(who)
    condition = study_mod.resolve_condition(None, st.get("group", ""))
    policy = condition.get("selection_policy") or "rules"
    decision = sel.compute(entrypoint, who, done, age=age, age_source=age_source, first_visit=first_visit,
                           sequence=sequence, seq_index=seq_index, dim=dim, skipped=skipped)
    decision["selection_policy"] = policy
    before = now_iso()                                   # history_revision：representation 和 agent 的检索都截止到这一刻
    decision["history"]["before"] = before
    tsid = store.ensure_prepared_ticket(decision["identity_key"], who=who, study=st, condition=condition)
    cur = store.current_decision(tsid)
    if cur and cur.get("history_key") == sel.history_key(decision):
        return cur
    rep = None
    if policy != "rules" and cfg.SELECTION_AUTHORITY == "server" and allow_model and (decision.get("history") or {}).get("n_done"):
        try:
            rep = _rep_for(who, before)
        except Exception:
            log.exception("representation for selection failed")
    # 模型那几次调用记进决策票的 calls.jsonl（票变成 session 时一起带走）。agent 臂：每轮一个 operation，工具执行是 local 记录
    if policy == "agent":
        def ranker(d, pool, n, rep_):
            free = sel.free_slots(d)
            fixed = [o.get("task_id") for i, o in enumerate(d.get("offered") or []) if i not in free and o.get("task_id")]
            actx = selection_agent.AgentContext(store=store, decision=d, who=who, before=before,
                                                account_scope=_scope(who.get("account_id", "")), pool=pool, n_free=n, fixed=fixed)
            actx.rep_sessions = {t.get("session_id") for t in ((rep_ or {}).get("tasks") or []) if t.get("session_id")}
            return selection_agent.run_agent(actx, rep_, parent=llm_mod.current())
        prompt_version = selection_agent.PROMPT_VERSION
    else:
        ranker, prompt_version = selection_llm.rank, selection_llm.PROMPT_VERSION
    with llm_mod.recording(store.call_sink(tsid), purpose="select", stage=decision.get("rule", ""),
                           prompt_version=prompt_version) as ctx:
        sel.apply_policy(decision, policy, ranker, rep=rep, authority=cfg.SELECTION_AUTHORITY, allow_model=allow_model,
                         agent_ok=bool(cfg.LLM_TOOLS))
        if decision.get("ranking") is not None:
            decision["ranking"]["calls"] = ctx.summary()
            decision["ranking"]["representation_built_at"] = (rep or {}).get("built_at")
    return store.set_decision(tsid, decision)


def _prepare_next(meta: Dict[str, Any]) -> None:
    """一张画完（done）或放弃（abandoned）落盘之后：把这个身份下一次进地图的决策先算好。
    年龄来自这条 session 的路由记录或账号；都没有就按年龄门（规则会给空排位）。失败只留日志，不影响任何流程。"""
    who = dict(meta.get("participant") or {})
    if not sel.identity_key(who):
        return
    st = dict(meta.get("study") or {})
    # 规则臂没有什么要预算的（地图打开时当场按规则算，一样快、一样确定），不在单进程里多开线程扫目录；
    # 只有要问模型的臂（llm / agent）才需要在孩子回地图之前把答案算好
    policy = (study_mod.resolve_condition(None, st.get("group", "")) or {}).get("selection_policy") or "rules"
    if policy == "rules":
        return
    age = (meta.get("routing") or {}).get("age")
    if age is None and who.get("account_id"):
        acc = accounts.load(who["account_id"])
        age = (acc or {}).get("age")

    routing = meta.get("routing") or {}
    # 下一次地图是不是首访模式，看刚画完这条是从哪张地图来的（客户端在首访地图上建的每条 session 都带 routing），
    # 不看服务器开关：`?bank=0` 或研究模式的孩子，下一张地图也不是首访模式
    first_visit = bool(routing.get("first_visit") or routing.get("bank"))
    # 孩子叉掉的题只在浏览器里：沿用刚画完这条 session 的决策里记的那份，预算出来的才和地图打开时报上来的对得上
    skipped = list(((((meta.get("selection") or {}).get("decision") or {}).get("history") or {}).get("skipped_task_ids")) or [])

    def run():
        try:
            _decide(who, st, "map", age=age, age_source=routing.get("age_source", ""),
                    first_visit=first_visit, allow_model=True, skipped=skipped)
        except Exception:
            log.exception("precompute of the next decision failed")

    if PRECOMPUTE_ASYNC:
        import threading
        threading.Thread(target=run, daemon=True).start()
    else:
        run()


@api.post("/task-options")
def task_options(body: TaskOptions, request: Request):
    """选题的服务端影子（agent 级数据 PR 3）。

    客户端照旧自己算地图，渲染完把摆了什么报上来；这里按同一套规则（selection.py）用服务端保存的
    完成记录再算一遍，冻进一张 prepared 票：候选、排位、依据的历史、对照结果。返回 decision_id 和
    这次展示的 offer_id，建 session 时带回来。**不返回题目、不改排位**——影子阶段客户端是权威。
    """
    who = body.participant.model_dump()
    _check_owner(request, who.get("account_id", ""))
    if not sel.identity_key(who):
        raise HTTPException(400, "no identity to decide for")
    st = body.study.model_dump()
    # 地图加载路径：有预算好的就用它；没有就按规则当场算（模型臂记 not_precomputed），从不在这里等模型
    rec = _decide(who, st, body.entrypoint, age=body.age, age_source=body.age_source, first_visit=body.first_visit,
                  sequence=body.sequence or None, seq_index=body.seq_index, dim=body.dim, allow_model=False,
                  skipped=[str(t)[:80] for t in body.skipped[:300]])
    match = sel.compare(rec, body.client_offered)
    # 客户端以为做完的和服务端记的不一样，也是要看的（离线没同步、认领窗口……）
    match["same_done"] = sorted(set(body.client_done)) == list(rec.get("history", {}).get("done_task_ids") or [])
    authority = cfg.SELECTION_AUTHORITY
    # 权威在服务端：有池子的位置（老地图的家族、成长面板）这一下随机也在这里抽，一次展示抽一次
    picks = sel.draw_picks(rec) if authority == "server" else {}
    offer = store.add_offer(rec["decision_id"], {
        "client_offered": list(body.client_offered), "client_new": list(body.client_new),
        "client_done": sorted(set(body.client_done)), "app_version": body.app_version, "match": match,
        "authority": authority, "picks": picks})
    out = {"decision_id": rec["decision_id"], "offer_id": offer["offer_id"], "authority": authority,
           "rules_version": rec["rules_version"], "rule": rec["rule"], "match": match,
           "offered": sel.offered_keys(rec), "identity_key": rec["identity_key"],
           "done_task_ids": list((rec.get("history") or {}).get("done_task_ids") or []),
           "selection_policy": rec.get("selection_policy", "rules"), "executed_policy": rec.get("executed_policy", "rules"),
           "fallback_reason": rec.get("fallback_reason")}
    if authority == "server":
        out["cards"] = sel.cards_for_client(rec, picks)      # 浏览器照这份摆；client 模式不发，免得它拿去用
    return out


def _selection_record(body: CreateSession, quest: Dict[str, Any], who: Dict[str, Any]) -> Dict[str, Any]:
    """建 session 时把「这道题怎么来的」记下来：客户端报的入口和来源 + 服务端影子决策（有就核对并拷进来）。

    核对三件事，结果写 decision_status，不拦任何请求（影子阶段）：
    身份变了（identity_changed）→ 决策不给新身份用；已经被别的 session 消费（already_consumed）；
    选的题在不在当时的排位里（in_offered）。
    """
    client = dict(body.selection or {})
    rec: Dict[str, Any] = {
        "entrypoint": client.get("entrypoint", ""), "choice_source": client.get("choice_source", ""),
        "authority": "client", "chosen_task_id": quest["id"], "decision_id": client.get("decision_id") or None,
        "offer_id": client.get("offer_id") or None, "client_offered": list(client.get("client_offered") or []),
        "offline": bool(client.get("offline")), "source": "client_offline" if client.get("offline") else "client",
        "decision_status": "none", "in_offered": None, "decision": None,
    }
    if not rec["decision_id"]:
        return rec
    dec = store.find_decision(rec["decision_id"])
    if dec is None:
        rec["decision_status"] = "missing"
        return rec
    if dec.get("identity_key") != sel.identity_key(who):
        rec["decision_status"] = "identity_changed"      # 共用 iPad：上一个孩子的决策不归下一个
        return rec
    if dec.get("consumed_by") and dec.get("consumed_by") != "pending":
        rec["decision_status"] = "already_consumed"
        rec["consumed_by"] = dec["consumed_by"]
        return rec
    keys = sel.offered_keys(dec)
    offers = store.offers_of(rec["decision_id"])
    offer = next((o for o in offers if o.get("offer_id") == rec.get("offer_id")), None)
    picked = (offer or {}).get("picks") or {}
    rec["in_offered"] = quest["id"] in keys or quest.get("family", "") in keys or quest["id"] in picked.values()
    rec["offer_known"] = offer is not None
    if cfg.SELECTION_AUTHORITY == "server" and not rec["in_offered"] and not rec["offline"]:
        # 权威在服务端时，点的题必须在实际展示过的那几道里。不拦（孩子正要画），但不认这个决策、也不消费它。
        rec["decision_status"] = "not_in_offered"
        log.warning("selection: %s picked %s outside offered %s", rec.get("decision_id"), quest["id"], keys)
        return rec
    rec["decision_status"] = "attached"
    rec["decision"] = {k: v for k, v in dec.items() if k not in ("superseded",)}
    rec["offers"] = offers
    rec["selection_policy"] = dec.get("selection_policy", "rules")
    rec["executed_policy"] = dec.get("executed_policy", "rules")
    rec["fallback_reason"] = dec.get("fallback_reason")
    return rec


@api.post("/tickets", status_code=201)
def issue_tickets(body: IssueTickets, request: Request):
    """预发几张票，留着离线用。

    一张票 = 服务端生成的 `session_id` + **此刻冻结好的 condition**，目录当场占住。
    孩子离线开始创作就是花掉一张，不发任何请求；重新联网时队列把创建和笔画一起补上。

    为什么不让客户端自己发 id：那会一次性毁掉三样东西——id 的可信性（它是后面
    每张表的外键）、条件冻结（孩子究竟跑在哪条实验臂上），以及重放时分不清
    「这个 session 还没建」和「这个 session 根本不存在」。票据把服务端的决定
    **提前**而不是拿掉。
    """
    _check_owner(request, body.participant.account_id)
    _reap_old_tickets()
    n = max(1, min(20, body.n))
    st = body.study.model_dump()
    quest_ids = body.quest_ids[:n]
    out = []
    for i in range(n):
        qid = quest_ids[i] if i < len(quest_ids) else ""
        quest = QUESTS_BY_ID.get(qid) if qid else None
        if qid and quest is None:
            raise HTTPException(400, f"unknown quest {qid}")
        condition = study_mod.resolve_condition(None, st.get("group", ""))
        if quest and quest.get("time_limit_sec") and not condition.get("time_limit_sec"):
            condition["time_limit_sec"] = quest["time_limit_sec"]
        t = store.issue(condition=condition, participant=body.participant.model_dump(),
                        study=st, quest_id=qid)
        out.append({"session_id": t["session_id"], "issued_at": t["issued_at"],
                    "condition": t["condition"], "quest_id": qid})
    return {"tickets": out}


@api.post("/sessions", status_code=201)
def create_session(body: CreateSession, request: Request):
    quest = QUESTS_BY_ID.get(body.task())
    if quest is None:
        raise HTTPException(400, "unknown quest")
    who = body.participant_dict()
    if who.get("account_id"):
        # 说这幅画是某个账号的，就得拿那个账号的令牌——除了花票：票是联网时拿着令牌
        # 领的，账号那会儿就核过了；离线画完重放时孩子可能已经退出登录，不能让画丢在半路。
        ticket = None
        if body.session_id:
            try:
                ticket = store.load(body.session_id)
            except KeyError:
                ticket = None
        if not (ticket and (ticket.get("participant") or {}).get("account_id") == who["account_id"]):
            _check_owner(request, who["account_id"])
    st = body.study.model_dump()
    condition = study_mod.resolve_condition(body.condition, st.get("group", ""))
    if quest.get("time_limit_sec") and not condition.get("time_limit_sec"):
        condition["time_limit_sec"] = quest["time_limit_sec"]
    # 专业版不走「打分 + 反馈」那一步（2026-12-21 用户定）：这套九维量表和反馈是给孩子的，专业版是本科生、研究生在画。
    # 交了画直接到一张可以跳过的自评。写进冻结的 condition——这一局实际经历的就是这样，分析时一眼看得出。
    if (body.canvas.edition or "") == "pro":
        condition.update(scoring="off", feedback_source="none", questionnaire=True)
    # 界面语言此刻冻进 session：之后评分、反馈、陪伴都按它，task 快照记的也是孩子看到的那一版
    lang = i18n.pick_lang(request)
    quest = i18n.quest_for(quest, lang)
    # 权威在服务端（PR 4）：联网建 session 时，决策票直接成为这条 session（prepared → recording 是向前走）。
    # 决策早于 session 的那段时间里，它一直住在既有的权限和删除边界内；现在只是把门牌换成正式的。
    # 离线重放（带着客户端的 issued 票）仍走拷贝那条路：两张票不能合成一张。
    selection = _selection_record(body, quest, who)
    if selection["decision_status"] == "attached":
        # 分到的臂在决策生成之前就定了，冻进 condition；实际执行的臂在 selection.executed_policy
        condition["selection_policy"] = selection["selection_policy"]
    use_sid = body.session_id or None
    folded: Dict[str, Any] = {}
    if (cfg.SELECTION_AUTHORITY == "server" and not use_sid and selection["decision_status"] == "attached"
            and (selection.get("decision") or {}).get("ticket")):
        tsid = selection["decision"]["ticket"]
        try:
            tmeta = store.load(tsid)
        except KeyError:
            tmeta = None
        if tmeta and tmeta.get("lifecycle") == "prepared":
            use_sid = tsid
            folded = {"superseded": list(tmeta.get("superseded") or []), "offers": list(tmeta.get("offers") or [])}
    try:
        meta = store.create(
            quest, body.intent.model_dump(),
            participant=body.participant_dict(), condition=condition,
            device=body.device.model_dump(), study=st, canvas=body.canvas.model_dump(),
            sid=use_sid, lang=lang, routing=_routing_with_classroom(body, quest),
        )
    except KeyError:
        # 带了一个从没发出去过的票号。不当场给它建一个——那正是「客户端自己发 id」
        # 的后门，会把 id 的可信性从后门放回来。
        raise HTTPException(404, "unknown ticket")
    # 重放一张已经用过的票：原样返回，不重跑下面那串「冻条件、拷参考图、写开场事件」
    if meta.get("lifecycle") != "recording" or meta.get("times", {}).get("started_at"):
        return {"session_id": sid_of(meta), "session": store.load(sid_of(meta)),
                "personalization": {}, "replayed": True}
    # 这道题怎么来的：客户端报的 + 服务端决策核对；决策拷进 session，票上记 consumed_by。
    # 决策票就是这条 session 的时候（server 权威），票上的 offers / superseded 一起折进 selection。
    if selection["decision_status"] == "attached":
        if folded:
            selection["decision"] = dict(selection["decision"], consumed_by=sid_of(meta), consumed_at=now_iso())
            selection["offers"] = folded["offers"]
            selection["superseded"] = folded["superseded"]
            selection["ticket_became_session"] = True
            from .storage import _PREPARED
            _PREPARED.pop(selection["decision"].get("identity_key", ""), None)
        else:
            store.consume_decision(selection["decision_id"], sid_of(meta))
    selection["authority"] = (body.selection or {}).get("authority") or "client"
    meta = store.update(sid_of(meta), selection=selection)
    condition = meta.get("condition") or condition      # 票上冻的那份才算数
    store.mark_started(sid_of(meta))
    # what this child actually saw, frozen before anything else happens
    store.save_condition(sid_of(meta), condition_snapshot(
        quest, app_version=__version__, condition=condition,
        protocol={"study_id": st.get("study_id", ""), "group": st.get("group", ""),
                  "protocol_id": st.get("protocol_id", ""),
                  "sequence_id": st.get("sequence_id", "")},
        task_order=st.get("order_index")))
    ref_file = store.copy_reference(sid_of(meta), quest)
    if ref_file:
        store.update_task(sid_of(meta), reference_file=ref_file)
    store.add_server_event(sid_of(meta), ev.TASK_SHOW, 0, {
        "task_id": quest["id"], "family": quest.get("family", ""),
        "form_id": quest.get("form_id", ""), "prompt_style": quest.get("prompt_style", ""),
        "task_version": quest.get("version", "")})
    store.add_server_event(sid_of(meta), "SESSION_START", 0, {
        "task_id": quest["id"], "condition": condition, "study_id": st.get("study_id", "")})
    personalization = _personalize(sid_of(meta), quest, meta)
    if personalization.get("shown"):
        store.add_server_event(sid_of(meta), "HISTORY_SHOWN", 0, {
            "backend": personalization.get("backend"),
            "requested_mode": personalization.get("requested_mode"),
            "n_lines": len(personalization["shown"]),
            "n_prior_tasks": (personalization.get("history_used") or {}).get("n_tasks", 0)})
    return {"session_id": sid_of(meta), "session": store.load(sid_of(meta)),
            # the client only needs what to show; the representation stays server-side
            "personalization": {k: personalization.get(k) for k in
                                ("requested_mode", "backend", "available", "shown", "history_used")}}


@api.post("/sessions/{sid}/log")
def ingest_log(sid: str, body: LogBatch):
    """Batched, idempotent ingest of buffered strokes and events.

    The client writes to local storage first and flushes here; re-sending a
    batch after a dropped connection cannot duplicate rows.
    """
    _session_or_404(sid)
    out = _ingest(sid, body.events, body.strokes)
    if body.pending == 0:
        store.set_lifecycle(sid, "uploaded")
    return {"ok": True, "streams": out}


@api.post("/sessions/{sid}/assist")
def assist(sid: str, body: AssistIn):
    """孩子画到一半，点开那扇模糊的窗。

    `dialogue_mode` 是冻结在 session 上的条件，所以它必须**真的决定点什么**——
    `feedback_source` 曾经被声明了却没人执行，元数据说「没有反馈」而孩子照样
    收到了，那是两头不落好。对照组在这里直接 403，前端连窗都不画。

    这一层只鼓励和发问，不评价质量；评价在交卷之后的 `/submit`。
    理由见 `artquest/assist/__init__.py` 的模块注释。
    """
    meta = _session_or_404(sid)
    mode = (meta.get("condition") or {}).get("dialogue_mode", "on_demand")
    if mode == "none":
        raise HTTPException(403, "dialogue_mode is none for this session")
    try:
        png = decode_data_url(body.image)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _ingest(sid, body.events, [])
    quest = _quest_for_engines(meta)
    nth = max(1, body.nth)
    click_id = body.click_id or f"clk_{secrets.token_hex(5)}"
    # 点击那一刻的画面先落盘（frames/，按内容 hash），调用记录里的图就指向它：
    # 「模型看着哪张图说了这句」从此可查。
    frame = store.save_frame(sid, png, "assist")
    err = None
    t0 = time.monotonic()
    with llm_mod.recording(store.call_sink(sid), purpose="assist", stage=body.phase or "during",
                           prompt_version=PROMPT_VERSION, images={frame["sha256"]: frame["file"]}) as ctx:
        out, err = _with_fallback(sid, "assist", "assist",
                                  lambda: get_assist_engine().assist(png, quest, meta.get("intent") or {}, nth=nth),
                                  lambda eng: eng.assist(png, quest, meta.get("intent") or {}, nth=nth), body.elapsed_ms)
        if out is None:                             # 陪伴挂了绝不能挡住画画
            out = {"text": i18n.say(meta.get("lang", "zh"), "我在这里，按你的节奏画。", "I'm here. Keep going."),
                   "backend": "error", "error": err}
        _settle_local(ctx, out, seconds=time.monotonic() - t0, force=bool(out.get("fallback_from")),
                      input={"images": [{"sha256": frame["sha256"], "file": frame["file"]}], "nth": nth,
                             "intent": meta.get("intent") or {}},
                      output={"text": out.get("text", "")}, error=err if out.get("backend") == "error" else None)
    click = store.add_assist_click(sid, {
        "click_id": click_id, "nth": nth, "t_ms": body.elapsed_ms, "phase": body.phase or meta.get("status", ""),
        "cached": False, "offline": False, "deferred": False, "n_strokes_client": body.n_strokes,
        "frame": frame, "call_id": ctx.last_call_id, "group_id": ctx.group_id, "source_call_id": None,
        "backend": out.get("backend", ""), "text": out.get("text", ""), "fallback_from": out.get("fallback_from")})
    resp = {"text": out["text"], "backend": out.get("backend", ""), "click_id": click_id,
            "call_id": ctx.last_call_id, "group_id": ctx.group_id, "frame_sha256": frame["sha256"],
            "n_strokes_server": click.get("n_strokes_server")}
    if out.get("backend") == "error":
        resp["error"] = out.get("error", err)
    return resp


@api.post("/sessions/{sid}/assist/click")
def assist_click(sid: str, body: AssistClick):
    """没调模型的一次点击：冷却期内再点（看到的还是上一句）或离线点了（什么都没看到）。

    只存画面和账：这一下点在创作进行到哪、画布什么样、显示的是哪次执行说的话（`source_call_id`）。
    不调模型，所以 calls.jsonl 里不会多一条——「显示了几次」和「生成了几次」要分得开。
    同一个 click_id 重放（发件箱）不记第二条。
    """
    meta = _session_or_404(sid)
    mode = (meta.get("condition") or {}).get("dialogue_mode", "on_demand")
    if mode == "none":
        raise HTTPException(403, "dialogue_mode is none for this session")
    try:
        png = decode_data_url(body.image)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _ingest(sid, body.events, [])
    frame = store.save_frame(sid, png, "assist")
    click = store.add_assist_click(sid, {
        "click_id": body.click_id, "nth": max(1, body.nth), "t_ms": body.elapsed_ms,
        "phase": body.phase or meta.get("status", ""), "cached": body.cached, "offline": body.offline,
        "deferred": body.deferred, "n_strokes_client": body.n_strokes, "frame": frame,
        "call_id": None, "group_id": None, "source_call_id": body.source_call_id,
        "backend": "", "text": None})
    return {"ok": True, "click_id": click["click_id"], "frame_sha256": frame["sha256"],
            "n_strokes_server": click.get("n_strokes_server")}


@api.post("/sessions/{sid}/snapshot")
def snapshot(sid: str, body: Snapshot):
    _session_or_404(sid)
    try:
        png = decode_data_url(body.image)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _ingest(sid, body.events, [])
    name = store.add_snapshot(sid, png, body.elapsed_ms)
    return {"ok": True, "file": name}


def _score_and_save(sid: str, phase: str, png: bytes, elapsed_ms: int) -> Dict[str, Any]:
    meta = store.load(sid)
    quest, intent = _quest_for_engines(meta), meta["intent"]
    store.save_phase_image(sid, phase, png)
    sha = _sha(png)
    if (meta.get("condition") or {}).get("scoring") == "off":
        # 这一组不打分（condition.scoring，冻在 session 上）：画已经存了，不调模型也不跑本地引擎。
        # 形状和「评分失败」那条一样（dims 空），下游本来就接得住；backend 写明是 off，分析时和失败分得开。
        store.add_server_event(sid, "SCORING_SKIPPED", elapsed_ms, {"reason": "condition", "phase": phase})
        return {"file": f"{phase}.png", "elapsed_ms": elapsed_ms, "at": now_iso(),
                "scores": {"backend": "off", "scale": [1, SCALE_MAX], "dims": {}, "summary": ""},
                "sha256": sha, "n_strokes_server": int((store.load(sid).get("counts") or {}).get("strokes") or 0),
                "calls": {}}
    err = None
    t0 = time.monotonic()
    with llm_mod.recording(store.call_sink(sid), purpose="score", stage=phase, prompt_version=PROMPT_VERSION,
                           images={sha: f"{phase}.png"}) as ctx:
        scores, err = _with_fallback(sid, "score", "scorer",
                                     lambda: get_scorer().score(png, quest, intent),
                                     lambda eng: eng.score(png, quest, intent), elapsed_ms)
        if scores is None:  # scoring must never lose the artwork
            scores = {"backend": "error", "scale": [1, SCALE_MAX], "dims": {}, "summary": f"评分失败：{err}"}
        _settle_local(ctx, scores, seconds=time.monotonic() - t0, force=bool(scores.get("fallback_from")),
                      input={"images": [{"sha256": sha, "file": f"{phase}.png"}],
                             "applicable_dims": quest.get("applicable_dims")},
                      output={"dims": {k: (v or {}).get("score") for k, v in (scores.get("dims") or {}).items()},
                              "summary": scores.get("summary", "")}, error=err if scores.get("backend") == "error" else None)
    # N/A is not a low score: a dimension this task cannot elicit carries no number
    scores = apply_contract(scores, quest.get("rubric"))
    # 这轮评分是哪个 group、每一维采用了哪次执行（calls.jsonl 里按 call_id 查得到输入输出）。
    # 作品版本按内容 hash + 评分时服务器已入库的笔画数定，不按时间戳（submit 的笔画在 body 里，这时已经进了）。
    return {"file": f"{phase}.png", "elapsed_ms": elapsed_ms, "at": now_iso(), "scores": scores,
            "sha256": sha, "n_strokes_server": int((store.load(sid).get("counts") or {}).get("strokes") or 0),
            "calls": ctx.summary()}


def _is_blank(png: bytes) -> bool:
    """整张画布还是白的（没有一个像素比 250 更暗）。画布底是 #fff，所以不用看 alpha。"""
    import io
    from PIL import Image
    try:
        return Image.open(io.BytesIO(png)).convert("L").getextrema()[0] >= 250
    except Exception:
        return False


@api.post("/sessions/{sid}/submit")
def submit(sid: str, body: Submit):
    meta = _session_or_404(sid)
    try:
        png = decode_data_url(body.image)
    except ValueError as e:
        raise HTTPException(400, str(e))
    # 空画布不保存（用户 2026-10-05）：不打分、不进画廊、不发徽章。客户端的「画好了」已经先拦了一道，
    # 这里是兜底。session 还在，孩子接着画、再交就行。
    if _is_blank(png):
        raise HTTPException(422, "画布上还没有内容，先画点什么吧。")
    _ingest(sid, body.events, body.strokes)
    quest, intent = _quest_for_engines(meta), meta["intent"]
    engine = get_feedback_engine()

    if body.phase == "before":
        if meta.get("before"):
            raise HTTPException(409, "before already submitted")
        record = _score_and_save(sid, "before", png, body.elapsed_ms)

        if body.deferred:
            # 离线补交：评分照常（研究数据完整），反馈和修改环节没有（当场没人在），直接结束。
            # 记成「无反馈、未修改」并打上 offline_submit，分析时能单独拎出来。
            store.add_server_event(sid, "FEEDBACK_SKIPPED", body.elapsed_ms, {"reason": "offline_submit"})
            after = dict(record, file="final.png")
            store.add_server_event(sid, "SESSION_END", body.elapsed_ms, {"revised": False, "offline": True})
            meta = store.update(sid, before=record, after=after, feedback=None, revised=False,
                                status="done", offline_submit=True)
            _buddy_invite(sid)
            store.mark_ended(sid, body.elapsed_ms)
            store.set_lifecycle(sid, "pending_upload" if body.pending else "completed_local")
            if not body.pending:
                store.set_lifecycle(sid, "uploaded")
            qc = _run_qc(sid, body.pending)
            _prepare_next(store.load(sid))
            return {"phase": "before", "deferred": True, "scores": record["scores"], "feedback": None,
                    "session": store.load_full(sid), "qc": qc}

        # `feedback_source` is a frozen condition, so it has to actually decide
        # something. It was declared and never enforced, which is the worst of
        # both: the metadata claims "no feedback" while the child gets some.
        source = (meta.get("condition") or {}).get("feedback_source", "ai")
        if source != "ai":
            # scores are still computed and stored — assessment continues, the
            # child is simply not shown an intervention this session
            meta = store.update(sid, before=record, feedback=None, status="submitted")
            return {"phase": "before", "scores": record["scores"], "feedback": None,
                    "feedback_source": source, "session": meta}

        err = None
        t0 = time.monotonic()
        with llm_mod.recording(store.call_sink(sid), purpose="review", stage="before", prompt_version=PROMPT_VERSION,
                               images={_sha(png): "before.png"}) as ctx:
            fb, err = _with_fallback(sid, "review", "feedback",
                                     lambda: engine.feedback(png, quest, intent, record["scores"]),
                                     lambda eng: eng.feedback(png, quest, intent, record["scores"]), body.elapsed_ms)
            if fb is None:
                fb = {"backend": "error", "text": f"反馈生成失败：{err}"}
            _settle_local(ctx, fb, seconds=time.monotonic() - t0, force=bool(fb.get("fallback_from")),
                          input={"images": [{"sha256": _sha(png), "file": "before.png"}], "intent": intent,
                                 "scores": {k: (v or {}).get("score") for k, v in (record["scores"].get("dims") or {}).items()}},
                          output={"text": fb.get("text", "")}, error=err if fb.get("backend") == "error" else None)
        fb["at"] = now_iso()
        # structured record + the anchor that splits "before feedback" from "after"
        entry = store.add_feedback(sid, {
            "t_ms": body.elapsed_ms, "phase": "before", "source": "ai",
            "feedback_type": "formative", "backend": fb["backend"], "text": fb["text"],
            # provenance, so a later model-generated intervention is comparable
            "trigger": "submit", "model": LLM_MODEL if fb["backend"] == LLM_BACKEND else "",
            "prompt_version": PROMPT_VERSION,
            # 这句话是哪次执行说的（calls.jsonl）；模型挂了退回模板的话，fallback_from 记本来该答的那个
            "call_id": ctx.last_call_id, "group_id": ctx.group_id, "fallback_from": fb.get("fallback_from")})
        fb["feedback_id"] = entry["feedback_id"]
        fb["t_ms"] = body.elapsed_ms
        # `entry` *is* the FEEDBACK_SHOW event on the timeline — no second record
        meta = store.update(sid, before=record, feedback=fb, status="feedback")
        return {"phase": "before", "scores": record["scores"], "feedback": fb,
                "feedback_source": source, "session": meta}

    # phase == "after"
    if not meta.get("before"):
        raise HTTPException(409, "submit before first")
    if meta.get("after"):
        raise HTTPException(409, "after already submitted")
    record = _score_and_save(sid, "after", png, body.elapsed_ms)
    source = (meta.get("condition") or {}).get("feedback_source", "ai")
    cmp = None
    if source == "ai":
        before_png = store.read_image(sid, "before")
        err = None
        t0 = time.monotonic()
        with llm_mod.recording(store.call_sink(sid), purpose="final", stage="after", prompt_version=PROMPT_VERSION,
                               images={_sha(before_png): "before.png", _sha(png): "after.png"}) as ctx:
            cmp, err = _with_fallback(sid, "final", "feedback",
                                      lambda: engine.compare(before_png, png, meta["before"]["scores"], record["scores"], quest, intent),
                                      lambda eng: eng.compare(before_png, png, meta["before"]["scores"], record["scores"], quest, intent),
                                      body.elapsed_ms)
            if cmp is None:
                cmp = {"backend": "error", "text": f"对比生成失败：{err}"}
            _settle_local(ctx, cmp, seconds=time.monotonic() - t0, force=bool(cmp.get("fallback_from")),
                          input={"images": [{"sha256": _sha(before_png), "file": "before.png"},
                                            {"sha256": _sha(png), "file": "after.png"}], "intent": intent},
                          output={"text": cmp.get("text", "")}, error=err if cmp.get("backend") == "error" else None)
        store.add_feedback(sid, {"t_ms": body.elapsed_ms, "phase": "after", "source": "ai",
                                 "feedback_type": "comparison", "backend": cmp["backend"],
                                 "text": cmp["text"], "trigger": "submit",
                                 "prompt_version": PROMPT_VERSION,
                                 "call_id": ctx.last_call_id, "group_id": ctx.group_id, "fallback_from": cmp.get("fallback_from")})
    store.add_server_event(sid, "SESSION_END", body.elapsed_ms, {"revised": True})
    store.update(sid, after=record, comparison=cmp, revised=True, status="done")
    _buddy_invite(sid)
    store.mark_ended(sid, body.elapsed_ms)
    store.set_lifecycle(sid, "pending_upload" if body.pending else "completed_local")
    if not body.pending:
        store.set_lifecycle(sid, "uploaded")
    qc = _run_qc(sid, body.pending)
    _prepare_next(store.load(sid))
    return {"phase": "after", "scores": record["scores"], "comparison": cmp,
            "session": store.load_full(sid), "qc": qc}


@api.post("/sessions/{sid}/finalize")
def finalize(sid: str, body: Finalize):
    """Finish without revising: `after` is a copy of `before`."""
    meta = _session_or_404(sid)
    if not meta.get("before"):
        raise HTTPException(409, "submit before first")
    if meta.get("after"):
        return {"session": meta}
    _ingest(sid, body.events, body.strokes)
    # declining to revise is an outcome of *that* feedback, not an absence of data
    last_fb = meta.get("feedback") or {}
    store.add_server_event(sid, "REVISION_SKIPPED", body.elapsed_ms, {
        "feedback_id": last_fb.get("feedback_id"),
        "latency_ms": body.elapsed_ms - (last_fb.get("t_ms") or 0) if last_fb.get("feedback_id") else None})
    # No revision means no second artwork: `final.png` already is the work,
    # and copying it under a second name is a copy, not a measurement.
    record = dict(meta["before"], file="final.png", elapsed_ms=body.elapsed_ms, at=now_iso())
    store.add_server_event(sid, "SESSION_END", body.elapsed_ms, {"revised": False})
    store.update(sid, after=record, revised=False, status="done")
    _buddy_invite(sid)
    store.mark_ended(sid, body.elapsed_ms)
    store.set_lifecycle(sid, "pending_upload" if body.pending else "completed_local")
    if not body.pending:
        store.set_lifecycle(sid, "uploaded")
    qc = _run_qc(sid, body.pending)
    _prepare_next(store.load(sid))
    return {"session": store.load_full(sid), "qc": qc}


@api.post("/sessions/{sid}/abandon")
def abandon(sid: str, body: Abandon):
    """The child backed out — wrong task, or they want to start over.

    Everything drawn so far is kept: changing your mind two minutes in is real
    process data, and deleting it would also mean a task_id could silently have
    two different meanings. The session is *marked*, not removed, and
    `status: abandoned` keeps it out of history, representations and QC noise.
    """
    meta = _session_or_404(sid)
    if meta.get("status") == "done":
        raise HTTPException(409, "session already finished")
    _ingest(sid, body.events, body.strokes)
    meta = store.load(sid)
    # 一笔没画就退出：这局什么都没有，不保存（用户 2026-10-05）。画过哪怕一笔的才走下面「标记不删」那条路。
    if is_blank_shell(meta):
        store.delete(sid)
        return {"ok": True, "session_id": sid, "status": "deleted"}
    store.add_server_event(sid, ev.SESSION_ABANDONED, body.elapsed_ms,
                           {"reason": body.reason, "strokes": (meta.get("counts") or {}).get("strokes", 0)})
    store.update(sid, status="abandoned", abandoned_reason=body.reason)
    store.mark_ended(sid, body.elapsed_ms)
    _prepare_next(store.load(sid))        # 放弃也触发预算（用户 2026-10-14 定的）；状态已经落盘
    return {"ok": True, "session_id": sid, "status": "abandoned"}


@api.post("/sessions/{sid}/questionnaire")
def questionnaire(sid: str, body: Questionnaire):
    _session_or_404(sid)
    answers = body.model_dump()
    rec = store.save_questionnaire(sid, {k: v for k, v in answers.items() if k != "t_ms"})
    store.add_server_event(sid, "QUESTIONNAIRE_SUBMITTED", body.t_ms,
                           {k: v for k, v in rec.items() if isinstance(v, int)})
    # the self-report is the label the pre-task prediction was written against
    scored = store.record_prediction_outcome(sid, rec)
    return {"ok": True, "questionnaire": rec,
            "prediction_error": (scored or {}).get("error")}


@api.post("/sessions/{sid}/feedback")
def add_feedback(sid: str, body: FeedbackIn, request: Request):
    _require_admin(request)
    """Record a teacher's or the child's own feedback next to the AI's.

    `target_region` is in canvas pixel space, the same coordinates strokes use,
    so `/revision` can answer whether the child then worked where it pointed.
    """
    _session_or_404(sid)
    rec = store.add_feedback(sid, body.model_dump())   # the record *is* the event
    return {"ok": True, "feedback": rec}


@api.post("/sessions/{sid}/rating")
def add_rating(sid: str, body: Rating, request: Request):
    _require_admin(request)
    """A teacher's / expert's rating of the artwork — a second rater, not the child."""
    meta = _session_or_404(sid)
    rubric = (meta.get("task") or {}).get("rubric")
    bad = check_rating(body.dims, rubric)
    if bad:
        raise HTTPException(422, f"这个任务无法考察这些维度，不能打分：{bad}")
    rec = store.add_rating(sid, dict(body.model_dump(), rubric_version=(rubric or {}).get("version")))
    store.add_server_event(sid, "RATING_ADDED", body.t_ms,
                           {"rating_id": rec["rating_id"], "source": body.source,
                            "rater_id": body.rater_id, "overall": body.overall,
                            "n_dims": len(body.dims)})
    featured = None
    if body.featured:
        # 老师挑中只是一个**提议**：作品先不展出，等本人答复
        featured = store.propose_featured(sid, by=body.rater_id, note=body.note)
    return {"ok": True, "rating": rec, "featured": featured}


@api.get("/participants/{pid}/featured")
def featured_pending(pid: str, request: Request, anon_id: str = "", account_id: str = ""):
    _check_owner(request, account_id)
    """这个孩子有哪几张被老师挑中、还等着他自己答复。"""
    sc = _scope(account_id)
    out = []
    for meta in history_mod.sessions_for(pid, anon_id, account_id=sc["account_id"],
                                         windows=sc["device_windows"]):
        rec = meta.get("featured") or {}
        if rec.get("state") != "pending":
            continue
        sid = sid_of(meta)
        quest = i18n.quest_for(QUESTS_BY_ID.get(meta.get("quest_id")) or {}, meta.get("lang", "zh"))
        out.append({"session_id": sid, "task_id": meta.get("quest_id"),
                    "title": quest.get("title") or meta.get("quest_id"),
                    "image": f"/files/{sid}/final.png",
                    "by": rec.get("by", ""), "note": rec.get("note", ""),
                    "proposed_at": rec.get("proposed_at")})
    return {"participant_id": pid, "pending": out}


@api.post("/sessions/{sid}/featured")
def answer_featured(sid: str, body: FeaturedAnswer, request: Request, participant_id: str = "",
                    anon_id: str = "", account_id: str = ""):
    """孩子自己的答复。答应了才会挂到大家那面墙上；随时可以反悔（墙上「撤下」走的也是这条，accept=false）。
    只认本人（用户 2026-10-05：谁的画谁才能撤，别人不能动）：不是自己的和不存在的回同一个 404。"""
    _check_owner(request, account_id)
    try:
        meta = store.load(sid)
    except KeyError:
        raise HTTPException(404, "找不到这幅画")
    mine = storage_belongs_to(meta, participant_id=participant_id, anon_id=anon_id,
                              account_id=account_id, windows=_owner_windows(account_id))
    if not (mine or _is_admin(request)):
        raise HTTPException(404, "找不到这幅画")
    return {"ok": True, "featured": store.answer_featured(sid, body.accept)}


# ---- 精灵的邀请：最终作品平均分过线，邀请上大家的画廊（用户 2026-10-05）----
# 只是邀请：挂不挂孩子自己点（答复走上面那条）。分数本身不给孩子看，邀请词里也不提分。
INVITE_MIN_AVG = 3.0          # 严格大于 3
BUDDY_CURATOR = "buddy/v1"


def _avg_score(scores: Dict[str, Any]) -> Optional[float]:
    vals = [e["score"] for e in (scores.get("dims") or {}).values()
            if isinstance(e, dict) and isinstance(e.get("score"), (int, float)) and not isinstance(e.get("score"), bool)]
    return sum(vals) / len(vals) if vals else None


def _buddy_invite(sid: str) -> Optional[Dict[str, Any]]:
    meta = store.load(sid)
    cond = meta.get("condition") or {}
    if not gallery_mod.is_shareable(meta) or cond.get("gallery_display", "none") != "always":
        return None                       # 画之前没同意被人看见 / 这一臂根本没有那面墙
    if (meta.get("featured") or {}).get("state"):
        return None                       # 老师已经挑过或问过，不重复问
    avg = _avg_score((meta.get("after") or {}).get("scores") or {})
    if avg is None or avg <= INVITE_MIN_AVG:
        return None
    return store.propose_featured(sid, by=BUDDY_CURATOR, note=f"avg={avg:.2f}")


@api.get("/sessions/{sid}/revision")
def get_revision(sid: str):
    """Feedback → what the child did next, in time and (when targeted) in space.

    Derived from the logs on request, never stored: the relation improves when
    the analysis does.
    """
    _session_or_404(sid)
    return attribute_revision(store.dir(sid))


@api.post("/sessions/{sid}/annotation")
def add_annotation(sid: str, body: Annotation, request: Request):
    _require_admin(request)
    """An expert labelling a stretch of the replay (planning / revision / …)."""
    meta = _session_or_404(sid)
    duration = (meta.get("times") or {}).get("duration_ms")
    if duration and body.t_start_ms > duration:
        raise HTTPException(422, f"span starts after the session ended ({duration} ms)")
    rec = store.add_annotation(sid, body.model_dump())
    return {"ok": True, "annotation": rec}


@api.get("/sessions/{sid}/annotation")
def get_annotations(sid: str, request: Request):
    _require_admin(request)
    """Expert process labels, plus the replay boundaries they were drawn against."""
    _session_or_404(sid)
    return {"session_id": sid, "labels": list(PROCESS_LABELS),
            "annotations": store.labels(sid, "process_annotation")}


@api.post("/sessions/{sid}/badges")
def report_badges(sid: str, body: EarnedBadges):
    """Record which badges this session lit, under which rule set."""
    _session_or_404(sid)
    rec = body.model_dump()
    rec["at"] = now_iso()
    store.update(sid, badges=rec)
    return {"ok": True, "badges": rec}


# -- gallery: other people's approaches, never a ranking of children ----------
@api.get("/gallery/task/{task_id}")
def gallery_for_task(task_id: str, exclude: str = "", k: int = 3):
    """Approaches to this task that differ most from the viewer's.

    Only sessions whose frozen condition carries `share_consent` are eligible —
    showing one child's drawing to another is publication, and consent for it
    is a separate box on the form.
    """
    viewer = None
    if exclude:
        try:
            viewer = store.load(exclude)
        except KeyError:
            viewer = None
    return gallery_mod.diverse_examples(task_id, exclude_session=exclude,
                                        k=max(1, min(6, k)), viewer_meta=viewer)


def _display_name(meta: Dict[str, Any]) -> str:
    """墙上写谁画的（用户 2026-10-05：显示 ID 和题目）：账号名 > 研究代号 > 「小画家」。设备 id 不露。"""
    p = meta.get("participant") or {}
    if not isinstance(p, dict):
        return str(p or "") or "小画家"
    acc = accounts.load(p.get("account_id") or "") if p.get("account_id") else None
    return (acc or {}).get("name") or p.get("participant_id") or "小画家"


@api.get("/gallery/featured")
def gallery_featured(task_id: str = "", k: int = 8, request: Request = None):
    """Work that was picked **and** that the child then agreed to show."""
    out = gallery_mod.featured_examples(task_id, k=max(1, min(24, k)))
    lang = i18n.pick_lang(request) if request is not None else "zh"
    for c in out.get("examples", []):
        try:
            meta = store.load(c["session_id"])
        except KeyError:
            continue
        c["name"] = _display_name(meta)
        c["title"] = i18n.quest_for(QUESTS_BY_ID.get(meta.get("quest_id")) or {}, lang).get("title") or meta.get("quest_id")
    return out


@api.post("/gallery/curate")
def gallery_curate(body: Curate, request: Request):
    _require_admin(request)
    """今天挂哪几张。一天跑一次（cron → `tools/curate.py`）。

    这里只是**提议**，和老师 pin 走同一条路：每一张都要等本人下次打开 app
    时自己答应，才会挂出来。挑的规则在 `gallery.curate` —— 轮换 + 差异，
    不是排名，理由见那儿的注释。重复跑是安全的：已经提过的不会再提一次。
    """
    picks = gallery_mod.curate(k=body.k, since=body.since,
                               cooldown_days=body.cooldown_days)
    out = []
    for p in picks:
        rec = store.propose_featured(p["session_id"], by=gallery_mod.CURATOR_ID, note=p["why"])
        if rec.get("state") == "pending":
            out.append({"session_id": p["session_id"], "task_id": p["task_id"], "why": p["why"]})
    log.info("curated %d session(s) for the wall", len(out))
    return {"proposed": out, "count": len(out), "by": gallery_mod.CURATOR_ID}


@api.get("/achievements")
def achievements():
    """How rare each badge is across everyone — collection, not comparison."""
    return gallery_mod.achievement_stats()


@api.get("/sessions/{sid}/personalization")
def get_personalization(sid: str):
    """Exactly what the system knew and decided before this child drew."""
    _session_or_404(sid)
    rec = store.personalization(sid)
    if rec is None:
        raise HTTPException(404, "no personalization recorded for this session")
    return rec


# -- participants: behavioural history → user representation ------------------
@api.get("/participants/{pid}/history")
def participant_history(pid: str, request: Request, anon_id: str = "", account_id: str = "", before: str = ""):
    _check_owner(request, account_id)
    """A participant's finished tasks, compacted — the input to a representation."""
    sc = _scope(account_id)
    metas = history_mod.sessions_for(pid, anon_id, account_id=sc["account_id"],
                                     windows=sc["device_windows"], before=before)
    return {"participant_id": pid, "anon_id": anon_id, "n_tasks": len(metas),
            "tasks": [history_mod.task_record(m) for m in metas]}


@api.get("/participants/{pid}/protocol")
def participant_protocol(pid: str, request: Request, anon_id: str = ""):
    _require_admin(request)
    """Planned order vs what actually happened.

    Task order is a confound, so it is checked rather than assumed: a run that
    drifted from its plan (a skipped task, a repeat, a different form) shows up
    here instead of quietly entering the analysis.
    """
    roster = study_mod.roster_entry(pid)
    planned = list(roster.get("planned_order") or [])
    done = history_mod.sessions_for(pid, anon_id)
    actual = [m.get("quest_id") for m in done]
    return {
        "participant_id": pid, "protocol_id": roster.get("protocol_id", ""),
        "planned_order": planned, "actual_order": actual,
        "completed": len(actual), "planned": len(planned),
        "followed_plan": actual == planned[:len(actual)],
        "missing": [t for t in planned if t not in actual],
        "unplanned": [t for t in actual if planned and t not in planned],
        "repeats": sorted({t for t in actual if actual.count(t) > 1}),
    }


@api.get("/participants/{pid}/growth")
def participant_growth(pid: str, request: Request, anon_id: str = "", account_id: str = ""):
    _check_owner(request, account_id)
    """The nine attributes, in two layers: practice (real today) and evaluation
    (asleep until a backend can actually judge that dimension)."""
    sc = _scope(account_id)
    return history_mod.growth(pid, anon_id, account_id=sc["account_id"], windows=sc["device_windows"])


@api.get("/participants/{pid}/representation")
def participant_representation(pid: str, request: Request, anon_id: str = "", account_id: str = "", before: str = ""):
    _check_owner(request, account_id)
    """Rebuilt from the logs on every call — never a stored summary.

    `before` (ISO timestamp) reproduces the input a past decision had.
    """
    sc = _scope(account_id)
    return history_mod.build(pid, anon_id, account_id=sc["account_id"],
                             windows=sc["device_windows"], before=before)


@api.post("/sessions/{sid}/qc")
def rerun_qc(sid: str, request: Request):
    _require_admin(request)
    _session_or_404(sid)
    return _run_qc(sid)


# 同一套接口，两个前缀。`/api/v1` 是正式的名字（网页版和 app 都调它）；
# `/api` 是当前版本的别名。将来真要改契约就再挂一个 `/api/v2`，v1 原样留着。
app.include_router(api, prefix="/api/v1")
app.include_router(api, prefix="/api", generate_unique_id_function=lambda r: "alias_" + r.name)
