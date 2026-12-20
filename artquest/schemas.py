"""Pydantic request/response models."""
from typing import Any, Dict, List, Literal, Optional, Union

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator

from .scoring.base import DIM_KEYS, SCALE_MAX


class Intent(BaseModel):
    emotion: str = Field(..., description="画前情绪")
    text: str = Field("", description="一句话创作意图")


class Participant(BaseModel):
    """Three ids, all anonymous: a device-local one, an account, a researcher code."""
    anon_id: str = Field("", description="设备本地生成的匿名 id，日常也能跨任务对齐")
    participant_id: str = Field("", description="研究员分配的代号，如 P007（不要用真名）")
    # 注册过就有；它跟着**人**走，换台设备仍是同一个孩子（见 accounts.py）
    account_id: str = Field("", max_length=64, description="账号 id（孩子自己注册的，不含真名）")
    label: str = ""
    # 孩子给创作伙伴起的名字。存下来是因为「有没有给它起名」本身就是投入程度的信号
    buddy_name: str = Field("", max_length=16, description="孩子给创作伙伴起的名字")
    # 注册时填的年龄（可不填）。它决定推荐简单版还是完整版，分析时是协变量
    age: Optional[int] = Field(None, ge=3, le=99, description="注册时填的年龄，可为空")


class Device(BaseModel):
    ua: str = ""
    platform: str = ""
    screen: List[int] = []
    viewport: List[int] = []
    dpr: float = 1.0
    pointer_types: List[str] = []
    timezone: str = ""
    language: str = ""
    # 哪个壳发来的：网页版空着；iOS app 记 {platform, version}。Pencil 的压感、
    # 采样率都跟壳有关，分析时它是协变量而不是噪声。
    app: Dict[str, Any] = {}


class Canvas(BaseModel):
    """Canvas geometry, required to replay strokes faithfully."""
    width: int = 0
    height: int = 0
    css_width: float = 0
    css_height: float = 0
    # 日常版 / 专业版，和画这张画的引擎（专业版是 "paint/1"）。重放要按引擎来。
    edition: str = ""
    engine: str = ""


class StudyContext(BaseModel):
    active: bool = False
    study_id: str = ""
    protocol_id: str = ""
    group: str = ""
    order_index: Optional[int] = None
    sequence_id: str = ""


class TaskOptions(BaseModel):
    """地图渲染完报一次：我是谁、从哪个入口、我摆了哪几道。服务端按同一套规则再算一遍（影子），
    记下候选 / 排位 / 对照，返回 decision_id + offer_id，建 session 时带回来。不改孩子看到的任何东西。"""
    participant: Participant = Participant()
    study: StudyContext = StudyContext()
    entrypoint: str = "map"                 # map | protocol | growth
    age: Optional[int] = None
    age_source: str = ""
    first_visit: bool = True
    dim: str = ""                           # growth 入口：练哪一维
    sequence: List[str] = []                # protocol 入口：客户端手里的那条序列
    seq_index: int = 0
    client_offered: List[str] = []          # 客户端实际摆出来的卡的 key，按顺序（题 id 或家族 id）
    client_done: List[str] = []             # 客户端以为做完了的（对照用，不当权威）
    skipped: List[str] = []                 # 首访列表上孩子叉掉的题（只在浏览器里，只能客户端报）；规则把它们排到队尾
    client_new: List[str] = []              # 打了 NEW 的（seen_tasks 只在浏览器里，只能客户端报）
    app_version: str = ""


class IssueTickets(BaseModel):
    """联网时一次领几张票，留着离线用。

    票上带的是**服务端这一刻算出来的条件**，孩子离线画的时候跑的就是它。
    `quest_ids` 给了就一张票绑一个任务（protocol 模式按 planned_order 发），
    不给就是任务无关的票，花的时候才填任务。
    """
    n: int = 3
    participant: Participant = Participant()
    study: StudyContext = StudyContext()
    quest_ids: List[str] = []


class CreateSession(BaseModel):
    quest_id: str = ""
    task_id: str = ""  # research-facing alias for quest_id
    # 花掉一张预发的票。离线时客户端是先画后发的，这一条就是它当时用的那张票；
    # 空的话服务端当场生成一个 id，和以前一样。
    session_id: str = ""
    intent: Intent
    participant: Union[Participant, str] = Participant()
    condition: Dict[str, Any] = {}
    device: Device = Device()
    canvas: Canvas = Canvas()
    study: StudyContext = StudyContext()
    # 首访任务库（2026-10-12）：这道题是怎么被路由到的——age / age_source(account|asked) / band / first_visit / bank。
    # 年龄是入口路由不是能力分数；记下来是为了分析时分得开「按年龄段」和「按任务」。M 族的 session 这里是空的。
    routing: Dict[str, Any] = {}
    # 选题是怎么来的（2026-10-14，agent 级数据 PR 3）：entrypoint（map/protocol/growth）、choice_source（child_click /
    # protocol / recommend_for）、decision_id + offer_id（服务端影子决策，有就带）、client_offered（客户端实际摆了哪些）、offline。
    # 影子阶段客户端仍是权威；服务端只核对、记录，不改题。
    selection: Dict[str, Any] = {}

    def task(self) -> str:
        return self.quest_id or self.task_id

    def participant_dict(self) -> Dict[str, Any]:
        if isinstance(self.participant, str):  # legacy free-text field
            return {"anon_id": "", "participant_id": "", "label": self.participant}
        return self.participant.model_dump()


class DrawEvent(BaseModel):
    """One line of the append-only operation log."""
    seq: Optional[int] = None
    t_ms: int = 0
    type: str
    payload: Optional[Dict[str, Any]] = None
    detail: Optional[Dict[str, Any]] = None  # accepted from older clients

    def record(self) -> Dict[str, Any]:
        return {"seq": self.seq, "t_ms": self.t_ms, "type": self.type,
                "payload": self.payload if self.payload is not None else self.detail}


class Stroke(BaseModel):
    """One stroke with its sampled points — the core process datum.

        geometry + time + tool state, and nothing else

    `points` are `[x, y, dt_ms, pressure, tiltX, tiltY]` in canvas pixel space,
    `dt_ms` counted from `t0_ms`; absolute time is `times.started_at + t0_ms + dt`,
    so there is one clock and no record carries a second one. Anything derivable
    is left out: the stroke ends at `t0_ms + points[-1][2]`, and speed, length
    and hesitation belong to offline analysis.

    `pressure`/`tilt` are `null` when the pointer does not measure them, and the
    two `*_supported` flags say *why* — no sensor, as against a sensor that read
    nothing.

    A pen or a finger adds two more slots, `[…, twist, contact]` (a mouse stops
    at six). `twist` is the pen's barrel rotation in degrees. `contact` is the
    long axis of a finger's contact patch in CSS pixels: a finger has no force
    sensor, a harder press makes a bigger patch, and that proxy lives in its
    own slot so it can never be read as pressure. `twist_supported` /
    `contact_supported` say whether the stroke actually carried a reading. Zoom and pan never enter the coordinates (they are a view
    transform, so a stroke drawn at 4x lands where a 1x one would and replay
    stays exact); `zoom` records what the child could see while drawing it,
    which is a different question and not recoverable from the numbers.

    `t_start_ms` / `pointer_type` / `erase` are the pre-schema-3 spellings and
    still accepted, so a client that has not reloaded keeps working.
    """
    model_config = {"populate_by_name": True}

    seq: int
    stroke_id: str = ""
    phase: Literal["before", "after"] = "before"
    op: Literal["draw", "erase"] = "draw"
    t0_ms: int = Field(0, validation_alias=AliasChoices("t0_ms", "t_start_ms"))
    tool: str = ""
    color: str = ""
    size: float = 0
    opacity: float = 1.0
    pointer: str = Field("", validation_alias=AliasChoices("pointer", "pointer_type"))
    pressure_supported: bool = False
    tilt_supported: bool = False
    twist_supported: bool = False
    contact_supported: bool = False
    # 专业版：这一笔画在哪个图层、随机种子（纸纹起点、每根笔毛）、哪一版引擎。
    # 有了这三样，同一份引擎代码能把这一笔逐像素重画出来。
    layer: str = ""
    seed: int = 0
    engine: str = ""
    # 专业版的自定义笔刷：{name, base, p:{参数: 数}}。引擎按它重算这支笔（paint.js 的 brushFrom），所以每一笔自己带着。
    brush: Optional[Dict[str, Any]] = None
    # 专业版真笔的力度曲线（0–1，见 paint.js beginStroke）：引擎按它把记下来的力度再算一遍，所以每一笔自己带着。points 里的力度永远是原始读数。
    pcurve: Optional[float] = None
    zoom: float = 1.0
    # `None` in a slot means the device does not measure that channel — a mouse
    # reports a constant 0.5 pressure, which is not a reading
    points: List[List[Optional[float]]] = []

    @model_validator(mode="before")
    @classmethod
    def _fold_erase(cls, data):
        """`erase: true` was how an eraser stroke used to be spelled."""
        if isinstance(data, dict) and "op" not in data and data.get("erase"):
            data = dict(data, op="erase")
        return data


    @field_validator("pcurve")
    @classmethod
    def _tidy_pcurve(cls, v):
        try:
            return None if v is None else min(1.0, max(0.0, round(float(v), 2))) or None
        except (TypeError, ValueError):
            return None

    @field_validator("brush")
    @classmethod
    def _tidy_brush(cls, v):
        """只留认识的形状：名字、从哪支笔改、一小张「参数 → 数」的表（纸纹是个名字）。范围由引擎自己夹。"""
        if not isinstance(v, dict):
            return None
        p = {}
        for k, x in list((v.get("p") or {}).items())[:24] if isinstance(v.get("p"), dict) else []:
            if k == "grain" and isinstance(x, str):
                p[k] = x[:12]
            elif isinstance(x, (int, float)) and not isinstance(x, bool) and x == x and abs(x) < 1e6:
                p[str(k)[:16]] = float(x)
        return {"name": str(v.get("name") or "")[:40], "base": str(v.get("base") or "")[:20], "p": p}


class LogBatch(BaseModel):
    """A buffered batch from the client; safe to re-send after a lost connection."""
    events: List[DrawEvent] = []
    strokes: List[Stroke] = []
    pending: int = Field(0, description="records still queued locally on the client")


class AssistIn(BaseModel):
    """孩子画到一半，点开那扇模糊的窗。

    `image` 是**点击那一刻**的画布——不带它，陪伴只能说空话；定时上传又太贵，
    所以只在他主动点的时候截这一次。`nth` 是这次创作里的第几次点开，
    引擎靠它轮换，不至于连着两下说同一句。
    """
    image: str = Field(..., description="canvas dataURL (image/png;base64)")
    elapsed_ms: int = 0
    nth: int = 1
    events: List[DrawEvent] = []
    # 2026-10-14（agent 级数据 PR 2）：点击有自己的 id（nth 照旧）；客户端当时可见的笔画数——
    # 笔画走另一条队列、可能还没到服务器，所以服务器那头的计数一定落后，两个都记。
    click_id: str = ""
    n_strokes: Optional[int] = None
    phase: str = ""


class AssistClick(BaseModel):
    """没调模型的那一次点击：冷却期内再点（看到的还是上一句，`source_call_id` 指向它）、
    或者离线点了（什么都没看到）。画面照样存——「这条建议显示时画布什么样」和
    「生成这条建议时画布什么样」是两张不同的图，不能混。离线时走发件箱，`deferred=True`。"""
    image: str = Field(..., description="canvas dataURL (image/png;base64)")
    click_id: str
    nth: int = 1
    elapsed_ms: int = 0
    n_strokes: Optional[int] = None
    phase: str = ""
    cached: bool = True
    offline: bool = False
    deferred: bool = False
    source_call_id: Optional[str] = None
    events: List[DrawEvent] = []


class Snapshot(BaseModel):
    image: str = Field(..., description="canvas dataURL (image/png;base64)")
    elapsed_ms: int
    events: List[DrawEvent] = []


class Submit(BaseModel):
    image: str
    elapsed_ms: int
    phase: Literal["before", "after"]
    events: List[DrawEvent] = []
    strokes: List[Stroke] = []
    pending: int = 0
    # 离线时存下、网回来补交的：照常打分，但不生成反馈、不进修改环节，直接结束（孩子早不在画板前了）
    deferred: bool = False


class Finalize(BaseModel):
    """Finish the session without a revision (after == before)."""
    elapsed_ms: int
    events: List[DrawEvent] = []
    strokes: List[Stroke] = []
    pending: int = 0


# What a child can pick as "the hardest part". A fixed set makes the answer
# comparable across tasks and children; free text stays available beside it,
# because a closed list that fits nobody is worse than no answer.
HARDEST_PARTS = [
    ("idea", "不知道画什么"),
    ("shape", "形状不容易画准"),
    ("proportion", "大小和比例"),
    ("color", "颜色"),
    ("layout", "不知道怎样安排画面"),
    ("line", "线条"),
    ("time", "时间不够"),
    ("none", "没有特别难的地方"),
    ("other", "其他"),
]
HARDEST_PART_KEYS = [k for k, _ in HARDEST_PARTS]
# 给孩子看的那份：六个 + 「其他」，「没有特别难的」放第一——它是最常见的答案，
# 也是最不该让孩子在一堆「难」里找的答案。「线条」「时间不够」不再摆出来
# （倒计时已经不显示了），但旧数据里的 key 照旧合法，见上面那张全表。
HARDEST_PARTS_SHOWN = [
    ("none", "没有特别难的地方"),
    ("idea", "不知道画什么"),
    ("shape", "形状不容易画准"),
    ("proportion", "大小和比例"),
    ("color", "颜色"),
    ("layout", "不知道怎样安排画面"),
    ("other", "其他"),
]


class EarnedBadges(BaseModel):
    """What the client's badge rules lit for this session.

    Stored with the rule-set `version` they were earned under: tightening a rule
    later must not retroactively take a badge off a child who already had it.
    """
    earned: List[str] = []
    offered: List[str] = []
    version: str = ""


class Abandon(BaseModel):
    """Backing out of a task before submitting it."""
    elapsed_ms: int = 0
    reason: Literal["wrong_task", "restart", "other"] = "wrong_task"
    events: List[DrawEvent] = []
    strokes: List[Stroke] = []
    pending: int = 0


class Opinion(BaseModel):
    """课后问卷（post_use.py 的 Post-use Structured Questionnaire）。存成一条记录，和账号 / 设备对上。

    answers 的值按题型不同：同意度 1–5 或 "na"、单选是选项字母、多选是字母列表、开放题是字符串。
    合法性在 post_use.clean 里查，不在这里。
    """
    answers: Dict[str, Any] = Field({}, description="{题目 id: 答案}")
    instrument: str = Field("", description="界面当时用的题目版本；空 = 旧版五道开放题")
    age: Optional[int] = Field(None, ge=3, le=99, description="没登录（或账号没填）时问卷里问的年龄；登录着以账号为准")
    fill_ms: int = Field(0, ge=0, description="从打开问卷到交上去的毫秒数")
    account_id: str = ""
    anon_id: str = ""
    participant_id: str = ""
    lang: str = "zh"


class Questionnaire(BaseModel):
    """Light self-report: a little ground truth for the behavioural data.

    Two or three questions, at the end, never mid-task.
    """
    difficulty: Optional[int] = Field(None, ge=1, le=5)
    confidence: Optional[int] = Field(None, ge=1, le=5)
    enjoyment: Optional[int] = Field(None, ge=1, le=5)
    # the closed answer, comparable across tasks…
    hardest_part_choice: Optional[str] = None
    # …and the child's own words, which is also what older sessions stored here
    hardest_part: str = ""
    free_text: str = ""
    # 首访任务库（first_visit_common_v1）：题目自己的反思问题的回答；三题各可跳过，跳过的列在 skipped 里
    reflection: str = ""
    instrument: str = Field("", description="界面当时用的问卷版本；空 = 原来的三道 1–5 + 哪里最难")
    skipped: List[str] = Field([], description="孩子跳过了哪几题（enjoyment / difficulty / reflection）")
    t_ms: int = Field(0, description="会话计时，保证事件在统一时间线上有精确位置")

    @field_validator("hardest_part_choice")
    @classmethod
    def _known_choice(cls, v):
        if v and v not in HARDEST_PART_KEYS:
            raise ValueError(f"unknown hardest_part: {v!r}")
        return v


# Smaller than this and the numbers are fractions of the canvas, not pixels.
MIN_REGION_PX = 2.0


class TargetRegion(BaseModel):
    """Where on the canvas a piece of feedback points.

    In **canvas pixel space** — the same coordinates strokes are logged in — so
    "did the child then work where the feedback pointed?" is a number the
    analysis can compute, not a reading exercise. A free-form dict here would
    let a future teacher tool put anything in the field and quietly break that.

    coords: rect `[x, y, w, h]` · point `[x, y, radius]` · poly `[x1, y1, x2, y2, …]`
    """
    shape: Literal["rect", "point", "poly"] = "rect"
    coords: List[float]
    label: str = ""
    space: Literal["canvas"] = "canvas"

    @field_validator("coords")
    @classmethod
    def _shape_fits(cls, v, info):
        shape = (info.data or {}).get("shape", "rect")
        need = {"rect": 4, "point": 3}
        if shape in need and len(v) != need[shape]:
            raise ValueError(f"{shape} needs {need[shape]} coords, got {len(v)}")
        if shape == "poly" and (len(v) < 6 or len(v) % 2):
            raise ValueError("poly needs an even number of coords, at least 3 points")
        # A sub-pixel region is not a small region, it is fractional coordinates
        # that were never converted — the one mistake this field invites, and one
        # that would otherwise silently produce a region no stroke can fall in.
        if shape == "rect" and (v[2] < MIN_REGION_PX or v[3] < MIN_REGION_PX):
            raise ValueError(f"rect is {v[2]}x{v[3]}; regions are in canvas pixels, "
                             f"at least {MIN_REGION_PX}px a side (fractions of the canvas are not accepted)")
        if shape == "point" and v[2] < MIN_REGION_PX:
            raise ValueError(f"point radius {v[2]} is below {MIN_REGION_PX}px; regions are in canvas pixels")
        return v


class FeedbackIn(BaseModel):
    """A feedback entry — teacher, the child's own, or a model's.

    `trigger` / `model` / `prompt_version` are carried even when no AI is
    running, so a later model-generated intervention drops into the same rows:
    which event caused it, which model wrote it, and under which prompt.
    """
    source: Literal["teacher", "self", "ai"] = "teacher"
    feedback_type: str = "text"
    text: str
    t_ms: int = 0
    phase: Literal["before", "after"] = "before"
    target_region: Optional[TargetRegion] = None
    trigger: str = Field("", description="什么引发了这条反馈：submit / teacher / auto / …")
    model: str = Field("", description="生成它的模型（人写的留空）")
    prompt_version: str = Field("", description="生成它所用 prompt 的版本")


PROCESS_LABELS = ("planning", "exploration", "revision", "organization", "turning_point")


class Annotation(BaseModel):
    """An expert marking a *span* of the replay, never a single stroke.

    Stroke-by-stroke labelling is unaffordable and unreliable; what a rater can
    actually see in a replay is a stretch of behaviour, so the unit is a span on
    the same `t_ms` timeline everything else uses.
    """
    rater_id: str = Field("", description="伪匿名标注者编号，不要用真名")
    label: Literal[PROCESS_LABELS] = "planning"
    t_start_ms: int = Field(0, ge=0)
    t_end_ms: int = Field(0, ge=0)
    confidence: Optional[int] = Field(None, ge=1, le=5)
    note: str = ""

    @field_validator("t_end_ms")
    @classmethod
    def _ordered(cls, v, info):
        start = (info.data or {}).get("t_start_ms", 0)
        if v < start:
            raise ValueError("t_end_ms must not precede t_start_ms")
        return v


class FeaturedAnswer(BaseModel):
    """孩子对「你的画被选为优秀作品」的答复。

    被挑中不等于被展出：`share_consent` 管的是「这幅画可不可以被别人看见」，
    这里管的是**这一张**要不要挂出去，由本人说了算，而且随时可以改回来。
    """
    accept: bool


class Curate(BaseModel):
    """每天挑一批挂出来。挑完只是提议，等本人答应——没有一个参数是关于「好坏」的。"""
    k: int = Field(6, ge=1, le=24, description="这一轮最多提议几张")
    since: str = Field("", description="只考虑这个 ISO 时间之后完成的作品；空=全部还没被挑过的")
    cooldown_days: int = Field(7, ge=0, le=365,
                               description="同一个孩子隔多少天才会再被挑一次")


class Rating(BaseModel):
    """Someone other than the child rating the artwork.

    Append-only and carrying a `rater_id`, so two teachers rating the same
    session is the normal case rather than an overwrite — inter-rater agreement
    is something a dataset has to be able to report.
    """
    source: Literal["teacher", "expert", "peer"] = "teacher"
    rater_id: str = Field("", description="伪匿名评分者编号，不要用真名")
    phase: Literal["before", "after"] = "after"
    overall: Optional[int] = Field(None, ge=1, le=SCALE_MAX)
    dims: Dict[str, int] = Field({}, description="可选的 9 维打分，与模型同一量表")
    note: str = ""
    t_ms: int = 0
    featured: bool = Field(False, description="老师选它给大家看——人的决定，不是排名函数")

    @field_validator("dims")
    @classmethod
    def _known_dims(cls, v):
        bad = sorted(set(v) - set(DIM_KEYS))
        if bad:
            raise ValueError(f"unknown dimensions: {bad}")
        out_of_range = {k: s for k, s in v.items() if not 1 <= s <= SCALE_MAX}
        if out_of_range:
            raise ValueError(f"scores must be 1–{SCALE_MAX}: {out_of_range}")
        return v


class TeacherPoolUpdate(BaseModel):
    """研究员改：每件作品要几份老师评分。"""
    ratings_per_work: int = Field(..., ge=1, le=20)


MARK_KINDS = ("arrow", "circle", "free")
MARKS_MAX_PER_IMAGE = 40
MARK_MAX_POINTS = 200


class TeacherGrade(BaseModel):
    """老师给一次创作打分：最终图九维 + 评语；过程图各一句短评。

    存成一条 Rating（source=teacher, rater_id=老师账号），所以两位老师评同一张是正常情况，
    评分者一致性算得出来。`image_notes` 和 `image_marks` 的键都是图片的 key
    （"before" 或 "checkpoints/xxx.png"）。

    `image_marks` 是老师在图上画的标记（箭头/圈/随手画的线），坐标**按图片归一化到 0–1**，
    所以换个屏幕、换个缩放都落在同一处，也能直接和笔触坐标对上。标记只进老师的这条
    rating，不碰孩子的画面文件，孩子那一侧永远看不到。
    """
    dims: Dict[str, int] = Field({}, description="九维打分，与模型同一量表 1–5")
    comment: str = Field("", max_length=2000, description="最终图的评语")
    image_notes: Dict[str, str] = Field({}, description="过程图的短评：{图片 key: 一句话}")
    image_marks: Dict[str, List[Dict[str, Any]]] = Field(
        {}, description="图上的标记：{图片 key: [{t: arrow|circle|free, p: [[x,y]…]}]}，坐标 0–1")
    t_ms: int = 0

    @field_validator("dims")
    @classmethod
    def _known_dims(cls, v):
        bad = sorted(set(v) - set(DIM_KEYS))
        if bad:
            raise ValueError(f"unknown dimensions: {bad}")
        out_of_range = {k: s for k, s in v.items() if not 1 <= s <= SCALE_MAX}
        if out_of_range:
            raise ValueError(f"scores must be 1–{SCALE_MAX}: {out_of_range}")
        return v

    @field_validator("image_notes")
    @classmethod
    def _short_notes(cls, v):
        return {k: (t or "").strip()[:300] for k, t in v.items() if k and (t or "").strip()}

    @field_validator("image_marks")
    @classmethod
    def _clean_marks(cls, v):
        """只收认识的形状，坐标夹进 0–1 并限量——这是从浏览器直接来的，别让它无限长。

        箭头和圈各吃两个点（起止 / 对角），随手画的线可以多，但封顶 MARK_MAX_POINTS；
        超出的点按比例抽稀而不是截断，形状还在，只是糙一点。
        """
        out = {}
        for key, marks in (v or {}).items():
            if not key or not isinstance(marks, list):
                continue
            kept = []
            for m in marks[:MARKS_MAX_PER_IMAGE]:
                if not isinstance(m, dict):
                    continue
                kind = m.get("t")
                if kind not in MARK_KINDS:
                    continue
                pts = [q for q in (m.get("p") or []) if isinstance(q, (list, tuple)) and len(q) == 2]
                pts = [[round(min(1.0, max(0.0, float(x))), 4), round(min(1.0, max(0.0, float(y))), 4)]
                       for x, y in pts]
                if kind in ("arrow", "circle"):
                    pts = pts[:2]
                elif len(pts) > MARK_MAX_POINTS:
                    step = len(pts) / MARK_MAX_POINTS
                    pts = [pts[int(i * step)] for i in range(MARK_MAX_POINTS)]
                if len(pts) < 2:
                    continue
                kept.append({"t": kind, "p": pts})
            if kept:
                out[key] = kept
        return out


class StudyAssign(BaseModel):
    participant_id: str = ""
    anon_id: str = ""
    group: str = ""


# -- 账号：让画跟着人走，不是跟着一台设备（见 accounts.py） ------------------
class Register(BaseModel):
    """注册要的全部东西：一个自己起的名字，四位数字暗号。没有邮箱、没有真名。"""
    name: str = Field(..., max_length=32, description="孩子自己起的名字（不是真名）")
    pin: str = Field(..., max_length=8, description="四位数字暗号")
    anon_id: str = Field("", description="当前这台设备的代号")
    buddy_name: str = Field("", max_length=16, description="伙伴的名字，跟着账号走")
    age: Optional[int] = Field(None, ge=3, le=99, description="几岁。学生必填（老师不填），成年初学者也用这个 app，所以上限只是防手滑的 99；首访任务库按它路由年龄段；分析时的主协变量")
    # 老师和学生用同一张注册表，多一个开关。老师要邀请码（服务器 ARTQUEST_TEACHER_CODE），
    # 不然谁都能注册成老师、看到全部孩子的画。
    role: Literal["student", "teacher"] = "student"
    teacher_code: str = Field("", max_length=64)


class Login(BaseModel):
    name: str = Field(..., max_length=32)
    pin: str = Field(..., max_length=8)
    anon_id: str = Field("", description="当前这台设备的代号")


class ResetPin(BaseModel):
    """忘了暗号：名字 + 新的四位数字。凭证是「这台设备登录过」或研究员令牌，见 accounts.reset_pin。"""
    name: str = Field(..., max_length=32)
    pin: str = Field(..., max_length=8, description="新的四位数字暗号")
    anon_id: str = Field("", description="当前这台设备的代号")


class TokenOnly(BaseModel):
    token: str = Field("", max_length=128)


class ClaimDevice(TokenOnly):
    """把这台设备上以前画的、还没有归属的画收进自己名下。要孩子自己点。"""
    anon_id: str = Field("", description="当前这台设备的代号")


class ProfileUpdate(TokenOnly):
    buddy_name: str = Field("", max_length=16)
    age: Optional[int] = Field(None, ge=3, le=99, description="改年龄；不传就不动")


class ClassCreate(BaseModel):
    """老师建一个班。`lesson_ids` 空着 = 所有内置的课。"""
    name: str
    lesson_ids: List[str] = []


class ClassJoin(BaseModel):
    """学生凭班级码进班。登录着按账号记，没登录按设备记。"""
    anon_id: str = ""
    name: str = ""


class ClassLessons(BaseModel):
    """这个班上哪几节课（样板课和这位老师自己的课）。"""
    lesson_ids: List[str] = []


class LessonNew(BaseModel):
    """老师开一节新课。`copy_of` 给了就是把那节课复制一份来改。"""
    copy_of: str = ""
