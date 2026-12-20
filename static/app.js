/* ArtQuest Stage 1 front-end: quest → intent → draw → feedback → revise → done. */
(() => {
  const $ = (s) => document.querySelector(s);

  // ---------- 这份代码跑在哪儿 ----------
  // 同一套界面有两个壳：浏览器（网页版，API 同源）和 iOS app（外壳打在 app 包里，
  // 从 artquest://app 载入，API 在别的源上）。iOS 壳在页面开始之前注入
  // `window.ArtQuestNative = { server, token, version, platform }`，这里据此拼地址。
  // 没有它就是网页版，所有地址相对于当前源——这一行改动之外，网页版一个字节没变。
  const NATIVE = window.ArtQuestNative || null;
  const ORIGIN = (NATIVE && NATIVE.server) ? String(NATIVE.server).replace(/\/+$/, "") : "";
  const API = `${ORIGIN}/api/v1`;          // 接口从 1.0 起就有版本号，见 main.py 末尾
  const FILES = `${ORIGIN}/files`;
  /** 服务器回的图片地址是相对根的（files 开头），网页版直接用，app 里要接上服务器。 */
  const fileUrl = (p) => (p && p[0] === "/" && ORIGIN) ? ORIGIN + p : p;
  /** 和原生壳说话（只在 app 里有效；网页版里是空操作）。 */
  const native = (type, payload) => {
    try { window.webkit.messageHandlers.artquest.postMessage(Object.assign({ type }, payload || {})); }
    catch (e) { /* 不在 app 里 */ }
  };

  // 界面语言（i18n.js 定的）。维度名这类服务器同时给了 zh/en 的，直接按它挑；
  // 其余中文文案由 i18n.js 在 DOM 上换，这里不用管。
  const LANG = (window.I18N || {}).lang || "zh";
  const T = s => (window.I18N ? window.I18N.t(s) : s);
  const dimName = d => (LANG === "en" && d && d.en) ? d.en : ((d || {}).zh || "");
  // 「我的」页上「模型」那一行（在明面上，不在「这台设备」的折叠里）。key 过期是静默的（兜底给孩子模板），所以这里得说得出来；
  // 用平常话，不标色：正常 / 钥匙到期了 / 暂时连不上，后面跟「（10-13 起）」回答「坏了多久了」。
  function modelLine(cfg) {
    const llm = cfg.llm || {}, h = llm.health || {};
    const fill = (str, v) => T(str).replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));   // T() 只查表，不填空
    if (!cfg.claude_available || !llm.model) return fill("{a} · {b}（本地）", { a: cfg.scorer, b: cfg.feedback });
    const word = { ok: "正常", key_expired: "钥匙到期了", unreachable: "暂时连不上" }[h.state] || "还没试过";
    let since = "";
    if (h.since && h.state !== "untested") {
      const d = new Date(h.since);
      if (!isNaN(d)) since = fill("（{d} 起）", { d: `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` });
    }
    return `${llm.model} · ${T(word)}${since}`;
  }
  // 玫瑰图上九个标签挤在一圈里，英文全名放不下：用一个词
  // 扇形图上的标签就用正式名（英文是 KidsArtBench 的九个维度名，用户 2026-10-05：别用 Shape/Ideas 这种小名）。
  // 两个词的名字在图上拆成两行，由 roseLabel() 排。
  const dimShort = d => dimName(d);
  const LIST_SEP = LANG === "en" ? ", " : "、";
  // alert / confirm 不经过 DOM，i18n.js 的观察者看不见它们：这里包一层再交给系统
  // （iOS 壳把 window.alert 接到了 UIAlertController，包一层不影响）
  const alert = s => window.alert(T(s));
  const confirm = s => window.confirm(T(s));
  const api = async (path, opts = {}) => {
    const headers = { "Content-Type": "application/json", "Accept-Language": LANG };
    // 登录着就带上令牌。走请求头不走查询串——URL 会原样进服务器的 access log。
    const tok = savedToken(); if (tok) headers.Authorization = `Bearer ${tok}`;
    const r = await fetch(path, { headers, ...opts });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
  };

  /** 大请求体（交画带着整张图）压了再传，见 log.js 的 packed。 */
  const apiPacked = async (path, obj) => {
    const tok = savedToken(), extra = { "Accept-Language": LANG };
    if (tok) extra.Authorization = `Bearer ${tok}`;
    const text = JSON.stringify(obj);
    const req = window.ArtLog && ArtLog.packed ? await ArtLog.packed(text, extra) : { body: text, headers: Object.assign({ "Content-Type": "application/json" }, extra) };
    const r = await fetch(path, { method: "POST", headers: req.headers, body: req.body });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
  };

  /** 交画：连接中途断了就自己再传，最多三次（2026-12-20）。
   *  真机上看到的是第一次上传传到一半连接被掐（跨境的慢线路上尤其常见），紧接着再点一次就成——那就别让人自己点。
   *  只在**连接层**出错时重试（fetch 抛 TypeError）；服务器明确拒绝的（4xx/5xx）照旧报出来。
   *  重试时碰到 409 说明上一次其实交成了、只是回信丢了：把结果从服务器取回来，当作这次的回信。 */
  async function submitImage(phase, payload) {
    const url = `${API}/sessions/${state.sessionId}/submit`;
    for (let i = 0; ; i++) {
      try { return await apiPacked(url, Object.assign({ phase }, payload)); }
      catch (e) {
        if (i > 0 && /^409 /.test(e.message || "")) {
          const s = await api(`${API}/sessions/${state.sessionId}`);
          const rec = phase === "after" ? s.after : s.before;
          if (rec) return { phase, scores: rec.scores, feedback: phase === "before" && s.feedback && s.feedback.text ? s.feedback : null, comparison: s.comparison || null, session: s };
        }
        if (!(e instanceof TypeError) || i >= 2) throw e;
        overlay("网络断了一下，正在重新上传…");
        await new Promise(f => setTimeout(f, 1200 * (i + 1)));
      }
    }
  }

  const state = { cfg: null, quests: [], families: [], allSessions: [], rarity: null, quest: null, emotion: null, sessionId: null, phase: "before", feedback: null,
    startedAt: null, timers: [], before: null, color: "#f79433", buddyTick: 0,
    anonId: "", condition: {}, study: null, seqIdx: 0, lastActivity: 0, idle: false, timeUp: false, pendingFinal: null,
    entered: false, worldColor: "", buddyName: "", account: null, unclaimed: 0,
    mode: "simple" };      // 2026-10-12：只剩简单版，这个字段只是给 deviceInfo 记一笔

  // ---------- research identity & environment ----------
  // Two anonymous ids: one the device keeps by itself (so free play still lines
  // up across tasks) and one a researcher hands out. Neither is a real name.
  const params = new URLSearchParams(location.search);
  function anonId() {
    let id = localStorage.getItem("artquest.anon_id");
    if (!id) {
      id = "anon-" + (crypto.randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(16).slice(2, 14));
      localStorage.setItem("artquest.anon_id", id);
    }
    return id;
  }
  const savedPid = () => localStorage.getItem("artquest.participant_id") || "";
  const setPid = (pid) => pid ? localStorage.setItem("artquest.participant_id", pid) : localStorage.removeItem("artquest.participant_id");
  // 第三个身份：账号。前两个都跟着**设备**走（清一次缓存、换一台 iPad 就没了），
  // 账号跟着人走——孩子自己起的名字 + 四位暗号，在「我的」那一屏里注册。
  // 令牌只是登录态，作品的归属靠 account_id（见后端 accounts.py）。
  // app 里令牌的正本在钥匙串（Keychain）里：删掉重装、清掉网站数据都还在——
  // 「画跟着人走」这句话在手机上就靠它。localStorage 那份只是网页版的家。
  const savedToken = () => {
    if (NATIVE && typeof NATIVE.token === "string") return NATIVE.token;
    try { return localStorage.getItem("artquest.token") || ""; } catch (e) { return ""; }
  };
  const setToken = (t) => {
    t = t || "";
    if (NATIVE) { NATIVE.token = t; native("token", { value: t }); }
    try { t ? localStorage.setItem("artquest.token", t) : localStorage.removeItem("artquest.token"); } catch (e) { /* 无所谓 */ }
  };
  const accountId = () => (state.account || {}).account_id || "";
  // 服务器上可能不止一个孩子。凡是界面里说「我的」的地方，都只问自己那些。
  const whoQuery = () => `anon_id=${encodeURIComponent(state.anonId)}`
    + `&account_id=${encodeURIComponent(accountId())}`
    + `&participant_id=${encodeURIComponent(savedPid())}`;
  const mySessions = () => api(`${API}/sessions?${whoQuery()}`);
  const deviceInfo = () => ({
    ua: navigator.userAgent, platform: navigator.platform || "",
    screen: [screen.width, screen.height], viewport: [innerWidth, innerHeight], dpr: devicePixelRatio || 1,
    pointer_types: [matchMedia("(pointer:fine)").matches ? "fine" : "", matchMedia("(any-pointer:coarse)").matches ? "coarse" : ""].filter(Boolean),
    timezone: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || "", language: navigator.language || "",
    ui_lang: LANG, ui_mode: "simple",
    // 哪个壳：浏览器里是空的；app 里记下平台和 app 版本——Pencil 的压感、采样率
    // 都跟壳有关，分析时它是协变量
    app: NATIVE ? { platform: NATIVE.platform || "ios", version: NATIVE.version || "" } : {},
  });
  const canvasGeom = () => { const r = canvas.getBoundingClientRect();
    return { width: canvas.width, height: canvas.height, css_width: Math.round(r.width), css_height: Math.round(r.height),
      // 专业版的画是另一套引擎画的：重放要按它来，分析时它也是协变量
      edition: state.proNext ? "pro" : "daily", engine: state.proNext ? Paint.ENGINE : "" }; };

  // ---------- 图标 ----------
  // 一套自己的线性图标：粗描边、圆端点、24×24 网格，全部用 currentColor 上色，
  // 所以放进彩色圆章里也好、放进灰色未解锁态里也好，都是同一套形状。
  // 不用 emoji —— emoji 在每个系统上长得都不一样，还带着别人的视觉语言。
  const ICONS = {
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    // 品牌 / 任务
    palette: '<path d="M12 2.8C6.4 2.8 2.4 6.8 2.4 12.2c0 5 3.8 8.8 8.8 8.8 1.6 0 2.6-.9 2.6-2.2 0-.6-.2-1-.6-1.5-.3-.4-.5-.8-.5-1.3 0-1 .8-1.8 1.9-1.8h1.6c3.2 0 5.4-2.2 5.4-5.4 0-3.9-3.7-6-9.6-6Z"/><circle cx="7.2" cy="11.8" r="1.2" fill="currentColor" stroke="none"/><circle cx="10.4" cy="7.8" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="8.8" r="1.2" fill="currentColor" stroke="none"/>',
    backpack: '<path d="M4.2 11.4a5.2 5.2 0 0 1 5.2-5.2h5.2a5.2 5.2 0 0 1 5.2 5.2v6.2a3 3 0 0 1-3 3H7.2a3 3 0 0 1-3-3Z"/><path d="M9 6.2V5a3 3 0 0 1 6 0v1.2"/><path d="M9.2 20.6v-5.4h5.6v5.4"/>',
    think: '<path d="M6.4 4.2h11.2a3.4 3.4 0 0 1 3.4 3.4v4.8a3.4 3.4 0 0 1-3.4 3.4h-5.4l-4.8 3.6v-3.6h-1a3.4 3.4 0 0 1-3.4-3.4V7.6a3.4 3.4 0 0 1 3.4-3.4Z"/><circle cx="8.6" cy="10" r="1.15" fill="currentColor" stroke="none"/><circle cx="12" cy="10" r="1.15" fill="currentColor" stroke="none"/><circle cx="15.4" cy="10" r="1.15" fill="currentColor" stroke="none"/>',
    bulb: '<path d="M12 2.8a6.6 6.6 0 0 0-3.8 12v2.6h7.6v-2.6A6.6 6.6 0 0 0 12 2.8Z"/><path d="M9.6 19.6h4.8"/><path d="M10.6 21.8h2.8"/>',
    sparkle: '<path d="M11.4 2.6c.6 4.4 1.8 6.2 6.2 6.9-4.4.7-5.6 2.5-6.2 6.9-.6-4.4-1.8-6.2-6.2-6.9 4.4-.7 5.6-2.5 6.2-6.9Z" fill="currentColor"/><path d="M18.4 14.6c.3 2.2.9 3.1 3.1 3.5-2.2.4-2.8 1.3-3.1 3.5-.3-2.2-.9-3.1-3.1-3.5 2.2-.4 2.8-1.3 3.1-3.5Z" fill="currentColor"/>',
    trophy: '<path d="M7.4 3.4h9.2v5.8a4.6 4.6 0 0 1-9.2 0Z"/><path d="M7.4 5.2H4.4v1.6a3.8 3.8 0 0 0 3.6 3.8"/><path d="M16.6 5.2h3v1.6a3.8 3.8 0 0 1-3.6 3.8"/><path d="M12 13.8v4"/><rect x="7.8" y="17.8" width="8.4" height="3" rx="1.5"/>',
    // 画画工具（同一支笔转 45°，只有笔尖不一样）
    pencil: '<g transform="rotate(-45 12 12)"><path d="M8.6 6.8a3.4 3.4 0 0 1 6.8 0v5.8H8.6Z"/><path d="M8.6 12.6h6.8L12 20.4Z"/><path d="M8.6 10h6.8"/></g>',
    brush: '<g transform="rotate(-45 12 12)"><rect x="9.4" y="3.4" width="5.2" height="8" rx="2.4"/><path d="M8 11.4h8v2.4a4 4 0 0 1-.6 2.1l-2.2 3.5a1.4 1.4 0 0 1-2.4 0l-2.2-3.5a4 4 0 0 1-.6-2.1Z"/></g>',
    marker: '<g transform="rotate(-45 12 12)"><rect x="7.6" y="3.4" width="8.8" height="8.6" rx="2.6"/><path d="M9.2 12h5.6l-.8 6.4a1.3 1.3 0 0 1-1.3 1.1h-1.4a1.3 1.3 0 0 1-1.3-1.1Z"/></g>',
    // 专业版的笔和图层
    charcoal: '<g transform="rotate(-45 12 12)"><rect x="9" y="3.6" width="6" height="16.8" rx="1.4"/><path d="M9 15.4h6"/></g>',
    ink: '<g transform="rotate(-45 12 12)"><path d="M11 3.4h2v8.2h-2Z"/><path d="M9.6 11.6h4.8c.6 3-.6 5.6-2.4 8.8-1.8-3.2-3-5.8-2.4-8.8Z"/></g>',
    wash: '<path d="M12 3.6c3 3.8 5.4 6.8 5.4 10a5.4 5.4 0 0 1-10.8 0c0-3.2 2.4-6.2 5.4-10Z"/><path d="M9.4 14.2a2.7 2.7 0 0 0 2.2 2.6"/>',
    oil: '<g transform="rotate(-45 12 12)"><rect x="10.4" y="3.2" width="3.2" height="7.6" rx="1.2"/><path d="M8 10.8h8v3H8Z"/><path d="M8 13.8h8v5.6l-2-1.2-2 1.6-2-1.6-2 1.2Z"/></g>',
    layers: '<path d="M12 4 3.6 8.4 12 12.8l8.4-4.4Z"/><path d="m3.6 12.4 8.4 4.4 8.4-4.4"/><path d="m3.6 16.2 8.4 4.4 8.4-4.4"/>',
    eye: '<path d="M2.6 12s3.4-6.2 9.4-6.2 9.4 6.2 9.4 6.2-3.4 6.2-9.4 6.2S2.6 12 2.6 12Z"/><circle cx="12" cy="12" r="2.8"/>',
    eyeOff: '<path d="M2.6 12s3.4-6.2 9.4-6.2 9.4 6.2 9.4 6.2-3.4 6.2-9.4 6.2S2.6 12 2.6 12Z"/><path d="M4.4 4.4l15.2 15.2"/>',
    board: '<rect x="3.4" y="4.4" width="17.2" height="11.6" rx="1.6"/><path d="M8.4 20l1.8-4M15.6 20l-1.8-4M7.4 8.6h5.2M7.4 11.8h8.4"/>',
    eraser: '<g transform="rotate(-30 12 12)"><rect x="3.6" y="8.6" width="16.8" height="7.4" rx="1.6"/><path d="M11.4 8.6V16"/></g>',
    dropper: '<path d="m17.4 3.4 3.2 3.2"/><path d="m15 5.8 3.2 3.2"/><path d="M13.4 7.4 16.6 10.6 8.2 19a2.2 2.2 0 0 1-3.1 0l-.1-.1a2.2 2.2 0 0 1 0-3.1Z"/><path d="m4.2 19.8-1 1"/>',
    undo: '<path d="M4.2 8.8h9.6a5.4 5.4 0 0 1 0 10.8H9.2"/><path d="M8 4.4 3.4 8.8 8 13.2"/>',
    redo: '<path d="M19.8 8.8h-9.6a5.4 5.4 0 0 0 0 10.8h4.6"/><path d="M16 4.4l4.6 4.4L16 13.2"/>',
    trash: '<path d="M3.6 6.4h16.8"/><path d="M9.4 6.4V4.8a1.4 1.4 0 0 1 1.4-1.4h2.4a1.4 1.4 0 0 1 1.4 1.4v1.6"/><path d="m5.9 6.4.9 12.6a2 2 0 0 0 2 1.9h6.4a2 2 0 0 0 2-1.9l.9-12.6"/><path d="M10 10.6v6M14 10.6v6"/>',
    download: '<path d="M12 3.4v11.2"/><path d="m7.4 10.2 4.6 4.6 4.6-4.6"/><path d="M4.4 17.6v1.4a1.8 1.8 0 0 0 1.8 1.8h11.6a1.8 1.8 0 0 0 1.8-1.8v-1.4"/>',
    zoomIn: '<circle cx="10.6" cy="10.6" r="6.8"/><path d="m15.6 15.6 5.2 5.2"/><path d="M10.6 7.9v5.4M7.9 10.6h5.4"/>',
    zoomOut: '<circle cx="10.6" cy="10.6" r="6.8"/><path d="m15.6 15.6 5.2 5.2"/><path d="M7.9 10.6h5.4"/>',
    search: '<circle cx="10.6" cy="10.6" r="6.8"/><path d="m15.6 15.6 5.2 5.2"/>',
    hand: '<path d="M8.4 12.2V5.8a1.7 1.7 0 0 1 3.4 0v4.4"/><path d="M11.8 10.2V4.8a1.7 1.7 0 0 1 3.4 0v5.4"/><path d="M15.2 10.6V6.9a1.7 1.7 0 0 1 3.4 0V14a6.8 6.8 0 0 1-6.8 6.8h-.5a5 5 0 0 1-4-2l-2.7-3.6a1.8 1.8 0 0 1 2.8-2.2l1.8 1.9"/>',
    image: '<rect x="3" y="4.6" width="18" height="14.8" rx="3.2"/><path d="m5.6 16.6 4.4-4.8 3 3.2 2.4-2.6 3.4 4"/><circle cx="15.4" cy="9.2" r="1.5"/>',
    star: '<path d="M12 4 14.06 9.17 19.61 9.53 15.33 13.08 16.7 18.47 12 15.5 7.3 18.47 8.67 13.08 4.39 9.53 9.94 9.17Z" fill="currentColor"/>',
    check: '<path d="m4.8 12.6 4.8 4.8L19.4 6.6"/>',
    lock: '<rect x="4.4" y="10" width="15.2" height="10.6" rx="3.2"/><path d="M8 10V7.6a4 4 0 0 1 8 0V10"/>',
    clock: '<circle cx="12" cy="13.4" r="7.8"/><path d="M12 9v4.4l3 1.8"/><path d="M9.4 2.6h5.2"/><path d="M12 2.6v3"/>',
    bolt: '<path d="M13.4 2.8 5.8 13h5l-1.2 8.2L18.2 11h-5.4Z" fill="currentColor"/>',
    loop: '<path d="M20.4 12a8.4 8.4 0 1 1-2.5-6"/><path d="M20.8 3.4v5.2h-5.2"/>',
    map: '<path d="M9 4.4 3.4 6.8v12.8L9 17.2l6 2.4 5.6-2.4V4.4L15 6.8Z"/><path d="M9 4.4v12.8M15 6.8v12.8"/>',
    eye: '<path d="M2.6 12S6.2 5.6 12 5.6 21.4 12 21.4 12 17.8 18.4 12 18.4 2.6 12 2.6 12Z"/><circle cx="12" cy="12" r="2.9"/>',
    hourglass: '<path d="M6.6 3.4h10.8M6.6 20.6h10.8"/><path d="M7.8 3.4v3c0 2.2 4.2 3.9 4.2 5.6s-4.2 3.4-4.2 5.6v3"/><path d="M16.2 3.4v3c0 2.2-4.2 3.9-4.2 5.6s4.2 3.4 4.2 5.6v3"/>',
    compass: '<circle cx="12" cy="12" r="8.6"/><path d="m15.4 8.6-2 4.8-4.8 2 2-4.8Z" fill="currentColor"/>',
    books: '<path d="M12 6.6S9.8 4.4 4.2 4.4v13.2c5.6 0 7.8 2.2 7.8 2.2s2.2-2.2 7.8-2.2V4.4C14.2 4.4 12 6.6 12 6.6Z"/><path d="M12 6.6v13.2"/>',
    medal: '<path d="M8.6 9.4 5.4 3.4M15.4 9.4l3.2-6"/><circle cx="12" cy="15" r="6.2"/><path d="m12 11.5 1.2 2.4 2.6.4-1.9 1.8.5 2.6-2.4-1.3-2.4 1.3.5-2.6-1.9-1.8 2.6-.4Z" fill="currentColor" stroke="none"/>',
    sprout: '<path d="M12 20.8v-7.2"/><path d="M12 14.6C8.2 14.6 5.6 12 5.6 8.2c3.8 0 6.4 2.6 6.4 6.4Z"/><path d="M12 13c0-3.6 2.6-6.2 6.4-6.2 0 3.6-2.6 6.2-6.4 6.2Z"/>',
    pin: '<path d="M9.4 3.4h5.2l-.8 5.4 3.4 3.4H6.8l3.4-3.4Z"/><path d="M12 12.2v8.4"/>',
    grid: '<rect x="3.4" y="3.4" width="7.4" height="7.4" rx="2.2"/><rect x="13.2" y="3.4" width="7.4" height="7.4" rx="2.2"/><rect x="3.4" y="13.2" width="7.4" height="7.4" rx="2.2"/><rect x="13.2" y="13.2" width="7.4" height="7.4" rx="2.2"/>',
    people: '<circle cx="9" cy="8" r="3.6"/><path d="M2.6 20.4c0-3.6 2.9-6.2 6.4-6.2s6.4 2.6 6.4 6.2"/><path d="M16.2 4.9a3.6 3.6 0 0 1 0 6.2"/><path d="M17.6 14.7c2.5.7 3.8 3 3.8 5.7"/>',
    contrast: '<circle cx="12" cy="12" r="8.4"/><path d="M12 3.6a8.4 8.4 0 0 1 0 16.8Z" fill="currentColor"/>',
    arrowRight: '<path d="M4.4 12h13.8"/><path d="m12.8 6.4 5.6 5.6-5.6 5.6"/>',
    arrowLeft: '<path d="M19.6 12H5.8"/><path d="M11.2 6.4 5.6 12l5.6 5.6"/>',
    // 徽章用的一批
    drops: '<path d="M8.4 3.6c2.6 3 3.8 5 3.8 6.6a3.8 3.8 0 0 1-7.6 0c0-1.6 1.2-3.6 3.8-6.6Z"/><path d="M16.8 10.4c1.8 2.1 2.6 3.5 2.6 4.6a2.6 2.6 0 0 1-5.2 0c0-1.1.8-2.5 2.6-4.6Z"/>',
    panel: '<rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.2"/><path d="M14.6 4.6v14.8"/>',
    sliders: '<path d="M3.6 8.6h16.8M3.6 15.4h16.8"/><circle cx="9" cy="8.6" r="2.7"/><circle cx="15.4" cy="15.4" r="2.7"/>',
    route: '<path d="M5.6 19.4c4.2-.6 3-6.6 6.8-7.4s3-6 7-6.6"/><circle cx="5.6" cy="19.4" r="2.1" fill="currentColor" stroke="none"/><circle cx="18.6" cy="5.4" r="2.1" fill="currentColor" stroke="none"/>',
    calendar: '<rect x="3.6" y="5.4" width="16.8" height="15" rx="3.2"/><path d="M3.6 10.4h16.8M8.4 3v4.6M15.6 3v4.6"/>',
    layers: '<path d="m12 3.4 8.4 4.6L12 12.6 3.6 8Z"/><path d="m4.8 12.4 7.2 3.9 7.2-3.9"/><path d="m4.8 16.6 7.2 3.9 7.2-3.9"/>',
    wave: '<path d="M2.6 13.6c2.4-6.2 4.3-6.2 6.7 0s4.3 6.2 6.7 0 4.3-6.2 5.4-2.6"/>',
    dense: '<circle cx="6.4" cy="6.4" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="6.4" r="1.9" fill="currentColor" stroke="none"/><circle cx="17.6" cy="6.4" r="1.9" fill="currentColor" stroke="none"/><circle cx="6.4" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="17.6" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="6.4" cy="17.6" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="17.6" r="1.9" fill="currentColor" stroke="none"/><circle cx="17.6" cy="17.6" r="1.9" fill="currentColor" stroke="none"/>',
    swap: '<path d="M4.4 8.6h13.4"/><path d="m14.2 5 3.6 3.6-3.6 3.6"/><path d="M19.6 15.4H6.2"/><path d="M9.8 11.8 6.2 15.4 9.8 19"/>',
    pause: '<rect x="6.4" y="4.4" width="4" height="15.2" rx="1.8"/><rect x="13.6" y="4.4" width="4" height="15.2" rx="1.8"/>',
    // 后来那批「奇遇」徽章用的：它们记的是画法的**形状**和**时机**，
    // 图标也跟着具体一点——月亮就是夜里画的，羽毛就是轻轻一笔。
    moon: '<path d="M20 14.6A8.6 8.6 0 0 1 9.4 4a8.6 8.6 0 1 0 10.6 10.6Z"/>',
    sun: '<circle cx="12" cy="12" r="4.4"/><path d="M12 2.8v2.4M12 18.8v2.4M4.5 4.5l1.7 1.7M17.8 17.8l1.7 1.7M2.8 12h2.4M18.8 12h2.4M4.5 19.5l1.7-1.7M17.8 6.2l1.7-1.7"/>',
    feather: '<path d="M19.4 4.6c-6 0-10.8 2.4-10.8 8.4 0 1.5.4 2.7 1 3.6l9.8-12Z"/><path d="M4.6 19.4 12 12"/><path d="M8.6 15.4h4.8"/>',
    fire: '<path d="M12 21c3.6 0 6-2.3 6-5.6 0-4.2-4.2-5.6-3.4-10.4-2.6 1-4.6 3.4-4.6 6 0 1-.6 1.6-1.2 1.6-.8 0-1.4-.7-1.4-2C5.6 12 6 13 6 15.4 6 18.7 8.4 21 12 21Z"/>',
    rainbow: '<path d="M3.4 19.6a8.6 8.6 0 0 1 17.2 0"/><path d="M7 19.6a5 5 0 0 1 10 0"/><path d="M10.6 19.6a1.4 1.4 0 0 1 2.8 0"/>',
    ghost: '<path d="M5.4 20.4V10a6.6 6.6 0 0 1 13.2 0v10.4l-2.2-1.8-2.2 1.8-2.2-1.8-2.2 1.8-2.2-1.8Z"/><circle cx="9.6" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.4" cy="10" r="1.2" fill="currentColor" stroke="none"/>',
    crown: '<path d="M3.6 7.4 7 11l5-6.6 5 6.6 3.4-3.6-1.6 11.2H5.2Z"/><path d="M5.2 20.6h13.6"/>',
    key: '<circle cx="8" cy="12" r="4.4"/><path d="M12.4 12h8"/><path d="M17.6 12v3.4M20.4 12v2.4"/>',
    target: '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="4.4"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/>',
    heart: '<path d="M12 20.4S3.6 15.6 3.6 9.6A4.6 4.6 0 0 1 12 7a4.6 4.6 0 0 1 8.4 2.6c0 6-8.4 10.8-8.4 10.8Z"/>',
    gift: '<rect x="3.6" y="9.4" width="16.8" height="11" rx="2.4"/><path d="M2.6 9.4h18.8M12 9.4v11"/><path d="M12 9.4S10.6 4 8 4a2.4 2.4 0 0 0 0 5.4M12 9.4S13.4 4 16 4a2.4 2.4 0 0 1 0 5.4"/>',
    question: '<circle cx="12" cy="12" r="8.6"/><path d="M9.4 9.6a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.1-2.6 3.9"/><circle cx="12" cy="17.4" r="1.1" fill="currentColor" stroke="none"/>',
  };
  /** 一枚图标，size px，颜色跟随 currentColor（或显式给 color）。 */
  function icon(name, size = 20, color = "") {
    const d = ICONS[name];
    if (!d) return "";
    return `<svg class="ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" `
      + `stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"`
      + (color ? ` style="color:${color}"` : "") + ` aria-hidden="true">${d}</svg>`;
  }
  /** index.html 里写 <i data-icon="pin"></i>，这里把它换成真的图标。 */
  function hydrateIcons(root = document) {
    root.querySelectorAll("[data-icon]").forEach(el => {
      el.outerHTML = icon(el.dataset.icon, +el.dataset.size || 20);
    });
  }
  hydrateIcons();   // 脚本在 </body> 前，静态标记此刻已经在了

  // 每个任务的图标 + 主题色（首页卡片用）
  /** 一张画该用哪个颜色、哪枚图标：老的五关有自己的，其余跟着**任务家族**走
   *  （家族色写在 missions.py，地图圆钮、画廊卡片、chip 用的是同一份）。
   *  漏掉家族这一档的话，75 个 form 里有 70 个会退成同一个橙色。 */
  const styleOf = (qid) => {
    if (QUEST_STYLE[qid]) return QUEST_STYLE[qid];
    const q = (state.quests || []).find(x => x.id === qid);
    const f = q && (state.families || []).find(x => x.id === q.family);
    // 家族在 missions.py 里挂的 icon 是个 emoji，这个 app 不用 emoji——
    // 画的是 GLYPHS 里那枚线条字形，和地图圆钮上是同一枚。
    return f ? { fam: f.id, c: f.color || "#f79433" } : { icon: "palette", c: "#f79433" };
  };
  /** 一张画的小标记：老五关用自己的图标，其余用家族字形。 */
  const markOf = (st, size) => st.fam ? glyph(st.fam, "currentColor", size) : icon(st.icon, size);
  const QUEST_STYLE = {
    emotion_alone:        { icon: "contrast", c: "#f79433" },
    imagine_animal:       { icon: "sparkle",  c: "#b98cf0" },
    transform_chair:      { icon: "loop",     c: "#4db8ef" },
    color_rain_city:      { icon: "palette",  c: "#6cc24a" },
    story_character_home: { icon: "books",    c: "#f2706e" },
  };

  // ===== 创作伙伴「彩点」：一坨会变色的颜料精灵 =====
  function spriteInner(color, expr) {
    const dark = "#3a2f2a";
    const mouth = expr === "happy" ? `<path d="M84,120 Q100,138 116,120" fill="none" stroke="${dark}" stroke-width="4" stroke-linecap="round"/>`
      : expr === "wow" ? `<ellipse cx="100" cy="126" rx="8" ry="11" fill="${dark}"/>`
      : `<path d="M88,122 Q100,132 112,122" fill="none" stroke="${dark}" stroke-width="4" stroke-linecap="round"/>`;
    const p = expr === "wow" ? 6 : 7;
    const blob = "M100,26 C138,24 172,52 176,94 C179,128 160,150 150,166 C120,190 80,190 52,168 C40,150 21,128 24,94 C28,52 62,28 100,26 Z";
    // Parts are grouped and classed so CSS can move them: the body breathes,
    // the shadow answers it, and the eyes blink on their own offset. All of it
    // is switched off under prefers-reduced-motion.
    return `<ellipse class="cd-shadow" cx="100" cy="184" rx="44" ry="8" fill="rgba(0,0,0,.07)"/>`
      + `<g class="cd-body">`
      + `<path d="${blob}" fill="${color}" stroke="rgba(0,0,0,.12)" stroke-width="2"/>`
      + `<path d="M150,150 q14,10 8,26 q-12,4 -14,-10" fill="${color}"/>`
      + `<g class="cd-eyes">`
      + `<ellipse cx="84" cy="92" rx="15" ry="17" fill="#fff"/><ellipse cx="116" cy="92" rx="15" ry="17" fill="#fff"/>`
      + `<circle cx="86" cy="95" r="${p}" fill="${dark}"/><circle cx="114" cy="95" r="${p}" fill="${dark}"/>`
      + `<circle cx="84" cy="86" r="3" fill="#fff"/><circle cx="115" cy="86" r="3" fill="#fff"/>`
      + `</g>${mouth}</g>`;
  }
  const buddyColor = () => state.color || "#f79433";

  // ===== 彩点的立绘 =====
  // 用户 2026-10-04 给的 v2 绑定包（docs/彩绘精灵_眨眼与手脚微动_v2.zip）：身体一张图
  // （右手/双脚/眼睛那三块留空）+ 三张帧图，CSS 用 steps 走格子。位置百分比在 style.css 里，
  // 和原图 1312×1199 的坐标绑死，别单独挪。
  //
  // ⚠️ **这一版不再给颜料点染色**。v2 的 README 明说「颜料点保留原来的颜色和位置，
  // 本包不包含用于动态染色的 body/paint 分层」——我上一版是自己从原图里抠颜料再染，
  // 用户看线上第一眼就是「精灵脸上的颜料有点问题」。所以颜色这条线现在只剩
  // 身后那圈光（renderWorld 里的 --glow / --glow-a），那一圈仍然跟着孩子的画走。
  // 要把染色做回来，需要一份**干净的 body（无颜料）+ 颜料剪影**，不是我再抠一次。
  const BUDDY_DIR = "/static/art/buddy";
  const HERO_PARTS = ["hand", "feet", "eyes"];

  // ===== 六个形象：页面决定显示哪个，用户的操作决定什么时候回应，画画时保持安静 =====
  // normal 是主形象（门口、世界、所有小头像位），走上面那套挖空 + 帧图的路。
  // 其余五个是用户 2026-10-04 给的素材，tools/build_buddy_roles.py 出成
  // static/art/buddy/<角色>/：body.webp 整只静态图、icon.webp 头部特写，
  // 会眨眼的再加一张 eyes.webp 贴片——贴在整只图**上面**而不是挖空，缩小不露缝。
  //
  //   explore    地图上「今天」卡旁边，只眨眼；下一关旁边那只是静态的（一屏只动一只）
  //   reading    任务说明页，只眨眼，不挡任务文字和参考图
  //   thinking   等 AI 回话：求助的请求**真的发出去之后**、提交后的等待层
  //   happy      提交并保存成功后播一次（3 秒），然后停在静态图上
  //   encourage  问卷和结算那张卡——明确设计的鼓励环节，不按分数或速度出现
  //
  // 教师端 / 隐私页 / 设置里不放精灵。「是哪个形象」和「动不动」分开控制：
  // body.painting（落笔即进入，最后一笔后 2 秒退出）把所有帧图停回第 0 帧，
  // body.page-hidden（页面不可见）暂停动画，回来不补播错过的庆祝。
  const BUDDY_ASSET_V = "2026-10-04";          // 记进 MASCOT_STATE；换素材时改这里
  // parts：整只图上面的贴片。eyes 9 帧走 bd-blink（6 秒眨两次），其余 30 帧走 bd-limb（3 秒一周期）。
  // 位置百分比在 style.css，由 tools/build_buddy_roles.py 打印，别手改。
  const BUDDY_ROLES = { normal: {}, happy: {}, thinking: {}, encourage: {},
    explore: { parts: ["rest", "feet", "eyes", "mag"] },   // 放大镜手压在最上面，和包里的层序一致
    reading: { parts: ["eyes"] } };
  const roleOf = (expr) => (BUDDY_ROLES[expr] ? expr : "normal");
  const roleUrl = (role, file) => `${BUDDY_DIR}/${role}/${file}`;
  // onerror 要判空：断网时图加载失败，而那张 img 可能已经被重新渲染替换、不在页面里了（closest 回 null）。
  const BD_IMG = `alt="" draggable="false" decoding="async" onerror="var s=this.closest('.sprite'); if (s) s.dataset.noart=1"`;
  /** mode：undefined = 头部小头像；"fig" = 整只静态图（会眨眼的带贴片）；true = 门口那张大图（只有 normal 有）。 */
  function buddyInner(expr, color, mode) {
    const role = roleOf(expr);
    const svg = `<svg class="bd-svg" viewBox="0 0 200 200">${spriteInner(color, role === "normal" ? "normal" : "happy")}</svg>`;
    if (role === "normal" && mode !== "fig") {
      const hero = mode === true;
      return `<img class="bd-body" src="${BUDDY_DIR}/${hero ? "hero" : "icon"}.webp" ${BD_IMG}>`
           + (hero ? HERO_PARTS.map(k =>
                `<i class="bd-part bd-${k}" style="background-image:url(${BUDDY_DIR}/hero-${k}.webp)"></i>`).join("") : "")
           + svg;
    }
    if (!mode) return `<img class="bd-body" src="${roleUrl(role, "icon.webp")}" ${BD_IMG}>` + svg;
    return `<span class="bd-fig" data-role="${role}"><img class="bd-body" src="${roleUrl(role, "body.webp")}" ${BD_IMG}>`
         + (BUDDY_ROLES[role].parts || []).map(k =>
              `<i class="bd-part bd-${k}" style="background-image:url(${roleUrl(role, k + ".webp")})"></i>`).join("")
         + `</span>` + svg;
  }
  /** 把一个 .sprite 容器画成彩点。mode 见 buddyInner。 */
  function paintBuddy(el, expr, color, mode) {
    if (!el) return;
    buddyCheerStop(el);
    el.innerHTML = buddyInner(expr, color || buddyColor(), mode);
  }
  /** 要拼进别人 innerHTML 的时候用这个。 */
  const buddyHtml = (cls, expr, color, mode) =>
    `<span class="sprite ${cls}">${buddyInner(expr, color || buddyColor(), mode)}</span>`;
  /** 提前把一个形象的图拉进缓存：第一次切过去不要有空档。 */
  function buddyPrefetch(...roles) {
    roles.forEach(role => {
      const files = ["icon.webp", "body.webp", ...(BUDDY_ROLES[role].parts || []).map(k => k + ".webp")];
      if (role === "happy") files.push("cheer.webp");
      files.forEach(f => { const im = new Image(); im.src = roleUrl(role, f); });
    });
  }

  // ---- 形象切换记进时间线（形象、模式、原因、在哪一屏、素材版本）----
  // 安静模式的进出不记：它是「落笔 / 最后一笔后 2 秒」的确定规则，从 stroke 流里能一字不差地算回来。
  const mascotLog = (role, mode, reason, extra) =>
    logEvent(EV.MASCOT_STATE, Object.assign({ role, mode, reason, view: curView(), asset_v: BUDDY_ASSET_V }, extra || {}));
  /** 精灵在哪一屏上（它可能画在还没 show 出来的下一屏里）。 */
  const viewOf = (el) => { const v = el && el.closest(".view"); return v ? v.id.replace(/^view-/, "") : curView(); };

  // ---- 单次回应：保存成功后 happy 播一次 ----
  // 自动保存 / 重试 / 重进页面都不触发：只有 state.cheerPending 被提交成功那一刻点亮，
  // 下一屏的精灵才播；播完摘掉帧图，停在这一屏本来的形象上。
  const CHEER_MS = 3000;
  let cheer = null;   // { el, timer }
  function buddyCheerStop(el) {
    if (!cheer || (el && cheer.el !== el)) return;
    clearTimeout(cheer.timer);
    const c = cheer; cheer = null;
    c.el.classList.remove("cheering");
    if (c.then) c.el.innerHTML = buddyInner(c.then, buddyColor(), "fig");
    else c.el.querySelectorAll(".bd-cheer").forEach(x => x.remove());
  }
  function buddyCheer(el, thenExpr, reason) {
    if (!el) return;
    buddyCheerStop();
    paintBuddy(el, "happy", buddyColor(), "fig");
    const still = buddyStill();
    mascotLog("happy", still ? "static" : "one_shot", reason, { view: viewOf(el) });
    if (still) { if (thenExpr) el.innerHTML = buddyInner(thenExpr, buddyColor(), "fig"); return; }
    const fig = el.querySelector(".bd-fig");
    fig.insertAdjacentHTML("beforeend", `<i class="bd-part bd-cheer" style="background-image:url(${roleUrl("happy", "cheer.webp")})"></i>`);
    el.classList.add("cheering");
    cheer = { el, then: thenExpr, timer: setTimeout(() => buddyCheerStop(el), CHEER_MS + 80) };
  }
  /** 提交成功后的下一屏调用：有庆祝欠着就播，没有就按这一屏本来的形象画。 */
  function paintOrCheer(el, expr, reason) {
    if (state.cheerPending) { state.cheerPending = false; buddyCheer(el, expr === "happy" ? null : expr, reason); }
    else paintBuddy(el, expr, buddyColor(), "fig");
  }

  // ---- 安静模式：落笔即进入，最后一笔后等 2 秒再恢复眨眼（别每画一笔启停一次）----
  // 安静 ≠ 睡着：帧图停回第 0 帧（自然睁眼），不是 paused 停在半闭眼上。
  const QUIET_AFTER_MS = 2000;
  let quietTimer = 0;
  function buddyQuiet(on) {
    clearTimeout(quietTimer);
    if (on) { document.body.classList.add("painting"); return; }
    quietTimer = setTimeout(() => document.body.classList.remove("painting"), QUIET_AFTER_MS);
  }
  // （曾经有过一个「精灵动画：开/关」，用户 2026-10-04 说没必要，去掉了。系统的「减少动态效果」照旧管用。）
  const buddyStill = () => document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
  // 页面不可见：动画暂停，正在播的庆祝直接收掉——回来不补播
  document.addEventListener("visibilitychange", () => {
    document.body.classList.toggle("page-hidden", document.hidden);
    if (document.hidden) buddyCheerStop();
  });

  // ===== 伙伴的名字 =====
  // 「彩点」只是个占位的默认名。它是孩子的伙伴，名字该由孩子起——
  // 起了名字的东西才会被惦记着回来看。名字存在本机，并冻进 session，
  // 这样研究上也看得到每个孩子给它起了什么。
  const DEFAULT_BUDDY = "彩点";
  const buddyName = () => state.buddyName || DEFAULT_BUDDY;
  function loadBuddyName() {
    try { state.buddyName = localStorage.getItem("artquest.buddy_name") || ""; } catch (e) { /* 无所谓 */ }
  }
  function setBuddyName(name, opts) {
    state.buddyName = (name || "").trim().slice(0, 8);
    try {
      if (state.buddyName) localStorage.setItem("artquest.buddy_name", state.buddyName);
      else localStorage.removeItem("artquest.buddy_name");
    } catch (e) { /* 无所谓 */ }
    // 登录着就让名字跟着账号走，换台设备它还叫这个名字。推不上去也不要紧，
    // 名字首先是这台设备上的事。
    if (!(opts && opts.push === false) && savedToken()) {
      api(`${API}/accounts/profile`, { method: "POST",
        body: JSON.stringify({ token: savedToken(), buddy_name: state.buddyName }) }).catch(() => {});
    }
    paintBuddyName();
  }
  /** 界面上所有出现名字的地方，一处改全处改。 */
  function paintBuddyName() {
    const n = buddyName();
    document.querySelectorAll(".buddy-word").forEach(el => { el.textContent = n; });
    const w = $("#world-name"); if (w) w.textContent = n;
    TITLES.world = `${n}的画室`;
    TITLES.buddy = n;
    const av = $("#btn-world"); if (av) av.title = `看看${n}`;
  }
  function askBuddyName() {
    const m = $("#name-modal"), input = $("#buddy-name-input");
    input.value = state.buddyName || "";
    m.classList.remove("hidden");
    setTimeout(() => input.focus(), 50);
  }

  // ===== 账号：一个名字，四位数字暗号 =====
  // 在这之前，「我」就是浏览器里的一串 anon_id：清一次缓存、换一台设备，
  // 画过的一切就不认得你了。而这个 app 想要的恰恰是「在 iPad 上画、在 iPhone 上看」。
  // 所以账号只解决这一件事——它不收邮箱、不收真名，也不是登录墙：
  // 不注册照样能画，注册了那些画才跟着人走。
  const ACCT_KEY = "artquest.account";
  function cachedAccount() {
    try { return JSON.parse(localStorage.getItem(ACCT_KEY) || "null"); } catch (e) { return null; }
  }
  function cacheAccount(acc) {
    try { acc ? localStorage.setItem(ACCT_KEY, JSON.stringify(acc)) : localStorage.removeItem(ACCT_KEY); }
    catch (e) { /* 无所谓 */ }
  }
  /** 后端的 detail 是写给孩子看的一句话，别把状态码丢给他。 */
  function errText(e) {
    const m = /\{[\s\S]*\}/.exec((e && e.message) || "");
    try {
      const d = JSON.parse(m[0]).detail;       // 422 的 detail 是一串校验对象，不是话
      return typeof d === "string" && d ? d : "再试一次";
    } catch (x) { return "暂时无法连接服务器，请稍后再试"; }
  }
  const sinceText = (iso) => {
    const t = new Date(iso);
    if (isNaN(t)) return "";
    const y = t.getFullYear() === new Date().getFullYear() ? "" : `${t.getFullYear()}年`;
    return `${y}${t.getMonth() + 1}月${t.getDate()}日`;
  };

  async function loadAccount() {
    // 先用本机存着的那份：离线时「我的」也该知道自己是谁，
    // 不然一断网，画过的画看起来就像丢了。
    state.account = cachedAccount();
    const token = savedToken();
    if (!token) { state.account = null; cacheAccount(null); return; }
    try {
      const r = await api(`${API}/accounts/me?anon_id=${encodeURIComponent(state.anonId)}`);
      state.account = r.account || null;
      state.unclaimed = r.unclaimed_here || 0;
      cacheAccount(state.account);
      if (state.account && state.account.buddy_name && !state.buddyName) {
        setBuddyName(state.account.buddy_name, { push: false });
      }
    } catch (e) {
      // 401 = 令牌过期或在别处退掉了，那就真的退出；其它错误多半只是离线，
      // 这时候把人踢下线是在帮倒忙。
      if (/^401/.test((e && e.message) || "")) { setToken(""); cacheAccount(null); state.account = null; }
    }
  }

  function paintAccount() {
    const out = $("#acct-out"), inBox = $("#acct-in"); if (!out || !inBox) return;
    const acc = state.account;
    out.classList.toggle("hidden", !!acc);
    inBox.classList.toggle("hidden", !acc);
    // 名字就写在卡片上，标题旁边再写一遍是重复的；登录之后那个位置改说设备
    $("#acct-chip").textContent = acc && acc.role === "teacher" ? "老师" : (acc && acc.devices > 1 ? `${acc.devices} 台设备` : "");
    if (!acc) return;
    $("#acct-initial").textContent = Array.from(acc.name || "?")[0] || "?";
    $("#acct-name").textContent = acc.name;
    // 年龄单独一行，点它就能改（老师没有年龄）
    const ageEl = $("#acct-age");
    ageEl.classList.toggle("hidden", acc.role === "teacher");
    ageEl.innerHTML = acc.role === "teacher" ? "" : (acc.age != null
      ? `${acc.age} 岁 <button class="linkbtn acct-age-link" id="btn-acct-age">改年龄</button>`
      : `<button class="linkbtn acct-age-link" id="btn-acct-age">还没填年龄，点这里填</button>`);
    const link = $("#btn-acct-age");
    if (link) link.onclick = () => {
      $("#acct-age-edit-input").value = acc.age != null ? String(acc.age) : "";
      $("#acct-age-edit").classList.remove("hidden");
      setTimeout(() => $("#acct-age-edit-input").focus(), 50);
    };
    $("#acct-age-edit").classList.add("hidden");
    const n = acc.devices || 1;
    $("#acct-sub").textContent = `${sinceText(acc.created_at)}起`
      + (n > 1 ? ` · 在 ${n} 台设备上用过` : " · 只在这台设备上用过");
    const claim = $("#acct-claim");
    claim.classList.toggle("hidden", !state.unclaimed);
    $("#acct-claim-text").textContent = state.unclaimed
      ? `这台设备上还有 ${state.unclaimed} 幅画尚未保存到账号` : "";
  }

  $("#acct-age-edit-input").oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 2); };
  $("#btn-acct-age-cancel").onclick = () => $("#acct-age-edit").classList.add("hidden");
  $("#btn-acct-age-save").onclick = async () => {
    const age = parseInt($("#acct-age-edit-input").value, 10);
    if (!(age >= 3 && age <= 99)) { alert("请填写年龄"); return; }
    const b = $("#btn-acct-age-save"); b.disabled = true;
    try {
      const r = await api(`${API}/accounts/profile`, { method: "POST", body: JSON.stringify({ token: savedToken(), age }) });
      state.account = r.account; cacheAccount(r.account); paintAccount();
    } catch (e) { alert(errText(e)); }
    finally { b.disabled = false; }
  };

  const acctModal = $("#acct-modal");
  let acctMode = "register";
  // 三种模式：注册 / 登录 / 重设密码。重设没有邮箱可发，凭证是「这台设备登录过这个账号」，
  // 不是的话服务器 403，界面上告诉他换台设备或找老师。
  const ACCT_COPY = {
    register: { title: "注册", sub: "取一个名字，再设置四位数字密码。", go: "注册", sw: "已有账号？去登录", pin: "四位数字密码" },
    login:    { title: "登录", sub: "输入名字和四位数字密码。", go: "登录", sw: "还没有账号？去注册", pin: "四位数字密码" },
    reset:    { title: "重设密码", sub: "输入名字和新的四位数字密码。请使用曾登录过这个账号的设备。", go: "重设", sw: "回到登录", pin: "新的四位数字密码" },
  };
  function openAcct(mode) {
    acctMode = mode;
    const c = ACCT_COPY[mode];
    $("#acct-modal-title").textContent = c.title;
    $("#acct-modal-sub").textContent = c.sub;
    $("#btn-acct-go").textContent = c.go;
    $("#btn-acct-switch").textContent = c.sw;
    $("#acct-pin-input").placeholder = c.pin;
    $("#btn-acct-forgot").classList.toggle("hidden", mode !== "login");
    $("#acct-age-input").value = "";
    $("#acct-code-input").value = "";
    $("#acct-role").classList.toggle("hidden", mode !== "register");
    setAcctRole(TEACHER_ENTRANCE ? "teacher" : "student");
    $("#acct-age-input").classList.toggle("hidden", mode !== "register");
    $("#acct-age-hint").classList.toggle("hidden", mode !== "register");
    $("#acct-err").classList.add("hidden");
    $("#acct-name-input").value = "";
    $("#acct-pin-input").value = "";
    acctModal.classList.remove("hidden");
    // 弹窗出来后光标落在名字栏——但只在还没人碰输入框的时候。手快的（和自动化测试）这 50 ms 里
    // 已经填到年龄了，再把光标抢回名字栏，后面打的字就进错了格子。
    setTimeout(() => { if (!acctModal.contains(document.activeElement)) $("#acct-name-input").focus(); }, 50);
  }
  const closeAcct = () => acctModal.classList.add("hidden");
  function acctError(text) {
    const el = $("#acct-err"); el.textContent = text; el.classList.remove("hidden");
  }
  $("#acct-pin-input").oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 4); };

  async function submitAcct() {
    const name = $("#acct-name-input").value.trim();
    const pin = $("#acct-pin-input").value.trim();
    if (!name) { acctError("请输入名字"); return; }
    if (!/^\d{4}$/.test(pin)) { acctError("请输入四位数字密码"); return; }
    const btn = $("#btn-acct-go"); btn.disabled = true;
    try {
      const body = { name, pin, anon_id: state.anonId };
      if (acctMode === "register") {
        body.buddy_name = state.buddyName;
        body.role = acctRole;
        if (acctRole === "teacher") {
          body.teacher_code = $("#acct-code-input").value.trim();
          if (!body.teacher_code) { acctError("请输入老师邀请码"); btn.disabled = false; return; }
        } else {
          // 年龄是账号最要紧的一项：按年龄分组是研究的主线，也决定推荐哪个版本。学生必填。
          const age = parseInt($("#acct-age-input").value, 10);
          if (!(age >= 3 && age <= 99)) { acctError("请填写年龄"); btn.disabled = false; return; }
          body.age = age;
        }
      }
      const r = await api(`${API}/accounts/${acctMode}`, { method: "POST", body: JSON.stringify(body) });   // register / login / reset
      setToken(r.token); state.account = r.account; cacheAccount(r.account);
      // 换台设备登录进来：伙伴的名字跟着账号回来。这台设备上起过名字而账号还空着，
      // 就反过来把它带上去。
      if (r.account.buddy_name) setBuddyName(r.account.buddy_name, { push: false });
      else if (state.buddyName) setBuddyName(state.buddyName);
      closeAcct();
      // 老师：不进门口、不看导览，直接到打分列表
      if (isTeacher()) {
        welcomeOn = false;
        try { localStorage.setItem(WELCOME_KEY, "1"); } catch (e2) { /* 无所谓 */ }
        applyRole(); await loadAccount(); await openTab("grade"); return;
      }
      paintIntentIdentity();        // 心愿页那句「起个名字」现在不用再说了
      await loadAccount();          // 顺便问一句这台设备上有没有还没写名字的画
      await loadCollection(); renderQuests();
      // 从门口进来的：先进世界、看完导览（版本推荐那一步 2026-10-12 删了：只剩简单版）
      if (welcomeOn) { await finishWelcome(); return; }
      await loadSessions();
    } catch (e) {
      acctError(errText(e));
    } finally { btn.disabled = false; }
  }
  // 学生 / 老师：同一张表上的一个开关。老师要邀请码，不问年龄。
  let acctRole = "student";
  function setAcctRole(role) {
    acctRole = role === "teacher" ? "teacher" : "student";
    $("#acct-role").querySelectorAll("[data-role]").forEach(b => b.classList.toggle("on", b.dataset.role === acctRole));
    $("#acct-code-input").classList.toggle("hidden", !(acctMode === "register" && acctRole === "teacher"));
    $("#acct-age-input").classList.toggle("hidden", !(acctMode === "register" && acctRole === "student"));
    $("#acct-age-hint").classList.toggle("hidden", !(acctMode === "register" && acctRole === "student"));
  }
  $("#acct-role").querySelectorAll("[data-role]").forEach(b => b.onclick = () => setAcctRole(b.dataset.role));
  $("#acct-code-input").onkeydown = (e) => { if (e.key === "Enter") submitAcct(); };
  $("#btn-acct-register").onclick = () => openAcct("register");
  $("#btn-home").onclick = () => { welcomeOn = true; show("welcome"); };   // 回门口：从这儿能去老师入口
  $("#btn-acct-login").onclick = () => openAcct("login");
  $("#btn-acct-switch").onclick = () => openAcct(acctMode === "register" ? "login" : acctMode === "reset" ? "login" : "register");
  $("#btn-acct-forgot").onclick = () => openAcct("reset");
  $("#btn-acct-go").onclick = submitAcct;
  $("#btn-acct-cancel").onclick = closeAcct;
  acctModal.onclick = (e) => { if (e.target === acctModal) closeAcct(); };
  $("#acct-pin-input").onkeydown = (e) => { if (e.key === "Enter") submitAcct(); };
  $("#acct-age-input").oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 2); };
  $("#acct-age-input").onkeydown = (e) => { if (e.key === "Enter") submitAcct(); };
  $("#acct-name-input").onkeydown = (e) => { if (e.key === "Enter") $("#acct-pin-input").focus(); };

  // 认领：把这台设备上以前画的收进自己名下。**要孩子自己点**——
  // 一台共用的 iPad 上，上一个孩子的画不该因为设备相同就自动归了下一个人。
  $("#btn-acct-claim").onclick = async () => {
    const btn = $("#btn-acct-claim"); btn.disabled = true;
    try {
      await api(`${API}/accounts/claim`, { method: "POST",
        body: JSON.stringify({ token: savedToken(), anon_id: state.anonId }) });
      state.unclaimed = 0;
      await loadAccount(); await loadCollection(); renderQuests(); await loadSessions();
    } catch (e) { alert(errText(e)); } finally { btn.disabled = false; }
  };

  $("#btn-acct-logout").onclick = async () => {
    if (!confirm("确定退出登录？")) return;
    try { await api(`${API}/accounts/logout`, { method: "POST", body: JSON.stringify({ token: savedToken() }) }); }
    catch (e) { /* 退出是本地的事，网不通也要退得掉 */ }
    setToken(""); cacheAccount(null); state.account = null; state.unclaimed = 0;
    applyRole();
    paintIntentIdentity();
    await loadCollection(); renderQuests();
    await loadSessions();
    // 退出就回最开始的门口：从这儿能重新登录、换个身份、或者去老师入口
    welcomeOn = true; show("welcome");
  };

  // ===== 教师端 =====
  // 老师登录进来就是打分：服务器上全部画完的作品，最终图九维 + 评语，过程图各一句短评。
  // 凭证是老师账号的令牌（role=teacher），后端 /teacher/* 只认它（和研究员令牌）。
  const isTeacher = () => ((state.account || {}).role === "teacher");
  function applyRole() { document.body.classList.toggle("teacher", isTeacher()); }

  let tFilter = "todo", tRows = [], tTotal = 0;
  async function loadTeacherList() {
    const list = $("#tlist"); list.innerHTML = "";
    $("#tempty").classList.add("hidden");
    try {
      const r = await api(`${API}/teacher/sessions?status=all`);
      tRows = r.sessions || []; tTotal = r.n_total || 0;
    } catch (e) {
      tRows = []; tTotal = 0;
      $("#tempty").textContent = errText(e); $("#tempty").classList.remove("hidden");
      return;
    }
    const todo = tRows.filter(x => !x.graded_by_me).length;
    $("#tf-todo").textContent = todo ? `(${todo})` : "";
    $("#tf-done").textContent = tRows.length - todo ? `(${tRows.length - todo})` : "";
    renderTeacherList();
  }
  function renderTeacherList() {
    $("#tfilter").querySelectorAll("[data-f]").forEach(b => b.classList.toggle("on", b.dataset.f === tFilter));
    const rows = tRows.filter(x => tFilter === "done" ? x.graded_by_me : !x.graded_by_me);
    const list = $("#tlist");
    list.innerHTML = rows.map(x => `<button class="tcard" data-sid="${x.session_id}">
      <div class="tthumb"><img src="${fileUrl(x.image)}" alt="" loading="lazy"></div>
      <div class="tbody">
        <div class="tname">${escapeHtml(x.student || "")}</div>
        <div class="ttask">${escapeHtml(x.task_title || "")}</div>
        <div class="tmeta"><span>${whenText(x.created_at)}</span><span>${x.revised ? "修改过一次" : "未修改"}</span>
          已有 ${x.n_ratings ? `<span>${x.n_ratings} 位老师评分</span>` : ""}${x.graded_by_me ? `<span class="tdone">我已评过</span>` : ""}</div>
      </div></button>`).join("");
    const empty = $("#tempty");
    empty.textContent = tFilter === "done" ? "还没有已评作品。" : (tTotal ? "所有作品都已达到所需评分人数。" : "还没有已完成的作品。");
    empty.classList.toggle("hidden", rows.length > 0);
    list.querySelectorAll(".tcard").forEach(b => b.onclick = () => openGrade(b.dataset.sid));
  }
  $("#tfilter").querySelectorAll("[data-f]").forEach(b => b.onclick = () => { tFilter = b.dataset.f; renderTeacherList(); });

  // ---- 打分屏 ----
  let grade = null;      // { sid, dims:{}, notes:{}, na:Set, startedAt }
  async function openGrade(sid) {
    let d;
    try { d = await api(`${API}/teacher/sessions/${encodeURIComponent(sid)}`); }
    catch (e) { alert(errText(e)); return; }
    const mine = d.my_rating || {};
    grade = { sid, dims: { ...(mine.dims || {}) }, notes: { ...(mine.image_notes || {}) },
              marks: JSON.parse(JSON.stringify(mine.image_marks || {})),
              na: new Set(d.not_applicable || []), startedAt: Date.now(), scaleMax: d.scale_max || 5,
              dimsMeta: d.dimensions || [] };
    $("#g-student").textContent = d.student || "";
    const dur = d.duration_ms ? (d.duration_ms >= 60000 ? `${Math.round(d.duration_ms / 60000)} 分钟` : `${Math.round(d.duration_ms / 1000)} 秒`) : "";
    $("#g-meta").textContent = [d.task.title, whenText(d.created_at), dur].filter(Boolean).join(" · ");
    $("#g-graders").textContent = d.n_graders ? `已有 ${d.n_graders} 位老师评分` : "";
    $("#g-task-title").textContent = d.task.title || "";
    $("#g-task-family").textContent = d.task.family_name || "";
    $("#g-task-text").textContent = d.task.instruction || "";
    const it = d.intent || {};
    $("#g-intent").textContent = [it.emotion ? `心情：${it.emotion}` : "", it.text ? `想画：${it.text}` : ""].filter(Boolean).join(" · ");
    $("#g-task").open = false;
    const imgs = d.images || [];
    const fin = imgs.find(i => i.kind === "final") || imgs[imgs.length - 1];
    $("#g-final-img").src = fin ? fileUrl(fin.url) : "";
    $("#g-final").onclick = () => fin && openPic(fileUrl(fin.url), fin.key);
    $("#g-final-marks").dataset.markCount = fin ? fin.key : "";
    // 过程图：快照 + 改之前那张；最终图不在这条带上
    const proc = imgs.filter(i => i.kind !== "final");
    const strip = $("#g-strip");
    strip.dataset.empty = "这幅作品没有过程图。";
    strip.innerHTML = proc.map((im, i) => `<div class="gshot">
      <button type="button" data-url="${fileUrl(im.url)}" data-key="${escapeHtml(im.key)}"><img src="${fileUrl(im.url)}" alt="" loading="lazy"></button>
      <div class="gtag"><span>${im.kind === "before" ? "修改前" : `第 ${i + 1} 张`}${im.elapsed_ms != null ? ` · 画了 ${sinceStart(im.elapsed_ms)}` : ""}</span><span class="gmark hidden" data-mark-count="${escapeHtml(im.key)}"></span></div>
      <input type="text" data-key="${escapeHtml(im.key)}" placeholder="写一条简短评语" value="${escapeHtml(grade.notes[im.key] || "")}">
    </div>`).join("");
    strip.querySelectorAll("button").forEach(b => b.onclick = () => openPic(b.dataset.url, b.dataset.key));
    paintMarkCounts();
    strip.querySelectorAll("input").forEach(inp => inp.oninput = () => { grade.notes[inp.dataset.key] = inp.value; });
    // 九维。量表（KidsArtBench 五档原文）从 /teacher/rubric 来：分数钮的 title 是那一档的话，
    // 点维度名把五档摊开在这一行底下——老师不用离开打分屏就能对着量表打。
    const rb = await loadRubric();
    const dims = $("#g-dims");
    dims.innerHTML = (d.dimensions || []).map(dim => {
      const na = grade.na.has(dim.key);
      const lv = ((rb.dimensions || {})[dim.key] || {}).levels || [];
      const tip = v => { const l = lv.find(x => x.score === v); return l ? escapeHtml(rbText(l)) : ""; };
      const scale = na ? `<span class="gdscale">本任务不考察此项</span>`
        : `<div class="gdscale">${[1, 2, 3, 4, 5].slice(0, grade.scaleMax).map(v =>
            `<button type="button" data-dim="${dim.key}" data-v="${v}" title="${tip(v)}" class="${grade.dims[dim.key] === v ? "on" : ""}">${v}</button>`).join("")}</div>`;
      const levels = lv.length ? `<div class="gdlevels hidden">${lv.map(l =>
        `<div><b>${l.score}</b><span>${escapeHtml(rbText(l))}</span></div>`).join("")}</div>` : "";
      return `<div class="gd${na ? " na" : ""}" data-dim="${dim.key}"><button type="button" class="gdname${lv.length ? " has-levels" : ""}" data-toggle="${dim.key}"><span>${escapeHtml(dimName(dim))}</span><small>${escapeHtml(dim.desc || "")}</small></button>${scale}${levels}</div>`;
    }).join("");
    dims.querySelectorAll("button[data-dim]").forEach(b => b.onclick = () => {
      const k = b.dataset.dim, v = +b.dataset.v;
      if (grade.dims[k] === v) delete grade.dims[k]; else grade.dims[k] = v;    // 再点一下取消
      dims.querySelectorAll(`button[data-dim="${k}"]`).forEach(x => x.classList.toggle("on", grade.dims[k] === +x.dataset.v));
    });
    dims.querySelectorAll("button[data-toggle]").forEach(b => b.onclick = () => {
      const box = b.parentElement.querySelector(".gdlevels"); if (!box) return;
      box.classList.toggle("hidden"); b.classList.toggle("open", !box.classList.contains("hidden"));
    });
    $("#g-comment").value = mine.comment || "";
    $("#g-err").classList.add("hidden");
    show("grade");
  }
  // 这张过程图拍在开画之后多久。别用 mm:ss：隔夜没关的 session 会写成「963:45」，没人读得出来
  const sinceStart = (ms) => ms == null ? ""
    : ms >= 3600000 ? `${Math.round(ms / 3600000)} 小时`
    : ms >= 60000 ? `${Math.round(ms / 60000)} 分钟`
    : `${Math.round(ms / 1000)} 秒`;
  async function saveGrade() {
    if (!grade) return;
    const dims = {}; Object.keys(grade.dims).forEach(k => { if (!grade.na.has(k)) dims[k] = grade.dims[k]; });
    const notes = {}; Object.keys(grade.notes).forEach(k => { if ((grade.notes[k] || "").trim()) notes[k] = grade.notes[k].trim(); });
    const comment = $("#g-comment").value.trim();
    const err = $("#g-err");
    const nMarks = Object.keys(grade.marks || {}).length;
    if (!Object.keys(dims).length && !comment && !Object.keys(notes).length && !nMarks) {
      err.textContent = "还没有填写评语。"; err.classList.remove("hidden"); return;
    }
    // 有过程图就至少写一条（写在哪张都行）
    const procKeys = [...$("#g-strip").querySelectorAll("input")].map(i => i.dataset.key);
    if (procKeys.length && !procKeys.some(k => notes[k])) {
      err.textContent = "请至少为一张过程图写一条简短评语。"; err.classList.remove("hidden"); return;
    }
    const btn = $("#btn-grade-save"); btn.disabled = true; err.classList.add("hidden");
    try {
      await api(`${API}/teacher/sessions/${encodeURIComponent(grade.sid)}/grade`, { method: "POST",
        body: JSON.stringify({ dims, comment, image_notes: notes, image_marks: grade.marks || {},
                              t_ms: Date.now() - grade.startedAt }) });
      grade = null;
      await openTab("grade");
    } catch (e) {
      err.textContent = errText(e); err.classList.remove("hidden");
    } finally { btn.disabled = false; }
  }
  $("#btn-grade-save").onclick = saveGrade;
  $("#btn-grade-back").onclick = () => { grade = null; openTab("grade"); };
  // 看大图
  const picModal = $("#pic-modal");
  // ---- 隐私政策：在应用里盖一层，不另开一个网页 ----
  // 链接的 href 留着 /privacy（没有 JS、长按分享、搜索引擎都还走得通），
  // 这里只是把点击接住。里面装的就是那一页本身，内容不抄第二遍。
  const privacySheet = $("#privacy-sheet");
  function openPrivacy() {
    const f = $("#privacy-frame");
    // 每次都重设 src：跟着应用当前的语言，顺便回到页首
    f.src = `/privacy?lang=${LANG === "en" ? "en" : "zh"}`;
    privacySheet.classList.remove("hidden");
  }
  function closePrivacy() { privacySheet.classList.add("hidden"); $("#privacy-frame").src = "about:blank"; }
  document.addEventListener("click", (e) => {
    const a = e.target.closest("[data-privacy]");
    if (!a) return;
    e.preventDefault();
    openPrivacy();
  });
  $("#btn-privacy-close").onclick = closePrivacy;

  // ---- 大图 + 老师在图上的标记 ----
  // 标记只住在老师这条 rating 里（image_marks），孩子的画面文件一个像素都不动，
  // 孩子那一侧也看不到。坐标按图归一化成 0–1：换屏幕、换缩放都落在同一处，
  // 也能和笔触坐标直接对上。传 key 才开标注；量表示例图没有 key，就是纯看图。
  let picKey = null, markTool = "arrow", markDrawing = null;
  const MARK_SVG = "http://www.w3.org/2000/svg";

  function openPic(url, key) {
    picKey = key || null;
    $("#pic-img").src = url;
    $("#picbar").classList.toggle("hidden", !picKey);
    picModal.classList.toggle("marking", !!picKey);
    picModal.classList.remove("hidden");
    const img = $("#pic-img");
    if (img.complete) renderMarks(); else img.onload = renderMarks;
  }
  function closePic() { picModal.classList.add("hidden"); picKey = null; markDrawing = null; }
  $("#btn-pic-close").onclick = closePic;
  picModal.onclick = (e) => { if (e.target === picModal) closePic(); };

  const marksOf = (key) => (grade && grade.marks && grade.marks[key]) || [];
  function setMarks(key, list) {
    if (!grade) return;
    grade.marks = grade.marks || {};
    if (list.length) grade.marks[key] = list; else delete grade.marks[key];
  }
  // 归一化 ←→ 屏幕像素：SVG 和图一样大，所以直接乘图的实际显示尺寸
  function picBox() { const r = $("#pic-img").getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left, top: r.top }; }
  function toNorm(e) {
    const b = picBox();
    return [Math.min(1, Math.max(0, (e.clientX - b.left) / (b.w || 1))),
            Math.min(1, Math.max(0, (e.clientY - b.top) / (b.h || 1)))];
  }
  function markPath(m, b) {
    const P = m.p.map(([x, y]) => [x * b.w, y * b.h]);
    if (m.t === "circle") {
      const [a, c] = [P[0], P[P.length - 1]];
      const el = document.createElementNS(MARK_SVG, "ellipse");
      el.setAttribute("cx", (a[0] + c[0]) / 2); el.setAttribute("cy", (a[1] + c[1]) / 2);
      el.setAttribute("rx", Math.abs(c[0] - a[0]) / 2); el.setAttribute("ry", Math.abs(c[1] - a[1]) / 2);
      el.setAttribute("fill", "none");
      return [el];
    }
    if (m.t === "arrow") {
      const [a, c] = [P[0], P[P.length - 1]];
      const line = document.createElementNS(MARK_SVG, "line");
      line.setAttribute("x1", a[0]); line.setAttribute("y1", a[1]);
      line.setAttribute("x2", c[0]); line.setAttribute("y2", c[1]);
      // 箭头自己画：marker 在不同引擎里继承描边的方式不一样，两条线最稳
      const ang = Math.atan2(c[1] - a[1], c[0] - a[0]);
      const len = Math.min(22, Math.max(10, Math.hypot(c[0] - a[0], c[1] - a[1]) * 0.25));
      const head = document.createElementNS(MARK_SVG, "polyline");
      const p1 = [c[0] - len * Math.cos(ang - 0.42), c[1] - len * Math.sin(ang - 0.42)];
      const p2 = [c[0] - len * Math.cos(ang + 0.42), c[1] - len * Math.sin(ang + 0.42)];
      head.setAttribute("points", `${p1[0]},${p1[1]} ${c[0]},${c[1]} ${p2[0]},${p2[1]}`);
      head.setAttribute("fill", "none");
      return [line, head];
    }
    const pl = document.createElementNS(MARK_SVG, "polyline");
    pl.setAttribute("points", P.map(q => `${q[0]},${q[1]}`).join(" "));
    pl.setAttribute("fill", "none");
    return [pl];
  }
  function renderMarks() {
    const svg = $("#pic-marks"); if (!svg) return;
    const b = picBox();
    svg.setAttribute("width", b.w); svg.setAttribute("height", b.h);
    svg.innerHTML = "";
    if (!picKey) return;
    const all = marksOf(picKey).concat(markDrawing ? [markDrawing] : []);
    all.forEach(m => markPath(m, b).forEach(el => {
      // 每一笔画两遍：底下一道白的描边，画面再花也看得见
      const halo = el.cloneNode(true);
      halo.setAttribute("class", "mk-halo"); svg.appendChild(halo);
      el.setAttribute("class", "mk"); svg.appendChild(el);
    }));
  }
  window.addEventListener("resize", () => { if (!picModal.classList.contains("hidden")) renderMarks(); });

  $("#pic-stage").addEventListener("pointerdown", (e) => {
    if (!picKey || e.button) return;
    e.preventDefault();
    $("#pic-stage").setPointerCapture(e.pointerId);
    markDrawing = { t: markTool, p: [toNorm(e)] };
    renderMarks();
  });
  $("#pic-stage").addEventListener("pointermove", (e) => {
    if (!markDrawing) return;
    const q = toNorm(e);
    if (markDrawing.t === "free") markDrawing.p.push(q);
    else markDrawing.p[1] = q;
    renderMarks();
  });
  const endMark = () => {
    if (!markDrawing) return;
    const m = markDrawing; markDrawing = null;
    // 手抖点一下不算一笔
    const far = m.p.length > 1 && Math.hypot(m.p[m.p.length - 1][0] - m.p[0][0], m.p[m.p.length - 1][1] - m.p[0][1]) > 0.015;
    if (far) setMarks(picKey, marksOf(picKey).concat([m]));
    renderMarks(); paintMarkCounts();
  };
  $("#pic-stage").addEventListener("pointerup", endMark);
  $("#pic-stage").addEventListener("pointercancel", endMark);

  $("#picbar").querySelectorAll("button[data-mark]").forEach(b => b.onclick = () => {
    markTool = b.dataset.mark;
    $("#picbar").querySelectorAll("button[data-mark]").forEach(x => x.classList.toggle("on", x === b));
  });
  $("#btn-mark-undo").onclick = () => { setMarks(picKey, marksOf(picKey).slice(0, -1)); renderMarks(); paintMarkCounts(); };
  $("#btn-mark-clear").onclick = () => { setMarks(picKey, []); renderMarks(); paintMarkCounts(); };

  // 打分屏上的小角标：哪张图标过、标了几处——老师合上大图之后还认得出来
  function paintMarkCounts() {
    document.querySelectorAll("#view-grade [data-mark-count]").forEach(el => {
      const n = marksOf(el.dataset.markCount).length;
      el.textContent = n ? `标了 ${n} 处` : "";
      el.classList.toggle("hidden", !n);
    });
  }

  // ---- 评分参考 ----
  // KidsArtBench（EACL 2026）的九维五档量表原文 + 中译、1,046 幅作品里专家打分的分布、评语示范。
  // 内容全在 scoring/levels.py，这里只排版。中英两份都在响应里，按 LANG 挑，不走 en.js。
  let rubricData = null;
  async function loadRubric() {
    if (rubricData) return rubricData;
    try { rubricData = await api(`${API}/teacher/rubric`); } catch (e) { return { dimensions: {} }; }
    return rubricData;
  }
  const rbText = o => (o && (LANG === "en" ? o.en : o.zh)) || (o || {}).zh || "";
  async function openRubric() {
    const rb = await loadRubric();
    if (!rb.categories) { alert("加载失败。"); return; }
    const byKey = {}; ((grade && grade.dimsMeta) || []).forEach(d => { byKey[d.key] = d; });
    const nameOf = k => dimName(byKey[k] || DIM_META[k] || { zh: k });
    const dimCard = (k) => {
      const d = rb.dimensions[k]; if (!d) return "";
      return `<article class="rb-dim" id="rb-dim-${k}">
        <h3>${escapeHtml(nameOf(k))}<small>${escapeHtml(LANG === "en" ? "" : ((byKey[k] || DIM_META[k] || {}).en || ""))}</small></h3>
        <p class="rb-crit">${escapeHtml(rbText(d.criterion))}</p>
        <div class="rb-levels">${d.levels.map(l => `<div class="rb-level"><b>${l.score}</b><span>${escapeHtml(rbText(l))}</span></div>`).join("")}</div>
      </article>`;
    };
    // 示范：最终图一段完整评语（带九维分），过程图各一句短评——和老师要写的两样一一对应
    const exs = rb.examples || {};
    const fin = exs.final;
    const finalCard = !fin ? "" : `<article class="rb-ex">
        <button type="button" class="rb-ex-img" data-url="${fin.image}"><img src="${fileUrl(fin.image)}" alt=""></button>
        <div class="rb-ex-body">
          <div class="rb-chips">${Object.entries(fin.scores || {}).map(([k, v]) => `<span class="rb-chip">${escapeHtml(nameOf(k))} <b>${v}</b></span>`).join("")}</div>
          <blockquote>${escapeHtml(rbText(fin.comment)).replace(/\n/g, "<br>")}</blockquote>
          ${fin.caption ? `<p class="rb-cap">${escapeHtml(rbText(fin.caption))}</p>` : ""}
        </div>
      </article>`;
    const procCard = !(exs.process || []).length ? "" : `<article class="rb-ex rb-proc">${exs.process.map(e =>
      `<div class="rb-note"><span>${escapeHtml(rbText(e.title))}</span><blockquote>${escapeHtml(rbText(e.note))}</blockquote></div>`).join("")}</article>`;
    // 九维直接列，不分组、不带分布（用户 2026-09-30：小栏没必要；分布会让老师先入为主）
    $("#rb-body").innerHTML = `
      <section class="rb-cat">${rb.categories.flatMap(c => c.dims).map(dimCard).join("")}</section>
      <section class="rb-cat"><h2>最终作品评语</h2>${finalCard}</section>
      <section class="rb-cat"><h2>过程图评语</h2>${procCard}</section>`;
    $("#rb-body").querySelectorAll(".rb-ex-img").forEach(b => b.onclick = () => openPic(fileUrl(b.dataset.url)));
  }
  // 维度名的 zh/en：打分屏拿到的 dimensions 里有；没进过打分屏就用这份（和 scoring/base.py 一致）
  const DIM_META = { realism: { zh: "写实", en: "Realism" }, deformation: { zh: "变形", en: "Deformation" },
    imagination: { zh: "想象", en: "Imagination" }, color_richness: { zh: "色彩丰富", en: "Color Richness" },
    color_contrast: { zh: "色彩对比", en: "Color Contrast" }, line_combination: { zh: "线条组合", en: "Line Combination" },
    line_texture: { zh: "线条质感", en: "Line Texture" }, picture_organization: { zh: "画面组织", en: "Picture Organization" },
    transformation: { zh: "转化", en: "Transformation" } };

  // ===== 做一幅画的六步：顶栏上一条细进度条 =====
  // 闯关地图搬到首页去了——那儿才该热闹。一次创作的过程条只需要回答一件事：还剩几步。
  const ALL_STAGES = [
    { key: "quest",  name: "出发" },
    { key: "intent", name: "心愿" },
    { key: "draw",   name: "画画" },
    { key: "result", name: "彩点说" },
    { key: "evolve", name: "进化" },
    { key: "final",  name: "成果" },
  ];
  /** The stations this condition actually visits: with no feedback there is no
   *  支招 and no 进化, and a bar that promises steps the child can never reach
   *  is telling them they failed at something. */
  function flowStages() {
    const quiet = state.condition && state.condition.feedback_source !== "ai";
    // 简单版没有心愿那一站，条上也别数它
    return ALL_STAGES.filter(s => !(quiet && (s.key === "result" || s.key === "evolve")) && !(isSimple() && s.key === "intent")
      && !(revisionOff() && s.key === "evolve"));   // 首访默认不开修改轮：条上也别数它
  }
  function renderFlow(currentKey) {
    const bar = $("#flow"); if (!bar) return;
    const STAGES = flowStages();
    const idx = STAGES.findIndex(s => s.key === currentKey);
    bar.classList.toggle("hidden", idx < 0);
    if (idx < 0) return;
    $("#flow-fill").style.width = `${((idx + 1) / STAGES.length) * 100}%`;
    $("#flow-step").textContent = `${STAGES[idx].name} · ${idx + 1}/${STAGES.length}`;
    const sp = $("#flow-sprite");
    // 整只，不用头部特写：特写那张把拿铅笔的手裁掉了一截，用户 2026-10-05 看成「精灵被截取」
    paintBuddy(sp, currentKey === "final" ? "happy" : "normal", buddyColor(), "fig");
  }

  // ---------- views ----------
  // 四个 tab 是四块独立的界面；做任务时导航整个收起来，只剩画画。
  const VIEWS = ["welcome", "world", "quest", "dex", "buddy", "sessions", "intent", "draw", "result", "survey", "final",
                 "teacher", "grade", "rubric", "class"];
  /** 现在显示的是哪一屏。启动时用来判断「人是不是已经自己走开了」。 */
  const curView = () => VIEWS.find(v => !$(`#view-${v}`).classList.contains("hidden")) || "";
  const TAB_VIEW = { map: "quest", dex: "dex", buddy: "buddy", me: "sessions", grade: "teacher", rubric: "rubric", class: "class" };
  const VIEW_TAB = { world: "map", quest: "map", dex: "dex", buddy: "buddy", sessions: "me", teacher: "grade", grade: "grade", rubric: "rubric", class: "class" };
  const TITLES = { world: "彩点的画室", quest: "任务", dex: "画廊", buddy: "彩点", sessions: "我的", teacher: "评分", grade: "评分", rubric: "评分参考", class: "课堂" };
  const VIEW_ROLE = { draw: "normal", result: "happy", survey: "encourage" };
  function show(name) {
    // 离开一屏就取消这一屏没结束的回应：精灵始终回应当前页面，不是迟到的上一条
    // （下一屏的精灵是在 show 之前画好的，那一只的庆祝要留着）
    if (cheer && !$(`#view-${name}`).contains(cheer.el)) buddyCheerStop();
    if (name !== "draw") { clearTimeout(quietTimer); document.body.classList.remove("painting"); }
    VIEWS.forEach(v => $(`#view-${v}`).classList.toggle("hidden", v !== name));
    const role = name === "final" ? (state.revised ? "encourage" : "normal") : VIEW_ROLE[name];
    if (role) mascotLog(role, name === "draw" ? "companion_quiet" : "companion", "view", { view: name });
    native("keepAwake", { on: name === "draw" });     // 画着画的时候屏幕别自己暗下去
    const tab = VIEW_TAB[name];
    document.body.classList.toggle("inflow", !tab);
    document.body.classList.toggle("welcome", name === "welcome");   // 门口：连顶栏都没有
    // 每块 tab 有自己的空气颜色：切 tab 像换了个房间，而不是换了一页文档。
    // 具体的色值在 CSS 里（body[data-room]），这里只说现在在哪个房间。
    document.body.dataset.room = tab || (name === "draw" ? "draw" : name === "welcome" ? "map" : "flow");
    document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
    $("#appbar-title").classList.toggle("hidden", !tab);
    if (tab) $("#appbar-title").textContent = TITLES[name];
    // 顶栏的彩点头像：在地图上才出现，点它回到世界
    const av = $("#btn-world");
    if (av) {
      av.classList.toggle("hidden", name !== "quest");
      // 整只，不是硬裁的头：头像那张的底边切平，放在圆里像缺了一块
      if (name === "quest") paintBuddy($("#avatar-sprite"), "normal", buddyColor(), "fig");
    }
    // 返回键归顶栏管：哪个流程界面，用哪个已有的返回逻辑
    $("#btn-back-quest").classList.toggle("hidden", name !== "intent");
    $("#btn-back-draw").classList.toggle("hidden", name !== "draw");
    const stage = tab ? "" : name === "draw" ? (state.phase === "after" ? "evolve" : "draw")
      : name === "survey" ? "final" : name;
    renderFlow(stage);
    window.scrollTo(0, 0);
    // 画布的像素上限和笔尖预览都只有在这一屏真的显示出来之后才量得到
    // （hidden 的时候 clientWidth/Height 全是 0）。上面那行 classList 已经把它
    // 显示出来了，所以这里**同步**量——不能丢给 rAF：那样画布会在创作屏画出来
    // 之后再改一次尺寸，那一帧里落的笔坐标就是偏的。机器慢的时候这个窗口是真的
    // 能被撞上（满负载跑测试时抓到过一次，第一笔从 200 偏到了 172.5）。
    if (name === "draw") { setBrief(lsGet(BRIEF_KEY) === "1", false); fitCanvas(); paintNib(); }
    // 地图藏着的时候 getBoundingClientRect 全是 0，小路要在它真的显示出来之后画
    if (name === "quest") { renderClassTasks(); paintMapPath(); }
    else if (state.ctUndo || state.dailyUndo) {        // 离开任务页：「放回来」那一句不跟着留
      state.ctUndo = state.dailyUndo = null; const u = document.querySelector("#quest-grid .ct-undo"); if (u) u.remove();
    }
  }
  async function openTab(tab) {
    let view = TAB_VIEW[tab] || "quest";
    // 老师评到一半去看了参考：点回「打分」回到那张，不是列表（列表要按打分屏的返回箭头）
    if (tab === "grade" && grade) { show("grade"); return; }
    // 第一次进来先见彩点：它带着自己的属性，然后才是世界和任务
    if (view === "quest" && !state.entered && state.condition.ui !== "quiet") {
      await renderWorld(); view = "world";
    }
    show(view);
    // 每块界面自己去取自己的数据，进哪块取哪块
    if (view === "dex") { await loadCollection(); await renderWall(); }
    else if (view === "buddy") { await renderBadgeWall(); await renderGrowth(); }
    else if (view === "sessions") await loadSessions();
    else if (view === "teacher") await loadTeacherList();
    else if (view === "rubric") await openRubric();
    else if (view === "class") await openClass();
  }
  document.querySelectorAll(".tab").forEach(b => { b.onclick = () => openTab(b.dataset.tab); });
  // 等待层上是「想一想」的彩点：这是真的在等一个请求，不是装饰
  const overlay = (text) => {
    $("#overlay").classList.toggle("hidden", !text);
    if (!text) return;
    $("#overlay-text").textContent = text;
    paintBuddy($("#overlay-sprite"), "thinking", buddyColor(), "fig");
    mascotLog("thinking", "waiting", "request");
  };

  // ---------- 被选为优秀作品：先问本人 ----------
  // `share_consent` 回答的是「我的画可不可以被人看见」，画之前就冻结了。
  // 被单独挑出来当优秀作品是另一个问题、针对另一个东西——**这一张**，挂在大家面前。
  // 所以老师的挑选只是一个提议，答应了才展出，而且随时能收回来。
  let featuredQueue = [];
  async function checkFeatured() {
    if (state.condition.ui === "quiet") return;
    try {
      const r = await api(`${API}/participants/${encodeURIComponent(savedPid() || " ")}/featured?${whoQuery()}`);
      featuredQueue = r.pending || [];
    } catch (e) { return; }
    showNextFeatured();
  }
  function showNextFeatured() {
    const m = $("#featured-modal");
    const item = featuredQueue[0];
    if (!item) { m.classList.add("hidden"); return; }
    // 挑中的可能是老师，也可能是每天自动轮到的那一批（by = curator/...）。
    // 自动那批不说「老师说」——它没在评价这张画，只是把它排到了今天。
    const auto = (item.by || "").startsWith("curator/");
    const buddy = (item.by || "").startsWith("buddy/");
    $("#featured-title").textContent = buddy ? `${buddyName()}想把你推荐到展览馆里` : auto ? "今天展出你的作品" : "老师选中了你的一幅作品";
    $("#featured-note").textContent = buddy
      ? `你画得好棒！要把《${item.title}》放到大家的画廊吗？`
      : auto
      ? `你的《${item.title}》今天在大家的画廊展出。` + (item.note ? `老师的评语是：「${item.note}」` : "")
      : item.note ? `老师的评语：「${item.note}」` : `老师选中了你的《${item.title}》。`;
    $("#featured-img").src = fileUrl(item.image);
    m.classList.remove("hidden");
  }
  async function answerFeatured(accept) {
    const item = featuredQueue.shift();
    $("#featured-modal").classList.add("hidden");
    if (!item) return;
    try {
      await api(`${API}/sessions/${item.session_id}/featured?${whoQuery()}`,
        { method: "POST", body: JSON.stringify({ accept: !!accept }) });
    } catch (e) { /* 下次再问 */ }
    showNextFeatured();
  }
  $("#btn-featured-yes").onclick = () => answerFeatured(true);
  $("#btn-featured-no").onclick = () => answerFeatured(false);

  // ---------- 世界入口 ----------
  // 游戏的开场：先看见这只精灵和它身上的九个属性，再进世界，再挑任务。
  // 属性不是分数——它长在「练过什么」上：做一个训练某维度的任务，那一格就涨。
  // 没画过画的时候它是灰的，这是设定的一部分：孩子用的颜色把它点亮。
  /** 封面上的彩点，用本机已经知道的东西先画一版：别让它空着等网络回来。 */
  function paintWorldLocal() {
    const sp = $("#world-sprite"); if (!sp) return;
    const col = state.worldColor || "#cfcbc4";
    paintBuddy(sp, "normal", col, true);
    sp.classList.toggle("grey", !state.worldColor);
  }
  async function renderWorld() {
    const sp = $("#world-sprite"); if (!sp) return;
    paintWorldLocal();
    let g = null;
    try {
      g = await api(`${API}/participants/${encodeURIComponent(savedPid() || " ")}/growth?${whoQuery()}`);
    } catch (e) { /* 离线就当还没点亮 */ }
    const lit = !!(g && g.n_tasks);
    const best = lit ? Object.entries(g.dims).sort((a, b) => b[1].practice - a[1].practice)[0] : null;
    const col = lit && best && best[1].practice ? FAMILIES[DIM_FAMILY[best[0]]].color : "#cfcbc4";
    state.worldColor = col;
    // 大图只有常态这一张：用户给的 large_happy 那版脸是坏的（见 art/buddy/README.md），
    // 等重出一版再按 total_level 换表情。小图标两种表情都齐了。
    paintBuddy(sp, "normal", col, true);
    sp.classList.toggle("grey", !lit);

    // 封面这张照片的饱和度就是进度：九处里还原了几处，颜色就回来几成。
    // 数据还是九维（dims[key].level > 0 算一处），只是门口不再摆成九个东西。
    const on = CHART_ORDER.filter(k => lit && (g.dims[k] || {}).level > 0).length;
    const p = on / CHART_ORDER.length;
    // 身后那圈光 = 彩点当前的颜色，练到的项数决定它有多亮
    const cover = $(".cover");
    if (cover) {
      cover.style.setProperty("--glow", col);
      cover.style.setProperty("--glow-a", (0.1 + 0.34 * p).toFixed(2));
    }
    $(".world").classList.toggle("lit", on > 0);
    // 封面不再有等级、进度条和说明文字（2026-09-26 用户定的简约风）：
    // 进度只体现在精灵的颜色和身后那圈光的亮度上，九维数据一个字段没少。
  }

  // ---------- 第一次进来的导览 ----------
  // 不是一页一页讲完再放人进来：**暗掉全屏，只把正在说的那个东西留在亮处**，
  // 旁边一句话指着它。一句一个按钮，说完就走。
  // 说明只说一次，所以界面上不再挂常驻的小字。
  // 彩点在别处一直是第一人称（「我还没有名字呢…」「选个颜色，我就变成它！」），
  // 导览原来却用第三人称介绍它——一上来就把角色说没了。统一成它自己开口。
  const TOUR = [
    { sel: "#world-sprite",    text: "我是彩点。你换颜色，我身上的颜料也会跟着变。" },
    { sel: "#btn-rename",      text: "点这支笔，可以给我起个名字。" },
    { sel: "#btn-enter-world", text: "去看看任务。", after: () => enterWorld() },
    { sel: "#quest-grid .quest-card", text: "这里有不同的绘画任务，选一个你想画的。" },
    { sel: ".tab[data-tab='dex']", text: "你画过的作品都在画廊里。",
      after: () => openTab("buddy") },
    // 指着**真的那一枚**，不是画一个例子给他看。这一枚一打开就有，
    // 所以第一次进来的孩子在这一步一定看得到东西。
    { sel: "#badge-wall .badge", text: "这里是徽章墙，你已经有第一枚徽章了。",
      after: () => openTab("map") },
  ];
  let tourAt = 0, tourOn = false;
  const tourEl = $("#tour");
  function placeTour() {
    const step = TOUR[tourAt];
    const t = document.querySelector(step.sel);
    if (!t) return nextTour(true);
    const r = t.getBoundingClientRect();
    const pad = 10, vw = innerWidth, vh = innerHeight;
    const hole = $("#tour-hole");
    hole.style.left = (r.left - pad) + "px";
    hole.style.top = (r.top - pad) + "px";
    hole.style.width = (r.width + pad * 2) + "px";
    hole.style.height = (r.height + pad * 2) + "px";
    // 圆的东西给圆洞，方的给圆角方洞——洞的形状要跟按钮长得一样
    const square = Math.abs(r.width - r.height) / Math.max(r.width, r.height) < 0.25;
    hole.style.borderRadius = square ? "999px" : "26px";

    $("#tour-text").textContent = step.text;
    $("#tour-dots").innerHTML = TOUR.map((_, i) => `<i class="${i === tourAt ? "on" : ""}"></i>`).join("");
    $("#btn-tour-next").textContent = tourAt === TOUR.length - 1 ? "开始画" : "下一步";
    const tip = $("#tour-tip");
    tip.style.visibility = "hidden"; tip.style.left = "0px"; tip.style.top = "0px";
    requestAnimationFrame(() => {
      const tr = tip.getBoundingClientRect();
      const below = r.bottom + pad + 14 + tr.height < vh - 8;
      const top = below ? r.bottom + pad + 14 : Math.max(12, r.top - pad - 14 - tr.height);
      const left = Math.min(Math.max(12, r.left + r.width / 2 - tr.width / 2), vw - tr.width - 12);
      tip.style.left = left + "px";
      tip.style.top = top + "px";
      tip.classList.toggle("up", !below);
      tip.style.setProperty("--arrow", (r.left + r.width / 2 - left) + "px");
      tip.style.visibility = "visible";
    });
  }
  function nextTour(skipAfter) {
    const step = TOUR[tourAt];
    if (!skipAfter && step && step.after) { try { step.after(); } catch (e) { /* 走不通就往下 */ } }
    if (tourAt >= TOUR.length - 1) return endTour();
    tourAt++;
    setTimeout(placeTour, 220);          // 等视图切过去再定位
  }
  function startTour() {
    tourAt = 0; tourOn = true;
    tourEl.classList.remove("hidden");
    setTimeout(placeTour, 60);
  }
  function endTour() {
    tourOn = false;
    tourEl.classList.add("hidden");
    try { localStorage.setItem(TOUR_KEY, "1"); } catch (e) { /* 无所谓 */ }
    checkFeatured();
  }
  $("#btn-tour-next").onclick = () => nextTour(false);
  $("#btn-tour-skip").onclick = endTour;
  $("#btn-guide-again").onclick = () => { show("world"); renderWorld().then(startTour); };

  // ---------- 课后问卷：Post-use Structured Questionnaire ----------
  // 题目在服务器 post_use.py，/api/config 的 post_use 发过来：六道「同意不同意」（五个词 + 「没用过 / 说不清」）、
  // 两道单选、一道多选（F/G 和别的互斥）、一道写一写。都可以跳过；有没答的在卡里问一句再交。
  // 交上去存服务器，和账号 / 设备对上，研究员从 /opinions 看。
  const opinionModal = $("#opinion-modal");
  const opinion = { answers: {}, openedAt: 0 };
  function renderOpinion() {
    const def = state.cfg.post_use; if (!def) return;
    opinion.answers = {};
    const body = $("#opinion-body");
    const parts = Object.fromEntries(def.parts.map(pt => [pt.key, pt.zh]));
    let lastPart = "";
    // 年龄：登录着以账号为准（服务器按令牌取）；没登录或账号没填，问卷开头问一句
    const knownAge = state.account && state.account.age != null;
    const ageItem = knownAge ? "" : `<div class="pu-item pu-age" data-id="age"><div class="pu-q">你几岁？</div>
      <input id="opinion-age" class="pin" type="text" inputmode="numeric" maxlength="2" autocomplete="off" placeholder="年龄"></div>`;
    body.innerHTML = ageItem + def.items.map(it => {
      const head = it.part !== lastPart ? `<h4 class="pu-part">${escapeHtml(parts[it.part] || "")}</h4>` : "";
      lastPart = it.part;
      let ctl = "";
      if (it.type === "likert") {
        ctl = `<div class="pu-scale">${def.likert.map(l => `<button type="button" data-v="${l.value}">${escapeHtml(l.zh)}</button>`).join("")}</div>
          <button type="button" class="pu-na" data-v="${def.na.key}">${escapeHtml(def.na.zh)}</button>`;
      } else if (it.type === "single" || it.type === "multi") {
        ctl = `<div class="pu-opts">${it.options.map(o => `<button type="button" data-v="${o.key}">${escapeHtml(o.zh)}</button>`).join("")}</div>`;
      } else {
        ctl = `<textarea rows="3" data-open="1"></textarea>`;
      }
      return `${head}<div class="pu-item" data-id="${it.id}" data-type="${it.type}" data-ex="${(it.exclusive || []).join(",")}">
        <div class="pu-q">${escapeHtml(it.zh)}</div>${ctl}</div>`;
    }).join("");
    const ageIn = $("#opinion-age");
    if (ageIn) ageIn.oninput = () => { ageIn.value = ageIn.value.replace(/\D/g, "").slice(0, 2); };
    body.querySelectorAll(".pu-item[data-type]").forEach(row => {
      const id = row.dataset.id, type = row.dataset.type, ex = row.dataset.ex ? row.dataset.ex.split(",") : [];
      const paint = () => {
        const v = opinion.answers[id];
        row.querySelectorAll("button").forEach(b => b.classList.toggle("active",
          type === "multi" ? (v || []).includes(b.dataset.v) : String(v) === b.dataset.v));
      };
      row.querySelectorAll("button").forEach(b => b.onclick = () => {
        const k = b.dataset.v;
        if (type === "multi") {
          let cur = opinion.answers[id] || [];
          if (cur.includes(k)) cur = cur.filter(x => x !== k);
          else if (ex.includes(k)) cur = [k];                  // 「不希望」「不确定」单独成答案
          else cur = cur.filter(x => !ex.includes(x)).concat(k);
          if (cur.length) opinion.answers[id] = cur; else delete opinion.answers[id];
        } else {
          const val = type === "likert" && k !== "na" ? +k : k;
          if (opinion.answers[id] === val) delete opinion.answers[id]; else opinion.answers[id] = val;   // 再点一下取消
        }
        paint();
      });
      const ta = row.querySelector("textarea");
      if (ta) ta.oninput = () => { if (ta.value.trim()) opinion.answers[id] = ta.value.trim(); else delete opinion.answers[id]; };
    });
  }
  const opinionConfirm = (on) => {
    $("#opinion-actions").classList.toggle("hidden", on);
    $("#opinion-confirm").classList.toggle("hidden", !on);
  };
  $("#btn-opinion").onclick = () => {
    $("#opinion-err").classList.add("hidden");
    opinionConfirm(false);
    renderOpinion();
    opinion.openedAt = Date.now();
    opinionModal.classList.remove("hidden");
    opinionModal.querySelector(".modal-card").scrollTop = 0;
  };
  $("#btn-opinion-cancel").onclick = () => opinionModal.classList.add("hidden");
  async function sendOpinion() {
    const err = $("#opinion-err"), def = state.cfg.post_use;
    const btn = $("#btn-opinion-send"), btn2 = $("#btn-opinion-send-anyway"); btn.disabled = btn2.disabled = true;
    try {
      const ageIn = $("#opinion-age"), askedAge = ageIn ? parseInt(ageIn.value, 10) : NaN;
      await api(`${API}/opinions`, { method: "POST", body: JSON.stringify({
        answers: opinion.answers, instrument: def.instrument, fill_ms: Date.now() - opinion.openedAt,
        age: askedAge >= 3 && askedAge <= 99 ? askedAge : null,
        account_id: accountId(), anon_id: state.anonId, participant_id: savedPid(), lang: LANG }) });
      opinionModal.classList.add("hidden");
      alert("收到了，谢谢你。");
    } catch (e) { opinionConfirm(false); err.textContent = errText(e); err.classList.remove("hidden"); }
    finally { btn.disabled = btn2.disabled = false; }
  }
  $("#btn-opinion-send").onclick = () => {
    const err = $("#opinion-err"), def = state.cfg.post_use;
    const n = Object.keys(opinion.answers).length;
    if (!n) { err.textContent = "还没有回答任何一题。"; err.classList.remove("hidden"); return; }
    err.classList.add("hidden");
    const left = def.items.length - n;
    if (!left) return sendOpinion();
    $("#opinion-confirm-text").textContent = `还有 ${left} 题没答`;
    opinionConfirm(true);
    $("#opinion-confirm").scrollIntoView({ block: "nearest" });
  };
  $("#btn-opinion-back").onclick = () => opinionConfirm(false);
  $("#btn-opinion-send-anyway").onclick = sendOpinion;
  window.addEventListener("resize", () => { if (tourOn) placeTour(); });
  // 转屏、分屏、收起侧栏——地方都挪了，小路得跟着重画
  let mapPathTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(mapPathTimer);
    mapPathTimer = setTimeout(() => { if (!$("#view-quest").classList.contains("hidden")) paintMapPath(); }, 120);
  });
  // 记录带版本号：导览换过一次（从一叠讲解页换成聚光灯），那些在旧版本上点过
  // 「看过了」的设备必须再看一次新的——否则改了等于没改。
  const TOUR_KEY = "artquest.tour/2";
  // 导览是彩点带着走的。研究组里彩点不出场（dialogue_mode none）就不自动放——不然每个被试进来都得先点「跳过」；
  // 网址上 ?tour=0 也行。「我的 → 再看一次导览」照旧能手动看。
  const tourOff = () => params.get("tour") === "0" || !!(state.study && (state.condition || {}).dialogue_mode === "none");
  const guideSeen = () => { if (tourOff()) return true; try { return localStorage.getItem(TOUR_KEY) === "1"; } catch (e) { return true; } };

  // ---------- 门口 ----------
  // 第一次打开只问一件事：你叫什么。名字 + 四位暗号，画过的画就跟着人走，
  // 换台设备也认得你。不是登录墙——「先随便看看」照样能画，只是画留在这台设备上。
  // 问过一次就不再拦（不管他选了哪个）；登录着的设备根本不会到这儿。
  const WELCOME_KEY = "artquest.acct_prompted";
  // 从 /teacher 打开：门口是老师的登录/注册，不给「跳过」，注册默认老师。同一份 app，只是入口不同。
  const TEACHER_ENTRANCE = location.pathname.replace(/\/+$/, "") === "/teacher";
  if (TEACHER_ENTRANCE) {
    document.body.classList.add("teacher-entrance");
    const sub = $("#welcome-sub"); if (sub) sub.classList.remove("hidden");
    $("#link-teacher")?.classList.add("hidden"); $("#link-student")?.classList.remove("hidden");   // .hidden 是 !important，CSS 压不过
    const r = $("#btn-welcome-register"), l = $("#btn-welcome-login");
    if (r) r.textContent = "老师注册";
    if (l) { l.textContent = "老师登录"; l.classList.remove("ghost"); l.classList.add("primary", "big", "clay"); r.classList.remove("primary", "big", "clay"); r.classList.add("ghost"); }
  }
  const welcomeSeen = () => { try { return localStorage.getItem(WELCOME_KEY) === "1"; } catch (e) { return true; } };
  let welcomeOn = false;
  // 门口的彩点和界面里别处的是同一套立绘（paintBuddy）。
  // 这里额外接一件事：戳一下它会弹一下。动画跑完摘掉类，所以能连着戳。
  // 所有精灵都能戳：戳一下压扁再弹回来（封面那只的 Q 弹）。用户 2026-10-04：「所有小精灵出现都让他们可以 Q 弹」。
  // 事件挂在 document 上，后来渲染出来的也管；动画跑完摘掉类，所以能连着戳。
  document.addEventListener("pointerdown", (e) => {
    const sp = e.target.closest && e.target.closest(".sprite");
    if (!sp) return;
    sp.classList.remove("poke");
    void sp.offsetWidth;                 // 强制回流，不然连着戳第二下不会重播
    sp.classList.add("poke");
  });
  document.addEventListener("animationend", (e) => {
    if (e.animationName === "hero-poke" && e.target.classList) e.target.classList.remove("poke");
  });
  function paintWelcome() {
    const sp = $("#welcome-sprite"); if (!sp) return;
    if (!sp.firstChild) paintBuddy(sp, "normal", buddyColor(), true);
  }
  async function finishWelcome() {
    welcomeOn = false;
    try { localStorage.setItem(WELCOME_KEY, "1"); } catch (e) { /* 无所谓 */ }
    await renderWorld(); show("world");
    if (!guideSeen() && state.condition.ui !== "quiet") startTour();
    else checkFeatured();
  }
  // 切语言：两个钮显示的是**另一种**语言的名字（在中文界面上写 English，反之写 中文），
  // 这是「切到哪儿去」而不是「现在是哪儿」，孩子一眼就懂。整页重载。
  // 钮上写的是**现在**的语言，点开是一张选择框（中文 / English，当前那个带钩），
  // 选了另一个才换页——用户要的是「选一下」，不是「点一下就跳」。
  const LANG_NAMES = { zh: "中文", en: "English" };
  const langModal = $("#lang-modal");
  ["#btn-lang-welcome", "#btn-lang-me"].forEach(sel => {
    const b = $(sel); if (!b) return;
    (b.querySelector("#lang-me-label") || b).textContent = LANG_NAMES[LANG] || LANG;
    b.onclick = () => {
      langModal.querySelectorAll("[data-lang]").forEach(o => o.classList.toggle("on", o.dataset.lang === LANG));
      langModal.classList.remove("hidden");
    };
  });
  langModal.querySelectorAll("[data-lang]").forEach(o => o.onclick = () => {
    const to = o.dataset.lang;
    langModal.classList.add("hidden");
    if (to === LANG) return;
    logEvent && logEvent("UI_LANG_SWITCH", { from: LANG, to });
    window.I18N.set(to);
  });
  $("#btn-lang-cancel").onclick = () => langModal.classList.add("hidden");
  // 「简单版 / 完整版」的选择框 2026-10-12 删了：只剩简单版，没有东西可选
  langModal.onclick = (e) => { if (e.target === langModal) langModal.classList.add("hidden"); };
  $("#btn-welcome-register").onclick = () => openAcct("register");
  $("#btn-welcome-login").onclick = () => openAcct("login");
  $("#btn-welcome-skip").onclick = finishWelcome;

  function enterWorld() {
    state.entered = true;
    try { sessionStorage.setItem("artquest.entered", "1"); } catch (e) { /* 无所谓 */ }
    show("quest");
  }
  $("#btn-enter-world").onclick = enterWorld;
  $("#btn-rename").onclick = askBuddyName;
  $("#btn-name-cancel").onclick = () => $("#name-modal").classList.add("hidden");
  $("#btn-name-save").onclick = () => {
    setBuddyName($("#buddy-name-input").value);
    $("#name-modal").classList.add("hidden");
    renderWorld();
  };
  $("#buddy-name-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#btn-name-save").click();
  });
  $("#btn-world").onclick = async () => { await renderWorld(); show("world"); };

  // ---------- mission glyphs ----------
  // Line glyphs instead of emoji: emoji render differently on every platform,
  // carry someone else's visual language, and several of the families had no
  // emoji that meant the right thing. These are drawn in the family's own
  // colour via currentColor, so the map reads as one set.
  const GLYPHS = {
    // 一张纸，一道从纸里画到纸外的笔迹——「想画什么画什么」。
    // 这儿原来直接借用了 ICONS.palette，但那是**工具箱里的图标**：
    // 三颗实心圆点在一圈描边里，摆进这十个字形中间一眼就看得出不是一套
    // （其余九个都是轮廓为主、最多一两个小实心点的「地方」）。
    M0: '<path d="M5.4 4.4a1 1 0 0 1 1-1h6.6l4.6 4.6v11.6a1 1 0 0 1-1 1H6.4a1 1 0 0 1-1-1Z"/><path d="M12.8 3.6v4.2h4.6"/><path d="M8.2 16.2c1.5-4.4 3.1-4.4 4.3 0 .8 2.8 1.9 2.8 2.7 0"/>',
    // a framed picture with a crack through it
    M1: '<rect x="3.6" y="4.6" width="16.8" height="14.8" rx="1.6"/><path d="M9.2 19.4 11 13.2 8.6 11.4 12.6 4.6"/>',
    // a field pad: horizon, peaks, sun
    M2: '<rect x="4" y="4.6" width="16" height="14.8" rx="1.6"/><path d="M6.4 15.6 10 11.2l2.4 2.9 2-2.4 3.2 4.4"/><circle cx="15.4" cy="8.2" r="1.5"/>',
    // pieces that do not yet join up
    M3: '<path d="M4.4 11.2V5.1a.8.8 0 0 1 .8-.8h6.1"/><path d="M19.6 12.8v6.1a.8.8 0 0 1-.8.8h-6.1"/><path d="M15.4 5.6 19.3 9.5"/><circle cx="8.6" cy="15.4" r="1.25" fill="currentColor" stroke="none"/>',
    // a flask: something being changed into something else
    M4: '<path d="M10 3.6v5.6L5.6 17.8A2 2 0 0 0 7.4 20.8h9.2a2 2 0 0 0 1.8-3L14 9.2V3.6"/><path d="M8.6 3.6h6.8"/><circle cx="12" cy="16.4" r="1.15" fill="currentColor" stroke="none"/>',
    // two things becoming one
    M5: '<circle cx="9.4" cy="12" r="5.6"/><circle cx="14.6" cy="12" r="5.6"/>',
    // one place, two moods
    M6: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor" stroke="none"/>',
    // a line going somewhere
    M7: '<path d="M3.4 15.8c3.2-6.4 5.2 4 8.2-1.2s4.2 2.2 9-5.2"/>',
    // a world with different rules
    M8: '<path d="M12 20.2a8.2 8.2 0 1 0-8.2-8.2 6 6 0 0 0 6 6 4 4 0 0 0 4-4 2.4 2.4 0 0 0-2.4-2.4"/>',
    // a door you have not opened
    M9: '<path d="M5.2 20.4V4.6l8.6-2v20.4l-8.6-2.6Z"/><path d="M13.8 5.2h5v13.6h-5"/><circle cx="11.4" cy="12.2" r=".9" fill="currentColor" stroke="none"/>',
  };
  /** 彩色插画（static/art/<kind>/<key>.png）有就给地址，没有给空——调用方退回线稿。
   *  哪些有，`/api/v1/config` 的 `art` 里列着；地址相对当前源：网页版和 app 壳里的 static 都在本地。 */
  function artFor(kind, key) {
    const have = ((state.cfg || {}).art || {})[kind] || [];
    return have.includes(key) ? `/static/art/${kind}/${encodeURIComponent(key)}.${kind === "map" ? "jpg" : "png"}` : "";
  }
  /** A family glyph at `size` px, in that family's colour. */
  // 首访五个家族借用最近的 M 族字形（这个 app 不用 emoji）
  const GLYPH_ALIAS = { OB: "M2", ST: "M9", FG: "M3", TR: "M4", DS: "M5" };
  function glyph(familyId, color, size) {
    const g = GLYPHS[familyId] || GLYPHS[GLYPH_ALIAS[familyId]];
    if (!g) return "";
    return `<svg class="glyph" viewBox="0 0 24 24" width="${size}" height="${size}" `
      + `fill="none" stroke="${color || "currentColor"}" stroke-width="2.2" `
      + `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${g}</svg>`;
  }

  // ---------- event vocabulary ----------
  // Mirrors artquest/events.py. One timeline, one clock: `t_ms` is milliseconds
  // since the session started drawing, and nothing here keeps its own time.
  const EV = {
    STROKE_START: "STROKE_START", STROKE_END: "STROKE_END", ERASE: "ERASE",
    UNDO: "UNDO", REDO: "REDO", CLEAR: "CLEAR",
    BRUSH_CHANGE: "BRUSH_CHANGE", COLOR_CHANGE: "COLOR_CHANGE", SIZE_CHANGE: "SIZE_CHANGE",
    OPACITY_CHANGE: "OPACITY_CHANGE",
    ZOOM: "ZOOM", PAN: "PAN",
    REFERENCE_SHOW: "REFERENCE_SHOW", REFERENCE_OPEN: "REFERENCE_OPEN",
    REFERENCE_CLOSE: "REFERENCE_CLOSE", REFERENCE_ZOOM: "REFERENCE_ZOOM",
    REFERENCE_PAN: "REFERENCE_PAN", REFERENCE_FOCUS: "REFERENCE_FOCUS",
    CANVAS_FOCUS: "CANVAS_FOCUS",
    PAUSE_START: "PAUSE_START", PAUSE_END: "PAUSE_END",
    TIME_LIMIT_REACHED: "TIME_LIMIT_REACHED", CANVAS_GEOMETRY: "CANVAS_GEOMETRY",
    STROKE_CANCELLED: "STROKE_CANCELLED",
    ASSIST_OPEN: "ASSIST_OPEN", ASSIST_SHOW: "ASSIST_SHOW", MASCOT_STATE: "MASCOT_STATE",
    FEEDBACK_DISMISS: "FEEDBACK_DISMISS", REVISION_START: "REVISION_START",
    TASK_SUBMIT: "TASK_SUBMIT", DOWNLOAD: "DOWNLOAD", LAYER_OP: "LAYER_OP",
  };

  // ===================== 课堂 =====================
  // 一节课 = 课件 + 课堂练习 + 课后作业。学生凭班级码进班；老师建班、讲课件、传自己的课件、看交上来的画。
  // 课堂上画的就是一条普通的 session（走原来的开画、打分、反馈），只多一个课堂标签说它是哪个班哪节课的。
  const isClassTask = (q) => !!q && String(q.id || "").indexOf("CL_") === 0;
  const clDone = () => { try { return JSON.parse(lsGet("artquest.class.done") || "[]"); } catch (e) { return []; } };
  function classMarkDone(taskId) { const d = clDone(); if (d.indexOf(taskId) < 0) { d.push(taskId); lsSet("artquest.class.done", JSON.stringify(d)); } }
  // 学生加过的班级码：加一个就一直在（没有「退出」）。老的单个码（artquest.class）并进来
  const myCodes = () => { const v = lsList("artquest.classes"), old = lsGet("artquest.class") || ""; return old && v.indexOf(old) < 0 ? v.concat(old) : v; };
  /** 这节课是哪个班的：学生 = 加过的班里第一个挂着它的；老师 = 正在看的那个班 */
  const classOf = (lessonId) => isTeacher() ? cl.cls : ((cl.joined || []).find(c => c.lessons.some(x => x.id === lessonId)) || null);
  const lsList = (k) => { try { const v = JSON.parse(lsGet(k) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
  // 看完一节课的课件，它的画画任务就放进「任务」里：seen = 看完了哪几节，tasks = 放进去的任务（标题 = 课程名 · 任务名）
  const clSeen = () => lsList("artquest.class.seen"), clTasks = () => lsList("artquest.class.tasks");
  function classUnlock(L) {
    const seen = clSeen(), rows = clTasks(); let n = 0;
    if (seen.indexOf(L.id) < 0) { seen.push(L.id); lsSet("artquest.class.seen", JSON.stringify(seen)); }
    const code = (classOf(L.id) || {}).code || "";
    L.tasks.forEach(t => {
      if (rows.some(r => r.task_id === t.task_id)) return;
      rows.push({ task_id: t.task_id, lesson_id: L.id, lesson_title: L.title, title: t.title, instruction: t.instruction,
                  kind: t.kind, minutes: t.minutes, optional: !!t.optional, class_code: code, cover_url: L.cover_url || "",
                  requirements: t.requirements || "", hint: t.hint || "" }); n++;
    });
    lsSet("artquest.class.tasks", JSON.stringify(rows));
    if (n) { lsSet("artquest.class.new", "1"); classNewDot(); }
    return n;
  }
  function classNewDot() { const t = document.querySelector('.tab[data-tab="map"]'); if (t) t.classList.toggle("has-new", lsGet("artquest.class.new") === "1"); }
  /** 「任务」这一页三段：日常任务（原来那张地图）/ 课程任务（看完课件放进来的，没画的）/ 已完成（画过的课程任务）。
   *  每段能收起来；右边那张卡（#today）只有一张——点地图上的地方放那个地方，点一条课程任务放那道任务。
   *  一道课程任务都没有的时候段头不出现，任务页就是原来的样子。 */
  const secOpen = () => { let v = {}; try { v = JSON.parse(lsGet("artquest.tasks.open") || "{}") || {}; } catch (e) { /* 用默认的 */ }
    return { daily: v.daily !== false, class: v.class !== false, done: v.done === true }; };
  const ctBrief = (t) => { const x = String(t || "").split(/[。；;：:！？!?\n]/)[0].trim(); return x.length > 20 ? x.slice(0, 19) + "…" : x; };
  function renderClassTasks() {
    const view = $("#view-quest"), box = $("#class-tasks"), dbox = $("#done-tasks"); if (!box || !dbox) return;
    const rows = clTasks(), done = clDone();
    const undo = state.ctUndo;          // 刚叉掉的那一道：这一页上还能放回来
    const hide = (!rows.length && !undo) || isTeacher() || !!(state.study && state.study.sequence);
    view.classList.toggle("has-secs", !hide);
    ["daily", "class", "done"].forEach(k => $(`#sec-${k}`).classList.toggle("hidden", hide));
    const dd = $("#done-daily"), fold = $("#quest-grid details.map-col.done");
    if (hide) {
      box.classList.add("hidden"); dbox.classList.add("hidden"); dd.classList.add("hidden"); view.classList.remove("sec-daily-closed");
      $("#done-daily-cap").classList.add("hidden");
      if (fold) [...dd.children].forEach(el => fold.appendChild(el));     // 段头不在了：画完的日常任务回到地图自己那个折叠里
      return;
    }
    // 首访列表自己折着一个「已完成 · n」，和这一页的「已完成」撞了：把那几张画完的日常任务搬过来，一页只留一个「已完成」
    if (fold) [...fold.querySelectorAll(".quest-card")].forEach(el => dd.appendChild(el));
    const nDaily = dd.children.length;
    const open = secOpen();
    const fresh = lsGet("artquest.class.new") === "1";      // 刚看完课件过来
    if (fresh) { lsSet("artquest.class.new", ""); classNewDot(); open.class = true; lsSet("artquest.tasks.open", JSON.stringify(open)); }
    const isDone = (r) => done.indexOf(r.task_id) >= 0, kinds = { practice: "课堂练习", homework: "课后作业" };
    const todo = rows.filter(r => !isDone(r)), fin = rows.filter(isDone);
    const head = (k, name, n) => { const el = $(`#sec-${k}`);
      el.className = "task-sec" + (open[k] ? " open" : ""); el.setAttribute("aria-expanded", open[k] ? "true" : "false");
      el.innerHTML = `<span>${name}</span>${n == null ? "" : `<b data-no-i18n>${n}</b>`}`;
      el.onclick = () => { const o = secOpen(); o[k] = !o[k]; lsSet("artquest.tasks.open", JSON.stringify(o)); renderClassTasks(); if (k === "daily" && o.daily) paintMapPath(); }; };
    head("daily", "日常任务", null); head("class", "课程任务", todo.length); head("done", "已完成", fin.length + nDaily);
    view.classList.toggle("sec-daily-closed", !open.daily);
    if (fresh && todo.length) {          // 右边那张卡直接放上新来的第一道
      const latest = rows[rows.length - 1].lesson_id;
      state.ctSel = (todo.find(r => r.lesson_id === latest) || todo[0]).task_id;
    }
    // 和日常任务列表同一种框：左边小图标（这节课的封面，没有就用黑板），右边两行——标题、一句短简介
    const row = (r) => `<div class="ct-wrap"><button class="ct-row${isDone(r) ? " done" : ""}${r.task_id === state.ctSel ? " next" : ""}" data-ct="${r.task_id}">
        <span class="ct-ic">${r.cover_url ? `<img src="${r.cover_url}" alt="" loading="lazy">` : icon("board", 26)}${isDone(r) ? `<span class="node-star">${icon("star", 14)}</span>` : ""}</span>
        <span class="qc-text"><span class="ct-title"><b data-no-i18n>${escapeHtml(r.lesson_title)} · ${escapeHtml(r.title)}</b>
          <span class="ct-meta"><i>${kinds[r.kind] || ""}</i><i>${r.minutes} 分钟</i>${r.optional ? `<i>选做</i>` : ""}</span></span>
        <span class="ct-what" data-no-i18n>${escapeHtml(ctBrief(r.instruction))}</span></span></button>${
        isDone(r) ? "" : `<button class="ct-x" data-skip="${r.task_id}" title="${T("跳过这道任务")}" aria-label="${T("跳过这道任务")}">${icon("close", 14)}</button>`}</div>`;
    const fill = (el, list, on, empty) => {
      el.classList.toggle("hidden", !on);
      el.innerHTML = !on ? "" : list.length ? `<div class="ct-list">${list.map(row).join("")}</div>` : `<p class="cl-empty">${empty}</p>`;
      el.querySelectorAll("[data-ct]").forEach(b => b.onclick = () => {
        state.ctSel = b.dataset.ct; renderClassTasks();
        // 窄屏上那张卡在最上面：选了就滚回去，和日常任务一样
        if (innerWidth <= 700) $("#today").scrollIntoView({ block: "start", behavior: "smooth" });
      });
    };
    fill(box, todo, open.class, undo ? "" : "课程任务都画完了。去「课堂」看一节新课，会有新的任务。");
    // 右上角的叉：不想画的这一道跳过去。它从列表里拿走，这一页上留一句话能放回来；再看一遍那节课的课件它也会回来
    box.querySelectorAll("[data-skip]").forEach(b => b.onclick = () => {
      const all = clTasks(), i = all.findIndex(r => r.task_id === b.dataset.skip); if (i < 0) return;
      state.ctUndo = { row: all[i], at: i }; all.splice(i, 1);
      lsSet("artquest.class.tasks", JSON.stringify(all));
      if (state.ctSel === b.dataset.skip) {             // 右边那张卡上正是它：换成下一道；一道都不剩就换回日常任务
        const next = all.find(r => clDone().indexOf(r.task_id) < 0);
        state.ctSel = next ? next.task_id : null;
        if (!next) return renderQuests();
      }
      renderClassTasks();
    });
    if (undo && open.class) {
      box.insertAdjacentHTML("beforeend", `<p class="ct-undo"><span data-no-i18n>${T("跳过了")}「${escapeHtml(undo.row.title)}」</span><button class="linkbtn" id="ct-undo">${T("放回来")}</button></p>`);
      $("#ct-undo").onclick = () => {
        const all = clTasks(); if (!all.some(r => r.task_id === undo.row.task_id)) all.splice(Math.min(undo.at, all.length), 0, undo.row);
        lsSet("artquest.class.tasks", JSON.stringify(all)); state.ctUndo = null; renderClassTasks();
      };
    }
    fill(dbox, fin, open.done && (fin.length > 0 || !nDaily), "画完的任务会放在这里。");
    dd.classList.toggle("hidden", !open.done || !nDaily);
    // 两种都有的时候各标一句小字，分清楚
    if (open.done && fin.length && nDaily) dbox.insertAdjacentHTML("afterbegin", `<p class="done-cap">课程任务</p>`);
    $("#done-daily-cap").classList.toggle("hidden", !(open.done && fin.length && nDaily));
    const sel = rows.find(r => r.task_id === state.ctSel);
    if (!sel) return;
    // 右边那张卡换成这道课程任务：精灵、「开始画」、标题、画什么
    const side = $("#today");
    document.querySelectorAll("#quest-grid .quest-card.next").forEach(x => x.classList.remove("next"));
    side.style.setProperty("--tc-l", mixHex(buddyColor(), 14, "#fff")); side.style.setProperty("--tc-d", mixHex(buddyColor(), 72, "#000"));
    side.innerHTML = buddyHtml("t-sprite", isDone(sel) ? "happy" : "explore", null, "fig")
      + `<div class="t-go"><button class="primary big grow" id="btn-today">${isDone(sel) ? "再画一张" : "开始画"}${icon("arrowRight", 17)}</button></div>`
      + `<div class="t-body"><div class="t-title" data-no-i18n>${escapeHtml(sel.lesson_title)} · ${escapeHtml(sel.title)}</div>
         <p class="t-blurb" data-no-i18n>${escapeHtml(sel.instruction)}</p></div>`;
    side.classList.remove("hidden");
    $("#btn-today").onclick = () => startClassTask(sel);
    if (fresh) $("#sec-class").scrollIntoView({ block: "nearest" });
  }
  async function startClassTask(r) {
    let L = null;
    try { L = await api(`${API}/classroom/lessons/${r.lesson_id}`); } catch (e) { /* 断网，或者这节课被老师删了 */ }
    const t = L && L.tasks.find(x => x.task_id === r.task_id);
    if (!t) {
      if (L || navigator.onLine) { lsSet("artquest.class.tasks", JSON.stringify(clTasks().filter(x => x.task_id !== r.task_id))); renderClassTasks(); }
      return;
    }
    state.classQuests[t.task_id] = t.quest;
    state.classroom = { class_code: r.class_code || "", lesson_id: L.id, from: "map" };
    chooseQuest(t.quest, { entrypoint: "classroom", choice_source: "child_click" });
  }
  // ---------- 课件里的 PDF：在页面里一页页往下滚，不用下载 ----------
  let pdfLib = null;
  function loadPdfLib() {
    if (!pdfLib) pdfLib = new Promise((ok, no) => {
      const el = document.createElement("script"); el.src = "/static/vendor/pdf.min.js";
      el.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = "/static/vendor/pdf.worker.min.js"; ok(window.pdfjsLib); };
      el.onerror = () => { pdfLib = null; no(new Error("pdf.js")); };
      document.head.appendChild(el);
    });
    return pdfLib;
  }
  /** 把一份 PDF 摆进 `el`：每页一张画布，滚到哪页画哪页；最后一页露出来时叫 `onEnd`。打不开就退回浏览器自带的 */
  async function pdfView(el, url, onEnd) {
    el.innerHTML = `<div class="cl-pdfview"><p class="cl-dim">正在打开课件…</p></div>`;
    const box = el.firstChild;
    try {
      const lib = await loadPdfLib(), doc = await lib.getDocument(url).promise;
      if (!box.isConnected) return;
      const v1 = (await doc.getPage(1)).getViewport({ scale: 1 });
      box.innerHTML = "";
      const io = new IntersectionObserver((es) => es.forEach(async (e) => {
        if (!e.isIntersecting) return;
        const c = e.target; io.unobserve(c);
        const page = await doc.getPage(+c.dataset.n), w = page.getViewport({ scale: 1 }).width;
        const vp = page.getViewport({ scale: Math.min(3, (box.clientWidth || 900) * Math.min(2, devicePixelRatio || 1) / w) });
        c.width = vp.width; c.height = vp.height;
        await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
        c.classList.add("ready");
      }), { root: box, rootMargin: "300px 0px" });
      let last = null;
      for (let n = 1; n <= doc.numPages; n++) {
        const c = document.createElement("canvas"); c.className = "cl-pdfpage"; c.dataset.n = n;
        c.style.aspectRatio = `${v1.width} / ${v1.height}`;
        box.appendChild(c); io.observe(c); last = c;
      }
      if (onEnd && last) {
        const end = new IntersectionObserver((es) => { if (es.some(e => e.isIntersecting)) { end.disconnect(); onEnd(); } }, { root: box, threshold: 0.5 });
        end.observe(last);
      }
    } catch (e) {
      if (!box.isConnected) return;
      el.innerHTML = `<iframe class="cl-pdf" src="${url}#view=FitH" title=""></iframe>`;
      if (onEnd) onEnd();
    }
  }
  /** 放映：一次一页，上一页 / 下一页（PPT 传上来转成的那份 PDF 这样放）。翻到最后一页叫 `onEnd`。→ { go(±1) } */
  async function pdfDeck(el, url, onEnd) {
    el.innerHTML = `<div class="cl-deck"><div class="cl-deck-page"><p class="cl-dim">正在打开课件…</p></div>
      <div class="cl-nav cl-deck-nav"><button class="secondary" data-d="-1">上一页</button><span class="cl-deck-n" data-no-i18n></span><button class="secondary" data-d="1">下一页</button></div></div>`;
    const box = el.querySelector(".cl-deck-page"), label = el.querySelector(".cl-deck-n");
    const ctl = { n: 0, i: 1, go: () => {} };
    try {
      const lib = await loadPdfLib(), doc = await lib.getDocument(url).promise;
      if (!box.isConnected) return ctl;
      const c = document.createElement("canvas"); c.className = "cl-pdfpage"; box.innerHTML = ""; box.appendChild(c);
      let busy = null;
      const draw = async () => {
        const page = await doc.getPage(ctl.i), w = page.getViewport({ scale: 1 }).width;
        const vp = page.getViewport({ scale: Math.min(3, (box.clientWidth || 900) * Math.min(2, devicePixelRatio || 1) / w) });
        if (busy) { try { busy.cancel(); } catch (e) { /* 上一页还没画完 */ } }
        c.width = vp.width; c.height = vp.height; c.style.aspectRatio = `${vp.width} / ${vp.height}`;
        busy = page.render({ canvasContext: c.getContext("2d"), viewport: vp });
        try { await busy.promise; c.classList.add("ready"); } catch (e) { /* 被下一次翻页取消了 */ }
        label.textContent = `${ctl.i} / ${doc.numPages}`;
        el.querySelector('[data-d="-1"]').disabled = ctl.i === 1; el.querySelector('[data-d="1"]').disabled = ctl.i === doc.numPages;
        if (ctl.i === doc.numPages && onEnd) onEnd();
      };
      ctl.n = doc.numPages;
      ctl.go = (d) => { const j = clamp(ctl.i + d, 1, doc.numPages); if (j !== ctl.i) { ctl.i = j; draw(); } };
      el.querySelectorAll("[data-d]").forEach(b => b.onclick = () => ctl.go(+b.dataset.d));
      await draw();
    } catch (e) {
      if (box.isConnected) { el.innerHTML = `<iframe class="cl-pdf" src="${url}#view=FitH" title=""></iframe>`; if (onEnd) onEnd(); }
    }
    return ctl;
  }
  /** 课件文件点开就在页面上看：PDF 往下滚，PPT 一页一页放，图片直接摆 */
  function openViewer(url, name, mode) {
    const v = $("#cl-viewer"); v.classList.remove("hidden");
    $("#cl-viewer-name").textContent = name || "";
    cl.viewDeck = null;
    if (mode === "slides") pdfDeck($("#cl-viewer-body"), url).then(d => { cl.viewDeck = d; });
    else if (/\.pdf$/i.test(name || url)) pdfView($("#cl-viewer-body"), url);
    else $("#cl-viewer-body").innerHTML = `<div class="cl-pdfview"><img class="cl-pdfpage ready" src="${url}" alt=""></div>`;
  }
  function bindViewer(root) {
    root.querySelectorAll("a[data-view]").forEach(a => a.onclick = (e) => {
      e.preventDefault(); openViewer(a.dataset.view === "slides" ? a.dataset.play : a.getAttribute("href"), a.textContent, a.dataset.view); });
  }
  const cl = { cls: null, lessons: [], lesson: null, page: 0, classes: [], cur: "", work: null, edit: null, tab: "library", pdf: null, pub: [], unlocked: false, joined: [] };
  /** 把一个文件传上去：文件本身就是请求体，文件名放在查询串里。→ 服务器回的那一行，或者抛出一句能给人看的话 */
  async function clUpload(url, f) {
    const r = await fetch(`${url}?filename=${encodeURIComponent(f.name)}`, { method: "POST",
      headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${savedToken()}` }, body: f });
    if (!r.ok) { const t = await r.json().catch(() => ({})); throw new Error(t.detail || "没有传上去，请再试一次。"); }
    return r.json();
  }
  const clPane = (name) => ["home", "lesson", "edit"].forEach(p => $(`#class-${p}`).classList.toggle("hidden", p !== name));
  state.classQuests = {};
  const clToast = (text) => { const el = $("#cl-msg"); el.textContent = text || ""; el.classList.toggle("hidden", !text); };
  const fmtSize = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";

  async function openClass() {
    clToast("");
    clPane("home");
    try {
      if (isTeacher()) {
        cl.classes = (await api(`${API}/classroom/classes`)).classes;
        if (!cl.classes.some(c => c.code === cl.cur)) cl.cur = (cl.classes[0] || {}).code || "";
        cl.cls = cl.classes.find(c => c.code === cl.cur) || null;
        cl.work = cl.cur ? await api(`${API}/classroom/classes/${cl.cur}/work`) : null;
      } else {
        cl.cls = null;
        // 加过的班一个个取；码不在了（老师删了班）就跳过。同一节课在两个班里只摆一张卡
        cl.joined = (await Promise.all(myCodes().map(c => api(`${API}/classroom/classes/${c}`).catch(() => null)))).filter(Boolean);
      }
      // 老师：样板课 + 自己录的课，全摆出来。学生：只有班上的课——没进班就只有输码那一栏
      const all = await api(`${API}/classroom/lessons`);
      cl.pub = all.filter(l => l.public);
      const seenIds = new Set();
      cl.lessons = isTeacher() ? all : cl.joined.flatMap(c => c.lessons).filter(l => !seenIds.has(l.id) && seenIds.add(l.id));
    } catch (e) { clToast("课堂暂时打不开，请检查网络后再试。"); }
    renderClassHome();
  }
  /** 一节课的卡片：封面（示意图 / 配图 / 文件的样子）+ 课题 + 几页几个任务。老师这边底下多一排操作 */
  function lessonCard(l, i) {
    const tb = l.textbook || {}, ext = (l.file_ext || "").toUpperCase();
    const cover = l.cover_url ? `<span class="cl-cover pic"><img src="${l.cover_url}" alt="" loading="lazy"></span>`
      : l.cover ? `<span class="cl-cover">${l.cover}</span>`
      : `<span class="cl-cover"><span class="cl-doc" data-no-i18n>${ext || icon("board", 30)}</span></span>`;
    const chips = [l.n_slides ? `<i>${l.n_slides} 页</i>` : "", l.n_tasks ? `<i>${l.n_tasks} 个任务</i>` : (isTeacher() && !l.builtin ? `<i class="warn">还没有画画任务</i>` : ""),
      `<i>${l.minutes} 分钟</i>`].join("");
    return `<div class="cl-lesson-wrap t${i % 5}"><button class="cl-lesson" data-lesson="${l.id}">${cover}
        <span class="cl-card-body"><span class="cl-sub" data-no-i18n>${escapeHtml([tb.lesson, l.subject].filter(Boolean).join(" · "))}</span>
        <b data-no-i18n>${escapeHtml(l.title)}</b><span class="cl-sum" data-no-i18n>${escapeHtml(l.summary || "")}</span>
        <span class="cl-chips">${chips}</span></span></button>
        ${!isTeacher() ? "" : l.builtin
          ? `<div class="cl-lesson-acts"><button class="linkbtn" data-copy="${l.id}">复制一份来改</button></div>`
          : `<div class="cl-lesson-acts"><button class="linkbtn" data-edit="${l.id}">改课件</button><button class="linkbtn" data-edit="${l.id}" data-pane="tasks">出题目</button><button class="linkbtn" data-rm="${l.id}">删除</button></div>`}
      </div>`;
  }
  function bindLessonCards(root) {
    root.querySelectorAll("[data-lesson]").forEach(b => b.onclick = () => openLesson(b.dataset.lesson));
    root.querySelectorAll("[data-edit]").forEach(b => b.onclick = () => editLesson(b.dataset.edit, b.dataset.pane));
    root.querySelectorAll("[data-copy]").forEach(b => b.onclick = () => newLesson(b.dataset.copy));
    root.querySelectorAll("[data-rm]").forEach(b => b.onclick = async () => {
      if (!confirm("删除这节课？已经交上来的画不受影响。")) return;
      await api(`${API}/classroom/lessons/${b.dataset.rm}`, { method: "DELETE" }).catch(() => {}); openClass();
    });
  }
  function uploadRows(list, canDelete) {
    if (!list.length) return "";
    return list.map(u => `<div class="cl-file"><a href="${u.url}" target="_blank" rel="noopener" data-no-i18n${u.play_url ? ` data-view="slides" data-play="${u.play_url}"` : u.viewable ? ` data-view="scroll"` : ""}>${escapeHtml(u.filename)}</a>
      <span class="cl-dim" data-no-i18n>${fmtSize(u.size)}</span>${u.viewable || u.play_url ? "" : `<span class="cl-dim">下载后打开</span>`}
      ${canDelete ? `<button class="linkbtn" data-del="${u.id}">删除</button>` : ""}</div>`).join("");
  }
  /** 一份现成的课件（PDF / PPT）传上来就是一节课：课题先用文件名，接着进编辑页补画画任务 */
  async function uploadLesson(f) {
    const ppt = /\.pptx?$/i.test(f.name);
    clToast(ppt ? "正在上传并转成放映，可能要等半分钟…" : "正在上传…");
    let L = null, row = null;
    try {
      L = await api(`${API}/classroom/lessons`, { method: "POST", body: JSON.stringify({ copy_of: "" }) });
      row = await clUpload(`${API}/classroom/lessons/${L.id}/files`, f);
      L.title = f.name.replace(/\.[^.]+$/, "").slice(0, 60) || L.title;
      await api(`${API}/classroom/lessons/${L.id}`, { method: "PUT", body: JSON.stringify(L) });
    } catch (err) {
      if (L) await api(`${API}/classroom/lessons/${L.id}`, { method: "DELETE" }).catch(() => {});
      clToast(/^\d{3} /.test(err.message || "") || !err.message ? "没有传上去，请再试一次。" : err.message); return;
    }
    await editLesson(L.id);
    clToast(ppt && !row.play_url ? "PPT 传上来了，但没能转成放映，学生只能下载后打开。另存为 PDF 再传一份就能直接看。"
      : "课件传好了。题目在「画画任务」那一栏里出。");
  }
  function renderClassHome() {
    const bar = $("#cl-bar"), list = $("#cl-lessons"), box = $("#cl-teacher");
    if (!isTeacher()) {
      // 学生：公开课人人都有；「我的课堂」是输了班级码之后老师放进来的课
      box.classList.add("hidden"); list.classList.remove("hidden");
      bar.innerHTML = "";
      list.innerHTML = `<h3 class="cl-h">公开课<span class="cl-count" data-no-i18n>${cl.pub.length}</span></h3>
        <div class="cl-grid" id="cl-public">${cl.pub.map(lessonCard).join("")}</div>
        <h3 class="cl-h">我的课堂${cl.lessons.length ? `<span class="cl-count" data-no-i18n>${cl.lessons.length}</span>` : ""}</h3>
        <div id="cl-mycls">${cl.lessons.length ? `<div class="cl-grid">${cl.lessons.map((l, i) => lessonCard(l, i + cl.pub.length)).join("")}</div>` : ""}
          <div class="cl-joinrow"><span class="cl-banner-ic">${icon("board", 26)}</span>
            <p>${cl.lessons.length ? "还有别的班级码？输进来，那个班的课也加到这里。" : "输入老师给的班级码，班上的课就加到这里。"}</p>
            <div class="cl-join"><input id="cl-code" type="text" maxlength="8" autocomplete="off" autocapitalize="characters" aria-label="班级码" placeholder="老师给的六位码">
            <button class="primary" id="cl-join-go">添加</button></div></div></div>`;
      bindLessonCards(list);
      const go = $("#cl-join-go");
      go.onclick = async () => {
        const code = $("#cl-code").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (!code) return;
        let c = null;
        try {
          c = await api(`${API}/classroom/classes/${code}/join`, { method: "POST",
            body: JSON.stringify({ anon_id: state.anonId, name: (state.account || {}).name || "" }) });
        } catch (e) { clToast("没有这个班级码，请再看一下老师给的码。"); return; }
        const codes = myCodes();
        if (codes.indexOf(c.code) < 0) codes.push(c.code);
        lsSet("artquest.classes", JSON.stringify(codes)); lsSet("artquest.class", "");
        await openClass();
        clToast(c.lessons.length ? `${c.name}的课加进来了。` : `${c.name}加上了，老师还没有往这个班里放课。`);
      };
      $("#cl-code").onkeydown = (e) => { if (e.key === "Enter") go.click(); };
      return;
    }
    // 老师：两个分页——课程库（所有的课 + 上传）、我的班级（班级码、班上的课、交上来的画）
    const lib = cl.tab !== "classes";
    // 给学生出题的三步，两个分页上都摆着：最容易漏的是第三步（课没勾到班上，学生看不到）
    const steps = `<ol class="cl-steps">
        <li><button data-step="new"><b>新建一节课，写题目</b><span>点「新建一节课」，在「画画任务」那一栏出题。不传课件也行。</span></button></li>
        <li><button data-step="classes"><b>建一个班</b><span>在「我的班级」里建班，会得到一个六位的班级码。</span></button></li>
        <li><button data-step="classes"><b>把课勾到班上</b><span>在「这个班上的课」里勾上它。学生在「课堂」输入班级码，点开这节课就能画。</span></button></li></ol>`;
    const bindSteps = (root) => root.querySelectorAll(".cl-steps [data-step]").forEach(b => b.onclick = () => {
      if (b.dataset.step === "new") return newLesson("");
      cl.tab = "classes"; clToast(""); renderClassHome();
    });
    bar.innerHTML = `<div class="tfilter cl-tabs"><button data-cltab="library" class="${lib ? "on" : ""}">课程库<b data-no-i18n>${cl.lessons.length}</b></button>
      <button data-cltab="classes" class="${lib ? "" : "on"}">我的班级<b data-no-i18n>${cl.classes.length}</b></button></div>`;
    bar.querySelectorAll("[data-cltab]").forEach(b => b.onclick = () => { cl.tab = b.dataset.cltab; clToast(""); renderClassHome(); });
    list.classList.toggle("hidden", !lib); box.classList.toggle("hidden", lib);
    if (lib) {
      const mine = cl.lessons.filter(l => !l.builtin), refs = cl.lessons.filter(l => l.builtin && !l.public);
      list.innerHTML = `<div class="cl-hero"><div><h2>课程库</h2><p>已有的课件传上来就是一节课：PDF 学生往下滚着看，PPT 一页一页放映。也可以把参考课例复制一份来改。</p></div>
          <div class="cl-hero-acts"><button class="primary" id="cl-up-lesson">上传 PDF</button><button class="primary" id="cl-up-ppt-btn">上传 PPT</button><button class="secondary" id="cl-new-lesson">新建一节课</button></div>
          <input type="file" id="cl-up-file" accept=".pdf" hidden><input type="file" id="cl-up-ppt" accept=".ppt,.pptx" hidden></div>
        ${steps}
        <h3 class="cl-h">我的课<span class="cl-count" data-no-i18n>${mine.length}</span></h3>
        <div class="cl-grid">${mine.map((l, i) => lessonCard(l, i + refs.length)).join("")}
          <div class="cl-drop"><span class="cl-plus" data-no-i18n>＋</span><b>上传课件</b>
            <span class="cl-drop-acts"><button class="secondary" id="cl-drop-pdf">PDF</button><button class="secondary" id="cl-drop-ppt">PPT</button></span>
            <span class="cl-dim">最大 40 MB</span></div></div>
        <h3 class="cl-h">公开课<span class="cl-count" data-no-i18n>${cl.pub.length}</span><span class="cl-dim cl-h-note">不用班级码，学生都看得到</span></h3>
        <div class="cl-grid">${cl.pub.map((l, i) => lessonCard(l, i + refs.length)).join("")}</div>
        <h3 class="cl-h">参考课例<span class="cl-count" data-no-i18n>${refs.length}</span><span class="cl-dim cl-h-note">勾到班上，学生输班级码才看得到</span></h3>
        <div class="cl-grid">${refs.map(lessonCard).join("")}</div>`;
      bindLessonCards(list); bindSteps(list);
      $("#cl-new-lesson").onclick = () => newLesson("");
      $("#cl-up-lesson").onclick = $("#cl-drop-pdf").onclick = () => $("#cl-up-file").click();
      $("#cl-up-ppt-btn").onclick = $("#cl-drop-ppt").onclick = () => $("#cl-up-ppt").click();
      $("#cl-up-file").onchange = $("#cl-up-ppt").onchange = (e) => { const f = e.target.files[0]; if (f) uploadLesson(f); };
      return;
    }
    const w = (cl.work || {}).work || [], kinds = { practice: "课堂练习", homework: "课后作业" };
    box.innerHTML = `<div class="cl-hero"><div><h2>我的班级</h2><p>建一个班，把班级码写在黑板上，学生在「课堂」里输入它就进来了。</p></div>
        <div class="cl-join"><input id="cl-name" type="text" maxlength="40" aria-label="新班级" placeholder="例如 五（2）班"><button class="primary" id="cl-new">建班</button></div></div>
      ${steps}
      ${!cl.cls ? "" : `<div class="cl-classes">${cl.classes.map(c => `<button class="cl-class${c.code === cl.cur ? " on" : ""}" data-code="${c.code}">
        <b data-no-i18n>${escapeHtml(c.name)}</b><span class="cl-codebig" data-no-i18n>${c.code}</span><span class="cl-dim">${c.n_members} 人已加入</span></button>`).join("")}</div>
      <div class="cl-panel"><h3 class="cl-h">这个班上的课</h3><p class="cl-dim">勾上的课，学生输入班级码就能看到。</p>
      <div class="cl-pick" id="cl-pick">${cl.lessons.filter(l => !l.public).map(l => `<label><input type="checkbox" value="${l.id}" ${cl.cls.lessons.some(x => x.id === l.id) ? "checked" : ""}>
        <span data-no-i18n>${escapeHtml(l.title)}</span></label>`).join("")}</div></div>
      <div class="cl-panel"><h3 class="cl-h">这个班的补充课件</h3>
      <div class="cl-files" id="cl-files">${uploadRows(cl.cls.uploads, true) || `<p class="cl-dim">还没有上传。PDF 和图片学生能直接翻，PPT 需要下载。</p>`}</div>
      <button class="secondary" id="cl-upload">上传课件</button><input type="file" id="cl-file" accept=".pdf,.png,.jpg,.jpeg,.webp,.ppt,.pptx" hidden></div>
      <div class="cl-panel"><h3 class="cl-h">交上来的画<span class="cl-count" data-no-i18n>${w.length}</span></h3>
      <div class="cl-work">${w.length ? w.map(r => `<button class="cl-piece" data-sid="${r.session_id}" ${r.status === "done" ? "" : "disabled"}>
        ${r.image ? `<img src="${r.image}" alt="" loading="lazy">` : `<span class="cl-blank">还在画</span>`}
        <b data-no-i18n>${escapeHtml(r.student || "")}</b><span class="cl-dim">${kinds[r.task_kind] || ""}</span><span class="cl-dim" data-no-i18n>${escapeHtml(r.task_title || "")}</span></button>`).join("")
        : `<p class="cl-dim">还没有人交。</p>`}</div></div>
      <div class="cl-class-del"><button class="linkbtn" id="cl-del-class">删除「<span data-no-i18n>${escapeHtml(cl.cls.name)}</span>」这个班</button></div>`}`;
    bindSteps(box);
    $("#cl-new").onclick = async () => {
      const name = $("#cl-name").value.trim(); if (!name) return;
      try { const c = await api(`${API}/classroom/classes`, { method: "POST", body: JSON.stringify({ name }) }); cl.cur = c.code; cl.tab = "classes"; openClass(); }
      catch (e) { clToast("班级没有建成，请再试一次。"); }
    };
    $("#cl-name").onkeydown = (e) => { if (e.key === "Enter") $("#cl-new").click(); };
    if (!cl.cls) return;
    $("#cl-del-class").onclick = async () => {
      const n = w.length, name = cl.cls.name;
      const msg = T("删除「{name}」？班级码会作废，这个班的补充课件一起删掉。").replace("{name}", name)
        + (n ? T("学生交上来的 {n} 张画不会删，但不再列在这里。").replace("{n}", n) : "");
      if (!window.confirm(msg)) return;
      try { await api(`${API}/classroom/classes/${cl.cur}`, { method: "DELETE" }); cl.cur = ""; await openClass(); clToast(T("「{name}」删掉了。").replace("{name}", name)); }
      catch (e) { clToast("没有删掉，请再试一次。"); }
    };
    box.querySelectorAll("[data-code]").forEach(b => b.onclick = () => { cl.cur = b.dataset.code; openClass(); });
    box.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
      await api(`${API}/classroom/classes/${cl.cur}/courseware/${b.dataset.del}`, { method: "DELETE" }).catch(() => {}); openClass(); });
    box.querySelectorAll("[data-sid]").forEach(b => b.onclick = () => openGrade(b.dataset.sid));
    bindViewer(box);
    // 勾上的课，学生输了班级码就看得到
    box.querySelectorAll("#cl-pick input").forEach(i => i.onchange = async () => {
      const ids = [...box.querySelectorAll("#cl-pick input:checked")].map(x => x.value);
      await api(`${API}/classroom/classes/${cl.cur}/lessons`, { method: "POST", body: JSON.stringify({ lesson_ids: ids }) }).catch(() => clToast("没有保存上，请再试一次。"));
      openClass();
    });
    $("#cl-upload").onclick = () => $("#cl-file").click();
    $("#cl-file").onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      clToast("正在上传…");
      try { await clUpload(`${API}/classroom/classes/${cl.cur}/courseware`, f); await openClass(); }
      catch (err) { renderClassHome(); clToast(err.message); }
    };
  }

  // ---------- 老师录入一节课 ----------
  // 课题、课件（一页一页：标题、几句话、一个提问、一张配图）、附件（整份 PDF / PPT）、画画任务。
  // 编辑时 `cl.edit` 是这节课的正本：动结构（加页、删页、挪位置）之前先把输入框里的字收回来，再重画。
  async function newLesson(copyOf) {
    cl.edPane = "ware";
    try { cl.edit = await api(`${API}/classroom/lessons`, { method: "POST", body: JSON.stringify({ copy_of: copyOf || "" }) }); }
    catch (e) { clToast("这节课没有建成，请再试一次。"); return; }
    clPane("edit"); renderEditor();
  }
  async function editLesson(id, pane) {
    cl.edPane = pane === "tasks" ? "tasks" : "ware";
    try { cl.edit = await api(`${API}/classroom/lessons/${id}`); }
    catch (e) { clToast("这节课暂时打不开，请检查网络后再试。"); return; }
    clPane("edit"); renderEditor();
  }
  const edVal = (v) => escapeHtml(v == null ? "" : v);
  function renderEditor() {
    const L = cl.edit, root = $("#class-edit");
    const slide = (s, i) => `<div class="ed-card ed-slide" data-i="${i}">
      <div class="ed-head"><b>第 ${i + 1} 页</b><span class="ed-acts"><button class="linkbtn" data-up>上移</button><button class="linkbtn" data-down>下移</button><button class="linkbtn" data-del>删除</button></span></div>
      <label>标题<input data-f="title" maxlength="60" value="${edVal(s.title)}"></label>
      <label>内容（一行一句）<textarea data-f="lines" rows="3">${edVal((s.lines || []).join("\n"))}</textarea></label>
      <label>问学生一个问题（可不填）<input data-f="ask" maxlength="200" value="${edVal(s.ask)}"></label>
      <div class="ed-pic">${s.image_url ? `<img src="${s.image_url}" alt=""><button class="linkbtn" data-nopic>去掉配图</button>` : ""}
        ${(s.figures || []).length ? `<span class="ed-figs">${s.figures.join("")}</span><button class="linkbtn" data-nofig>去掉示意图</button>` : ""}
        <button class="secondary" data-pic>${s.image_url ? "换一张配图" : "加配图"}</button></div></div>`;
    const task = (t, i) => `<div class="ed-card ed-task" data-i="${i}">
      <div class="ed-head"><select data-f="kind"><option value="practice"${t.kind !== "homework" ? " selected" : ""}>课堂练习</option><option value="homework"${t.kind === "homework" ? " selected" : ""}>课后作业</option></select>
        <span class="ed-acts"><label class="ed-check"><input type="checkbox" data-f="optional"${t.optional ? " checked" : ""}>选做</label><button class="linkbtn" data-del>删除</button></span></div>
      <label>题目<input data-f="title" maxlength="40" value="${edVal(t.title)}"></label>
      <label>画什么<textarea data-f="instruction" rows="2" maxlength="400">${edVal(t.instruction)}</textarea></label>
      <label>要做到（可不填）<input data-f="requirements" maxlength="200" value="${edVal(t.requirements)}"></label>
      <label>给学生的提示（可不填）<input data-f="hint" maxlength="120" value="${edVal(t.hint)}"></label>
      <label class="ed-min">建议时长（分钟）<input data-f="minutes" type="number" min="1" max="240" value="${t.minutes || 15}"></label></div>`;
    root.innerHTML = `<div class="cl-top"><button class="secondary" id="ed-back">${icon("arrowLeft", 15)}返回课堂</button><h2>编辑这节课</h2></div>
      <div class="tfilter cl-tabs" id="ed-tabs"><button data-edpane="ware" class="${cl.edPane !== "tasks" ? "on" : ""}">课件</button><button data-edpane="tasks" class="${cl.edPane === "tasks" ? "on" : ""}">画画任务<b data-no-i18n>${L.tasks.length}</b></button></div>
      <div id="ed-pane-ware" class="${cl.edPane === "tasks" ? "hidden" : ""}">
      <div class="ed-card ed-meta">
        <label>课题<input id="ed-title" maxlength="60" value="${edVal(L.title)}"></label>
        <label>类型<input id="ed-subject" maxlength="40" placeholder="例如 美术 · 造型表现" value="${edVal(L.subject)}"></label>
        <label class="ed-min">时长（分钟）<input id="ed-minutes" type="number" min="5" max="240" value="${L.minutes || 40}"></label>
        <label>一句话简介<input id="ed-summary" maxlength="200" value="${edVal(L.summary)}"></label>
      </div>
      <h3 class="cl-h">课件</h3>
      <div id="ed-slides">${L.slides.map(slide).join("")}</div>
      <button class="secondary" id="ed-add-slide">加一页</button>
      <h3 class="cl-h">附件</h3>
      <div id="ed-files">${(L.files || []).map(f => `<div class="cl-file"><a href="${f.url}" target="_blank" rel="noopener" data-no-i18n>${escapeHtml(f.filename)}</a>
        <span class="cl-dim" data-no-i18n>${fmtSize(f.size)}</span><span class="cl-dim">${f.play_url ? "放映" : /\.pdf$/i.test(f.filename) ? "滚动" : /\.pptx?$/i.test(f.filename) ? "下载后打开" : ""}</span><button class="linkbtn" data-rmfile="${f.id}">删除</button></div>`).join("")
        || `<p class="cl-dim">已有现成的 PDF 或 PPT 课件，可以直接传上来。</p>`}</div>
      <p class="cl-dim">PDF 学生在页面里往下滚着看；PPT 会转成一页一页的放映。</p>
      <div class="cl-hero-acts"><button class="secondary" id="ed-add-file">上传 PDF</button><button class="secondary" id="ed-add-ppt">上传 PPT</button></div>
      <input type="file" id="ed-file" accept=".pdf" hidden><input type="file" id="ed-ppt" accept=".ppt,.pptx" hidden><input type="file" id="ed-img" accept=".png,.jpg,.jpeg,.webp" hidden>
      </div>
      <div id="ed-pane-tasks" class="${cl.edPane === "tasks" ? "" : "hidden"}">
      <p class="cl-dim">学生看完这节课的课件，这里的题目就会放进他的「任务」里。</p>
      <div id="ed-tasks">${L.tasks.map(task).join("") || `<p class="cl-empty">这节课还没有题目。</p>`}</div>
      <button class="secondary" id="ed-add-task">加一个任务</button>
      </div>
      <div class="actions ed-save"><button class="primary big" id="ed-save">保存这节课</button></div>`;
    const sync = () => {     // 输入框 → cl.edit
      L.title = $("#ed-title").value; L.subject = $("#ed-subject").value; L.minutes = +$("#ed-minutes").value || 40; L.summary = $("#ed-summary").value;
      root.querySelectorAll(".ed-slide").forEach(el => { const s = L.slides[+el.dataset.i];
        s.title = el.querySelector('[data-f="title"]').value; s.ask = el.querySelector('[data-f="ask"]').value;
        s.lines = el.querySelector('[data-f="lines"]').value.split("\n").map(x => x.trim()).filter(Boolean); });
      root.querySelectorAll(".ed-task").forEach(el => { const t = L.tasks[+el.dataset.i];
        ["title", "instruction", "requirements", "hint"].forEach(k => { t[k] = el.querySelector(`[data-f="${k}"]`).value; });
        t.kind = el.querySelector('[data-f="kind"]').value; t.optional = el.querySelector('[data-f="optional"]').checked;
        t.minutes = +el.querySelector('[data-f="minutes"]').value || 15; });
    };
    const redo = (fn) => { sync(); fn(); renderEditor(); };
    const move = (arr, i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return; const x = arr[i]; arr[i] = arr[j]; arr[j] = x; };
    $("#ed-back").onclick = () => openClass();
    root.querySelectorAll("[data-edpane]").forEach(b => b.onclick = () => redo(() => { cl.edPane = b.dataset.edpane; }));
    $("#ed-add-slide").onclick = () => redo(() => L.slides.push({ title: "", lines: [], ask: "" }));
    $("#ed-add-task").onclick = () => redo(() => L.tasks.push({ kind: "practice", title: "", instruction: "", requirements: "", hint: "", minutes: 15 }));
    let picFor = -1;
    root.querySelectorAll(".ed-slide").forEach(el => { const i = +el.dataset.i, s = L.slides[i];
      el.querySelector("[data-up]").onclick = () => redo(() => move(L.slides, i, -1));
      el.querySelector("[data-down]").onclick = () => redo(() => move(L.slides, i, 1));
      el.querySelector("[data-del]").onclick = () => redo(() => L.slides.splice(i, 1));
      el.querySelector("[data-pic]").onclick = () => { picFor = i; $("#ed-img").click(); };
      const np = el.querySelector("[data-nopic]"); if (np) np.onclick = () => redo(() => { delete s.image; delete s.image_url; delete s.img; delete s.credit; });
      const nf = el.querySelector("[data-nofig]"); if (nf) nf.onclick = () => redo(() => { s.figures = []; s.figure_names = []; s.captions = []; });
    });
    root.querySelectorAll(".ed-task").forEach(el => { const i = +el.dataset.i;
      el.querySelector("[data-del]").onclick = () => redo(() => L.tasks.splice(i, 1)); });
    const files = `${API}/classroom/lessons/${L.id}/files`;
    $("#ed-img").onchange = async (e) => {
      const f = e.target.files[0]; if (!f || picFor < 0) return;
      try { const row = await clUpload(files, f); redo(() => { L.slides[picFor].image = row.id; L.slides[picFor].image_url = row.url; }); clToast(""); }
      catch (err) { clToast(err.message); }
    };
    $("#ed-add-file").onclick = () => $("#ed-file").click();
    $("#ed-add-ppt").onclick = () => $("#ed-ppt").click();
    $("#ed-file").onchange = $("#ed-ppt").onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const ppt = /\.pptx?$/i.test(f.name);
      clToast(ppt ? "正在上传并转成放映，可能要等半分钟…" : "正在上传…");
      try {
        const row = await clUpload(files, f); redo(() => { (L.files = L.files || []).push(row); });
        clToast(ppt && !row.play_url ? "PPT 传上来了，但没能转成放映，学生只能下载后打开。另存为 PDF 再传一份就能直接看。" : "");
      } catch (err) { clToast(err.message); }
    };
    root.querySelectorAll("[data-rmfile]").forEach(b => b.onclick = async () => {
      await api(`${files}/${b.dataset.rmfile}`, { method: "DELETE" }).catch(() => {});
      redo(() => { L.files = (L.files || []).filter(f => f.id !== b.dataset.rmfile); });
    });
    $("#ed-save").onclick = async () => {
      sync();
      try { await api(`${API}/classroom/lessons/${L.id}`, { method: "PUT", body: JSON.stringify(L) }); }
      catch (err) {
        let msg = "没有保存上，请再试一次。";
        try { msg = JSON.parse(String(err.message).replace(/^\d+ /, "")).detail || msg; } catch (e2) { /* 用默认那句 */ }
        clToast(msg); window.scrollTo(0, 0); return;
      }
      cl.tab = "library"; await openClass(); clToast("这节课保存好了。");
    };
  }
  async function openLesson(id) {
    try { cl.lesson = await api(`${API}/classroom/lessons/${id}`); }
    catch (e) { clToast("这节课暂时打不开，请检查网络后再试。"); return; }
    cl.lesson.tasks.forEach(t => { state.classQuests[t.task_id] = t.quest; });
    cl.page = 0;
    clPane("lesson");
    const L = cl.lesson, tb = L.textbook || {};
    $("#cl-lesson-title").textContent = L.title;
    $("#cl-lesson-meta").textContent = [tb.edition, tb.lesson, L.subject && !tb.edition ? L.subject : "", `${L.minutes} 分钟`].filter(Boolean).join(" · ");
    // 课题是按教材目录对的，目录没有官方核对过：这句话只给老师看
    $("#cl-lesson-note").classList.toggle("hidden", !(isTeacher() && tb.verified === false));
    // 这节课自带的附件 + 老师在这个班里另外传的。参考课例那份整份 PDF 和一页页的课件是同一个内容，只给老师（打印、投屏用）
    const mine = (L.files || []).filter(f => isTeacher() || !(L.builtin && f.id === "pdf"))
      .concat(((classOf(L.id) || {}).uploads || []).filter(u => !u.lesson_id || u.lesson_id === L.id));
    $("#cl-lesson-files").innerHTML = mine.length ? `<h3 class="cl-h">课件文件</h3>${uploadRows(mine, false)}` : "";
    bindViewer($("#cl-lesson-files"));
    cl.pdf = L.slides.length ? null : (mine.find(f => f.play_url || (f.viewable && /\.pdf$/i.test(f.filename))) || null);
    cl.deck = null;
    // 学生：课件看到最后一页，画画任务才出来，同时放进「任务」里。老师随时看得到
    cl.unlocked = isTeacher() || clSeen().indexOf(L.id) >= 0;
    $("#cl-lesson-done").classList.add("hidden");
    renderLessonTasks();
    renderSlide();
    if (!L.slides.length && !cl.pdf) lessonSeen();
  }
  function renderLessonTasks() {
    const L = cl.lesson, box = $("#cl-lesson-tasks");
    if (!cl.unlocked) {
      box.innerHTML = L.tasks.length ? `<p class="cl-locked">${icon("board", 20)}<span>看完课件，这节课的画画任务会放进「任务」里。</span></p>` : "";
      return;
    }
    const done = clDone(), group = (kind, name) => {
      const ts = L.tasks.filter(t => t.kind === kind); if (!ts.length) return "";
      return `<h3 class="cl-h">${name}</h3><div class="cl-tasks">${ts.map(t => `<div class="cl-task">
        <div class="cl-task-head"><b data-no-i18n>${escapeHtml(t.title)}</b><span class="cl-dim">${t.minutes} 分钟</span>${t.optional ? `<span class="cl-tag">选做</span>` : ""}
          ${done.indexOf(t.task_id) >= 0 ? `<span class="cl-tag ok">画过了</span>` : ""}</div>
        <p data-no-i18n>${escapeHtml(t.instruction)}</p>${t.requirements ? `<p class="cl-req" data-no-i18n><span>要做到</span>${escapeHtml(t.requirements)}</p>` : ""}
        ${isTeacher() ? "" : `<button class="primary" data-task="${t.task_id}">${done.indexOf(t.task_id) >= 0 ? "再画一张" : "开始画"}${icon("arrowRight", 16)}</button>`}</div>`).join("")}</div>`;
    };
    box.innerHTML = group("practice", "课堂练习") + group("homework", "课后作业");
    box.querySelectorAll("[data-task]").forEach(b => b.onclick = () => {
      const t = L.tasks.find(x => x.task_id === b.dataset.task);
      state.classroom = { class_code: (classOf(L.id) || {}).code || "", lesson_id: L.id };
      chooseQuest(t.quest, { entrypoint: "classroom", choice_source: "child_click" });
    });
  }
  /** 课件看完了：任务出来，放进「任务」，提醒一句 */
  function lessonSeen() {
    const L = cl.lesson;
    if (!L || isTeacher() || cl.unlocked) return;
    cl.unlocked = true;
    const n = classUnlock(L);
    renderLessonTasks();
    if (!n) return;
    const el = $("#cl-lesson-done");
    el.innerHTML = `<span class="cl-banner-ic">${icon("bulb", 24)}</span><div><b>课件看完了，有新任务</b>
      <span>${n} 个画画任务已经放进「任务」里。</span></div><button class="primary" id="cl-go-tasks">去任务看看${icon("arrowRight", 16)}</button>`;
    el.classList.remove("hidden");
    $("#cl-go-tasks").onclick = () => openTab("map");
  }
  function renderSlide() {
    const L = cl.lesson; if (!L) return;
    cl.page = clamp(cl.page, 0, L.slides.length - 1);
    const s = L.slides[cl.page], figs = (s || {}).figures || [], caps = (s || {}).captions || [];
    $("#cl-stage").classList.toggle("pdf", !s && !!cl.pdf);
    if (!s) {
      $("#cl-slide").className = "cl-slide";
      $("#cl-stage").classList.toggle("hidden", !cl.pdf);
      if (!cl.pdf) $("#cl-slide").innerHTML = "";
      else if (cl.pdf.play_url) pdfDeck($("#cl-slide"), cl.pdf.play_url, lessonSeen).then(d => { cl.deck = d; });
      else pdfView($("#cl-slide"), cl.pdf.url, lessonSeen);
      return;
    }
    $("#cl-stage").classList.remove("hidden");
    // 类名带 k- 前缀：原来直接用 kind（"cover"），撞上了网站封面的全局 .cover
    $("#cl-slide").className = "cl-slide" + (s.kind ? " k-" + s.kind : "") + (figs.length > 1 ? " many" : "")
      + (!s.kind && figs.length <= 1 && (s.image_url || figs.length) ? " k-side" : "");
    $("#cl-slide").innerHTML = `<h2 data-no-i18n>${escapeHtml(s.title)}</h2>
      ${s.image_url ? `<div class="cl-figs pic"><figure><img src="${s.image_url}" alt="">${s.credit ? `<figcaption data-no-i18n>${escapeHtml(s.credit)}</figcaption>` : ""}</figure></div>` : ""}
      ${figs.length ? `<div class="cl-figs">${figs.map((f, i) => `<figure>${f}${caps[i] ? `<figcaption data-no-i18n>${escapeHtml(caps[i])}</figcaption>` : ""}</figure>`).join("")}</div>` : ""}
      <ul>${(s.lines || []).map(t => `<li data-no-i18n>${escapeHtml(t)}</li>`).join("")}</ul>
      ${s.ask ? `<p class="cl-ask" data-no-i18n>${escapeHtml(s.ask)}</p>` : ""}`;
    $("#cl-page").textContent = `${cl.page + 1} / ${L.slides.length}`;
    $("#cl-prev").disabled = cl.page === 0; $("#cl-next").disabled = cl.page === L.slides.length - 1;
    const nx = L.slides[cl.page + 1];
    if (nx && nx.image_url) new Image().src = nx.image_url;      // 下一页的画先取着，翻过去不用等
    if (cl.page === L.slides.length - 1) lessonSeen();
  }
  function bindClass() {
    $("#cl-prev").onclick = () => { cl.page--; renderSlide(); };
    $("#cl-next").onclick = () => { cl.page++; renderSlide(); };
    $("#cl-back").onclick = () => openClass();
    $("#cl-viewer-close").onclick = () => { $("#cl-viewer").classList.add("hidden"); $("#cl-viewer-body").innerHTML = ""; };
    setTimeout(classNewDot, 0);      // lsGet 在后面才定义，等这一轮初始化跑完
    $("#cl-full").onclick = () => {
      const el = $("#cl-stage");
      if (document.fullscreenElement) document.exitFullscreen();
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    };
    document.addEventListener("keydown", (e) => {
      if ($("#view-class").classList.contains("hidden") || $("#class-lesson").classList.contains("hidden")) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target || {}).tagName || "")) return;
      const fwd = e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ", back = e.key === "ArrowLeft" || e.key === "PageUp";
      if (!fwd && !back) return;
      // 放映着的 PPT（浮层里的优先）用它自己的翻页；滚动的 PDF 不拦键盘
      const deck = !$("#cl-viewer").classList.contains("hidden") ? cl.viewDeck : cl.deck;
      if (deck) { e.preventDefault(); deck.go(fwd ? 1 : -1); return; }
      if (!cl.lesson || !cl.lesson.slides.length || !$("#cl-viewer").classList.contains("hidden")) return;
      e.preventDefault(); cl.page += fwd ? 1 : -1; renderSlide();
    });
  }
  bindClass();

  // ---------- canvas ----------
  const canvas = $("#canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true });
  const TOOLS = {
    pencil: { size: 1, alpha: 1, cap: "round", pressure: 0.4 },
    brush:  { size: 3, alpha: 0.9, cap: "round", pressure: 1 },
    marker: { size: 6, alpha: 0.35, cap: "square", pressure: 0 },
    eraser: { size: 6, alpha: 1, cap: "round", pressure: 0, color: "#ffffff" },
    // 专业版的笔：怎么画在 paint.js 里，这里只留笔尖预览要的粗细倍率
    charcoal: { size: 2.2 }, ink: { size: 2.6 }, wash: { size: 5 }, oil: { size: 4 },
  };
  let tool = "pencil", color = "#222222", size = 4, opacity = 1, drawing = false, last = null, strokeCount = 0, curStroke = null;
  // 下笔轻重：真笔的力度过一道曲线再给引擎（0 = 原样，1 = 轻轻画也出墨）。记在这台设备上，默认 1。
  // 默认 2（2026-12-21 用户真机：开方那一档还是「得非常用力」）。换了个键存：老键里存的是 0–1 那把尺子上的数。
  const penCurve = () => { const v = lsGet("artquest.pen_curve2"); return v == null || v === "" || isNaN(+v) ? 2 : clamp(Math.round(+v * 100) / 100, 0, 2); };
  let customBrush = null;      // 专业版正在用的自定义笔刷 {id, name, base, p}；tool 还是它的 base，所以按工具统计的东西都不用改
  // 每一步撤销是整张画布的 ImageData（1024×704×4 ≈ 2.9 MB）。40 步 + 40 步重做最多 230 MB，
  // iPad 上这么大的内存来回申请释放会带来 GC 停顿；20 步已经远超孩子实际会连撤的步数（2026-10-12）。
  const undoStack = [], redoStack = [], MAX_UNDO = 20;
  // The document behind the pixels: which strokes are currently on the canvas.
  // `undoDoc` / `redoDoc` stay index-aligned with the pixel stacks, so every
  // undo/redo/clear can say *which strokes* it took off and put back — without
  // that, a log with an undo in it cannot be replayed.
  let visible = [];
  const undoDoc = [], redoDoc = [];
  /** What changed between two document states, in painting order. */
  function docDiff(prev, next) {
    const before = new Set(prev), after = new Set(next);
    return { removed: prev.filter(id => !after.has(id)), restored: next.filter(id => !before.has(id)), visible_n: next.length };
  }

  // ===================== 专业版 =====================
  // 日常版和专业版是两套画法：日常版是原来那四支笔（Canvas2D 画线）；专业版换成 paint.js 的引擎——
  // 有纸纹和笔毛的画笔、图层、自定义画布。一张画从头到尾只用一套，开画那一刻定下来（state.proNext）。
  // 专业版里 `canvas` 只是**显示**：真正的像素在 `pro`（Paint 文档）里，每次改动把那一块合成好贴上来。
  // 所以交卷的 toDataURL、取色、空白检查这些读 `canvas` 的地方一行都不用改。
  let pro = null, proLayer = "L1", proLayerN = 1, proOpN = 0, proDirty = null, proRaf = 0, proScale = 1;
  const DAILY_SIZE = [1024, 704], CANVAS_MIN = 256, CANVAS_MAX = 4096;
  const CANVAS_PRESETS = [["1024x704", "标准"], ["2048x1408", "高清"], ["1536x2048", "竖幅"],
                          ["2048x2048", "方形"], ["fit", "贴合屏幕"], ["custom", "自定义"]];
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  // 研究组或网址可以把版本锁住（condition.edition / ?edition=pro）：锁了就不看学生自己存的那个，「我的」里的开关也收起来。
  // 存在浏览器里的选择忘了切、被别人切过，都不该让一整段写生画错版本。
  const editionLock = () => {
    const v = params.get("edition") || (state.condition || {}).edition || "";
    return v === "pro" || v === "daily" ? v : "";
  };
  const edition = () => editionLock() || (lsGet("artquest.edition") === "pro" ? "pro" : "daily");
  function proCanvasSize() {
    const m = /^(\d+)x(\d+)$/.exec(lsGet("artquest.canvas") || "");
    if (!m) return DAILY_SIZE.slice();
    return [clamp(+m[1], CANVAS_MIN, CANVAS_MAX), clamp(+m[2], CANVAS_MIN, CANVAS_MAX)];
  }
  /** 开画之前：这张画用哪一套、画布多大。印着图形的任务（M3 那类）图形是按标准画布画的，只能用日常版。 */
  function prepareCanvas(q) {
    const printed = q && q.stimulus && q.stimulus.kind === "fragments";
    state.proNext = edition() === "pro" && !!window.Paint && !printed;
    const [w, h] = state.proNext ? proCanvasSize() : DAILY_SIZE;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  const DAILY_TOOLS = ["pencil", "brush", "marker", "eraser"], PRO_TOOLS = ["pencil", "charcoal", "ink", "wash", "oil", "eraser"];
  function proStart() {
    const on = !!state.proNext;
    pro = on ? Paint.create({ width: canvas.width, height: canvas.height, background: "#ffffff" }) : null;
    proLayer = "L1"; proLayerN = 1; proOpN = 0; proDirty = null;
    // 粗细滑块的数字是按标准画布定的；画布大了笔跟着大，不然 4K 画布上最粗的笔也只是一根线
    proScale = on ? Math.max(1, Math.max(canvas.width, canvas.height) / 1024) : 1;
    document.body.classList.toggle("pro", on);
    $("#tools").innerHTML = (on ? PRO_TOOLS : DAILY_TOOLS).map(t =>
      `<button data-tool="${t}" title="${TOOL_NAMES[t]}" aria-label="${TOOL_NAMES[t]}">${icon(t, 21)}</button>`).join("");
    bindTools();
    $("#btn-layers").classList.toggle("hidden", !on);
    customBrush = null; $("#btn-brushes").classList.toggle("hidden", !on); $("#btn-brushes").classList.remove("active");
    $("#layers-panel").classList.add("hidden");
    if (on) proSyncLayers();
  }
  const penSize = () => pro ? R(size * proScale, 1) : size;
  function proPresent(rect) {
    if (!pro) return;
    rect = rect || { x: 0, y: 0, w: canvas.width, h: canvas.height };
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    const w = Math.min(canvas.width, rect.x + rect.w) - x, h = Math.min(canvas.height, rect.y + rect.h) - y;
    if (w <= 0 || h <= 0) return;
    const img = ctx.createImageData(w, h);
    pro.composite({ x, y, w, h }, img.data);
    ctx.putImageData(img, x, y);
  }
  /** 一帧里来了好几个采样点：把动到的地方并起来，下一帧贴一次。 */
  function proQueue(rect) {
    if (!rect) return;
    if (!proDirty) proDirty = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
    else {
      const x0 = Math.min(proDirty.x, rect.x), y0 = Math.min(proDirty.y, rect.y);
      const x1 = Math.max(proDirty.x + proDirty.w, rect.x + rect.w), y1 = Math.max(proDirty.y + proDirty.h, rect.y + rect.h);
      proDirty = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    if (!proRaf) proRaf = requestAnimationFrame(proFlush);
  }
  function proFlush() {
    if (proRaf) { cancelAnimationFrame(proRaf); proRaf = 0; }
    const r = proDirty; proDirty = null;
    if (r) proPresent(r);
  }
  /** 喂给引擎的必须是**记进日志的那个点**（已经取整过的），重放才会逐像素一样。 */
  const proFeed = (pt) => proQueue(pro.strokeTo(pt[0], pt[1], pt[3], pt[4], pt[5], pt[2]));
  function proDown() {
    const s = curStroke;
    s.layer = proLayer; s.engine = Paint.ENGINE;
    s.seed = (Math.random() * 0x7fffffff) | 0;      // 纸纹从哪起、每根笔毛多长：记下来，重放用同一个
    // 自定义笔刷：改了哪几项跟着这一笔记下来，重放时引擎按同一份再算
    if (customBrush && customBrush.base === s.tool) s.brush = { name: customBrush.name, base: customBrush.base, p: Object.assign({}, customBrush.p) };
    // 真笔的力度曲线（见 paint.js beginStroke）：只有真的报力度的笔才带，跟着这一笔记下来
    if (s.pressure_supported && penCurve() > 0) s.pcurve = penCurve();
    pro.beginStroke({ op: s.id, brush: s.tool, layer: s.layer, color: s.color, size: s.size, opacity: s.opacity, seed: s.seed, custom: s.brush, pcurve: s.pcurve });
    proFeed(s.points[0]);
  }
  /** 当前图层能不能落笔。藏起来的图层画了也看不见，不如直接说。 */
  function proCanDraw() {
    const l = pro.layer(proLayer);
    if (l && l.visible) return true;
    flashName("图层已隐藏"); return false;
  }
  /** 图层操作：每个都是一步——可撤销，进日志，重放时按顺序再做一遍。 */
  function proOp(kind, args) {
    if (!pro) return false;
    const id = "o" + String(++proOpN).padStart(5, "0");
    if (!pro.apply(Object.assign({ id, kind }, args))) return false;
    visible.push(id);
    logEvent(EV.LAYER_OP, Object.assign({ op_id: id, kind }, args));
    proPresent(); proSyncLayers();
    return true;
  }
  function proUndo(again) {
    const r = again ? pro.redo() : pro.undo();
    if (!r) return;
    proPresent();
    const prev = visible; visible = again ? prev.concat([r.op]) : prev.filter(i => i !== r.op);
    logEvent(again ? EV.REDO : EV.UNDO, docDiff(prev, visible));
    proSyncLayers();
  }
  /** 图层面板：最上面的图层排在最上面。 */
  function proSyncLayers() {
    if (!pro) return;
    if (!pro.layer(proLayer)) proLayer = pro.layers[pro.layers.length - 1].id;
    const list = $("#lp-list"), tw = 52, th = Math.max(20, Math.round(52 * canvas.height / canvas.width));
    list.innerHTML = pro.layers.slice().reverse().map(l =>
      `<div class="lp-row${l.id === proLayer ? " active" : ""}" data-layer="${l.id}">
         <canvas width="${tw}" height="${th}"></canvas><span class="lp-name" data-no-i18n>${escapeHtml(l.name)}</span>
         <button class="lp-eye${l.visible ? "" : " off"}" title="显示或隐藏" aria-label="显示或隐藏">${icon(l.visible ? "eye" : "eyeOff", 17)}</button>
       </div>`).join("");
    list.querySelectorAll(".lp-row").forEach(row => {
      const id = row.dataset.layer, c = row.querySelector("canvas").getContext("2d");
      const img = c.createImageData(tw, th); img.data.set(pro.thumb(id, tw, th)); c.putImageData(img, 0, 0);
      row.onclick = (e) => {
        if (e.target.closest(".lp-eye")) { proOp("layer_props", { layer: id, props: { visible: !pro.layer(id).visible } }); return; }
        proLayer = id; proSyncLayers();
      };
    });
    const cur = pro.layer(proLayer), i = pro.layers.indexOf(cur);
    $("#lp-opacity").value = Math.round(cur.opacity * 100);
    $("#lp-blend").value = cur.blend;
    $("#lp-add").disabled = pro.layers.length >= pro.maxLayers();
    $("#lp-up").disabled = i >= pro.layers.length - 1; $("#lp-down").disabled = i <= 0;
    $("#lp-merge").disabled = i <= 0; $("#lp-del").disabled = pro.layers.length < 2;
  }
  function bindLayerPanel() {
    $("#btn-layers").onclick = () => {
      const panel = $("#layers-panel");
      panel.classList.toggle("hidden"); proSyncLayers();
      // 浮在画布的右下角、dock 的正上方：不盖右栏的任务卡和「画好了」
      const dock = $("#view-draw .dock").getBoundingClientRect(), vp = viewport.getBoundingClientRect();
      panel.style.bottom = Math.max(8, innerHeight - dock.top + 8) + "px";
      panel.style.right = Math.max(8, innerWidth - vp.right + 8) + "px";
    };
    $("#lp-close").onclick = () => $("#layers-panel").classList.add("hidden");
    $("#lp-add").onclick = () => {
      const id = "L" + (++proLayerN), at = pro.layers.findIndex(l => l.id === proLayer) + 1;
      if (proOp("layer_add", { layer: id, index: at, name: `图层 ${proLayerN}` })) { proLayer = id; proSyncLayers(); }
    };
    $("#lp-del").onclick = () => proOp("layer_remove", { layer: proLayer });
    $("#lp-merge").onclick = () => proOp("layer_merge", { layer: proLayer });
    $("#lp-up").onclick = () => proOp("layer_move", { layer: proLayer, to: pro.layers.findIndex(l => l.id === proLayer) + 1 });
    $("#lp-down").onclick = () => proOp("layer_move", { layer: proLayer, to: pro.layers.findIndex(l => l.id === proLayer) - 1 });
    // 拖的时候不记：松手才算一步，不然撤销要按几十下
    $("#lp-opacity").onchange = (e) => proOp("layer_props", { layer: proLayer, props: { opacity: clamp(+e.target.value, 0, 100) / 100 } });
    $("#lp-blend").onchange = (e) => proOp("layer_props", { layer: proLayer, props: { blend: e.target.value } });
  }
  let syncEdition = () => {};
  /** 「我的」里的版本和画布大小。换了从下一张画开始算。 */
  function bindEdition() {
    // 「我的」里只留版本开关；画布在进任务之前选（askCanvas）
    const seg = $("#edition-seg");
    if (!seg) return;
    const sync = () => {
      seg.querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.edition === edition()));
      $("#edition-box").classList.toggle("locked", !!editionLock());     // 锁住的时候不摆一个点不动的开关
    };
    seg.querySelectorAll("button").forEach(b => b.onclick = () => { if (!editionLock()) lsSet("artquest.edition", b.dataset.edition); sync(); });
    sync(); syncEdition = sync;
  }

  function resetCanvas() { ctx.globalAlpha = 1; ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); undoStack.length = redoStack.length = 0; visible = []; undoDoc.length = redoDoc.length = 0; }
  /** The task's starting canvas. Mirrors artquest/reconstruct.draw_stimulus()
   *  exactly — replay is `initial canvas + strokes + events`, so if these two
   *  drew different fragments every such session would fail its QC replay check.
   *  Drawn before the undo stack exists, so it can never be undone away. */
  // The task's printed figures live here too, so the eraser can lift the
  // child's own marks off them without taking them away: in the paradigm M3
  // borrows, the fragments are printed on the sheet and cannot be rubbed out.
  // Erasing them would quietly void the manipulation for that session.
  let stimulusCanvas = null, eraserPattern = null;
  function buildStimulusLayer(stim) {
    stimulusCanvas = document.createElement("canvas");
    stimulusCanvas.width = canvas.width; stimulusCanvas.height = canvas.height;
    const sctx = stimulusCanvas.getContext("2d");
    sctx.fillStyle = "#fff"; sctx.fillRect(0, 0, canvas.width, canvas.height);
    if (stim && stim.kind === "fragments") paintFragments(sctx, stim);
    eraserPattern = ctx.createPattern(stimulusCanvas, "no-repeat");
  }
  function drawStimulus(stim) {
    buildStimulusLayer(stim);
    if (!stim || stim.kind !== "fragments") return;
    paintFragments(ctx, stim);
  }
  function paintFragments(ctx, stim) {
    ctx.save();
    ctx.globalAlpha = 1; ctx.strokeStyle = stim.stroke || "#3a3a3a";
    ctx.fillStyle = stim.stroke || "#3a3a3a"; ctx.lineWidth = stim.width || 3;
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    const R = Math.PI / 180;
    (stim.items || []).forEach(it => {
      ctx.beginPath();
      if (it.type === "dot") { ctx.arc(it.x, it.y, it.r, 0, Math.PI * 2); ctx.fill(); return; }
      if (it.type === "line") { ctx.moveTo(it.x1, it.y1); ctx.lineTo(it.x2, it.y2); }
      else if (it.type === "arc") { ctx.arc(it.cx, it.cy, it.r, it.a0 * R, it.a1 * R); }
      else if (it.type === "corner") { ctx.moveTo(it.x, it.y); ctx.lineTo(it.x, it.y + it.h); ctx.lineTo(it.x + it.w, it.y + it.h); }
      else if (it.type === "curve") { ctx.moveTo(it.x1, it.y1); ctx.quadraticCurveTo(it.cx, it.cy, it.x2, it.y2); }
      else if (it.type === "rect_open") {
        const g = it.gap || "top", x = it.x, y = it.y, w = it.w, h = it.h;
        const side = { top: [x, y, x + w, y], right: [x + w, y, x + w, y + h],
                       bottom: [x, y + h, x + w, y + h], left: [x, y, x, y + h] };
        Object.keys(side).forEach(k => { if (k !== g) { const p = side[k]; ctx.moveTo(p[0], p[1]); ctx.lineTo(p[2], p[3]); } });
      }
      ctx.stroke();
    });
    ctx.restore();
  }
  function pos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height, p: e.pressure || 0.5 };
  }
  function pushUndo() {
    undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height)); undoDoc.push(visible.slice());
    if (undoStack.length > MAX_UNDO) { undoStack.shift(); undoDoc.shift(); }
    redoStack.length = redoDoc.length = 0;
  }
  /** 这一笔用多浓的颜色。
   *
   *  原来是 `TOOLS[tool].alpha`——浓淡是工具的属性，孩子动不了。
   *  但 stroke 一直在记 `opacity`，`reconstruct.py` 也一直是**按这个字段**合成的
   *  （连同一笔自我重叠的 1-(1-a)^k 都算），并不是查工具表。
   *  所以把它放开给孩子，重建和 QC 一行都不用改。
   *  橡皮例外：它擦回初始画布，半透明的橡皮只会擦出一团脏东西。 */
  const toolAlpha = () => tool === "eraser" ? 1 : opacity;
  function strokeStyle(p) {
    const t = TOOLS[tool];
    const w = size * t.size * (t.pressure ? (1 - t.pressure + t.pressure * 2 * p) : 1);
    ctx.lineWidth = Math.max(0.5, w); ctx.lineCap = t.cap; ctx.lineJoin = "round";
    // the eraser paints back the starting canvas, so it removes the child's
    // marks and never the task's printed stimulus
    ctx.strokeStyle = (tool === "eraser" && eraserPattern) ? eraserPattern : (t.color || color);
    ctx.globalAlpha = toolAlpha();
  }
  // -- stroke recording: the core process datum. Raw points only —
  //    speed / length / hesitation / rhythm are derived offline, never here.
  const R = (v, n) => { const f = Math.pow(10, n); return Number.isFinite(v) ? Math.round(v * f) / f : 0; };
  /** 把两个颜色按比例混一下，自己算。
   *  CSS 的 color-mix() 要 Chrome 111+；低版本会把**整条**声明丢掉，
   *  于是立体下沿、柔光圈这些直接消失且不报错。算好再塞进去就没这问题。 */
  function mixHex(hex, pct, other) {
    const rgb = (h) => {
      h = String(h).replace("#", "");
      if (h.length === 3) h = h.split("").map(c => c + c).join("");
      return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    };
    const a = rgb(hex), b = rgb(other), p = pct / 100;
    return "#" + a.map((v, i) => Math.round(v * p + b[i] * (1 - p))
      .toString(16).padStart(2, "0")).join("");
  }
  /** Does this pointer actually measure pressure and tilt?
   *  A mouse reports a constant pressure of 0.5 and no tilt. Logging that as a
   *  reading would put a fabricated number in every point of every mouse-drawn
   *  stroke, and offline analysis could not tell it from a real one — so an
   *  unsupported channel is recorded as null, never as a plausible value. */
  const hasPen = (e) => e.pointerType === "pen";
  /** 手指的接触面有多大（CSS 像素，长轴）。
   *  手指没有压力传感器，但按得重、接触面就大——这是一个**代理量**，所以单独占一格，
   *  绝不写进 pressure 那一格。屏幕不报接触面时 width/height 是规范规定的默认值 1，
   *  那不是读数，记 null。 */
  const contactOf = (e) => {
    if (e.pointerType !== "touch") return null;
    const w = e.width || 0, h = e.height || 0;
    return (w > 1 || h > 1) ? R(Math.max(w, h), 1) : null;
  };
  /** 一个采样点：`[x, y, dt, pressure, tiltX, tiltY]`，笔和手指再多两格 `twist, contact`。
   *  鼠标什么都测不了，停在六格，不为它多写两个 null。 */
  /** iPad 的 Safari 会把同一批合并采样连着交两次（2026-12-20 真 Pencil 的数据里看到的：a b c d a b c d）。
   *  照单全收的话笔尖每 16 毫秒往回跳一次再重走一遍——线看着断断续续，日志也大了一倍。
   *  和上一批里一模一样的采样（位置、力度、倾角都相同）不要。每一笔开头清空。 */
  let lastBatch = new Set();
  const sampleKey = (ev) => `${ev.clientX}|${ev.clientY}|${ev.pressure}|${ev.tiltX}|${ev.tiltY}`;
  function freshSamples(list) {
    const keys = list.map(sampleKey), out = list.filter((ev, i) => !lastBatch.has(keys[i]));
    lastBatch = new Set(keys);
    return out;
  }
  function samplePoint(e, t0, lag) {
    const q = pos(e), pen = hasPen(e);
    // 一笔里的时间只往前走（lag 给了才是这一笔中途的点；落笔那个点这时 curStroke 还是上一笔）
    const prev = lag != null && curStroke && curStroke.points.length ? curStroke.points[curStroke.points.length - 1][2] : 0;
    const pt = [R(q.x, 1), R(q.y, 1), Math.max(prev, Math.round(elapsed() - t0 - (lag || 0))),
            pen ? R(e.pressure, 3) : null,
            pen ? Math.round(e.tiltX || 0) : null,
            pen ? Math.round(e.tiltY || 0) : null];
    if (pen || e.pointerType === "touch") pt.push(pen ? Math.round(e.twist || 0) : null, contactOf(e));
    return pt;
  }
  function beginStroke(e) {
    lastBatch = new Set();
    buddyQuiet(true);
    const t0 = elapsed();
    const id = "s" + String(++strokeCount).padStart(5, "0");
    curStroke = { id, t0, tool, color: TOOLS[tool].color || color, size: penSize(), opacity: toolAlpha(),
      erase: tool === "eraser", pointer_type: e.pointerType || "",
      // the stroke says whether these channels were measured at all
      pressure_supported: hasPen(e), tilt_supported: hasPen(e),
      zoom: view.z, points: [samplePoint(e, t0)] };
    // logged at pen-down, not at pen-up: planning latency and first-stroke
    // region are about when the child *started*, not when they let go
    logEvent(EV.STROKE_START, { stroke_id: id, tool: curStroke.tool, color: curStroke.color,
      size: curStroke.size, erase: curStroke.erase, pointer_type: curStroke.pointer_type, zoom: R(view.z, 3) });
  }
  function finishStroke() {
    if (!curStroke) return;
    const s = curStroke; curStroke = null;
    if (pro) { proQueue((pro.endStroke() || {}).rect); proFlush(); }
    const id = s.id, last_pt = s.points[s.points.length - 1];
    // 一笔 = 几何 + 时间 + 工具状态，别的都不存。
    // t_end 是 t0_ms + 最后一个点的 dt，能算出来就不写进去；
    // zoom 和两个 *_supported 留着是因为它们算不出来：前者是画这一笔时孩子看到的画面，
    // 后者说明 null 是「没有这个传感器」而不是「传感器读到了空」。
    ArtLog.stroke({ stroke_id: id, phase: state.phase, op: s.erase ? "erase" : "draw",
      tool: s.tool, color: s.color, size: s.size, opacity: s.opacity,
      pointer: s.pointer_type, pressure_supported: s.pressure_supported,
      tilt_supported: s.tilt_supported,
      // 这两条要看完整一笔才知道：不带笔身旋转的笔 twist 恒为 0，不报接触面的屏幕 contact 恒为 null
      twist_supported: s.points.some(p => !!p[6]),
      contact_supported: s.points.some(p => p[7] != null),
      zoom: R(s.zoom, 3),
      // 专业版：画在哪一层、用哪个随机种子、哪一版引擎——按日志重放缺一不可
      ...(s.engine ? { layer: s.layer, seed: s.seed, engine: s.engine } : {}),
      ...(s.brush ? { brush: s.brush } : {}),
      ...(s.pcurve ? { pcurve: s.pcurve } : {}),
      t0_ms: Math.round(s.t0), points: s.points });
    visible.push(id);
    // the same stroke also lands in the unified event timeline, cross-referenced by id
    logEvent(s.erase ? EV.ERASE : EV.STROKE_END, { stroke_id: id, tool: s.tool, color: s.color,
      size: s.size, n: s.points.length, dur_ms: last_pt[2] });
  }
  // ===== iPad：一根手指画，两根手指看 =====
  // 捏合缩放、双指拖动平移、双指轻点撤销、三指轻点重做（Procreate 的那套手势）。
  // 它们走的是和滚轮/按钮同一个 zoomAt / PAN 通道，所以日志里是同一种记录，
  // 只有 source 不一样——分析时「他什么时候放大去抠细节」不会因为换了设备就断掉。
  const touches = new Map();          // pointerId -> {x, y}
  let gesture = null;
  let penSeen = false;                // 见过手写笔之后，手指就只当手势用（防手掌误触）
  const _mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const _dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  /** 第二根手指落下时，第一根手指刚蹭出来的那道印子不算数。
   *  不是偷偷删掉：画面回退，日志里记一条 STROKE_CANCELLED，
   *  所以「这一笔没被留下」本身也是可读的过程信息。 */
  function cancelStroke(reason) {
    if (!drawing || !curStroke) return;
    drawing = false; ctx.globalAlpha = 1;
    const s = curStroke; curStroke = null;
    if (pro) { proQueue(pro.cancelStroke()); proFlush(); }
    else if (undoStack.length) { ctx.putImageData(undoStack.pop(), 0, 0); undoDoc.pop(); }
    logEvent(EV.STROKE_CANCELLED, { stroke_id: s.id, reason, n: s.points.length });
  }

  /** 手指的坐标是 clientX/clientY（整页的），而 view.tx/ty 量的是**框内**的位移。
   *  两者差着框的左上角——滚轮那条路早就减掉了 r.left/r.top，捏合这条路没减，
   *  于是「手指按住的那一点不动」根本没做到：一捏，画面整个往上跳一个顶栏的高度
   *  （iPad 上大约 150px）。触摸屏才走这条路，所以这个毛病只在 pad 上犯。
   *  这里在手势开始时就把中点折进框内坐标，后面全程用同一套单位。 */
  function startGesture() {
    const pts = [...touches.values()];
    if (pts.length < 2) return;
    const m = _mid(pts[0], pts[1]), r = viewport.getBoundingClientRect();
    gesture = { n: touches.size, t0: elapsed(), moved: 0,
                d0: _dist(pts[0], pts[1]), z0: view.z, mx0: m.x - r.left, my0: m.y - r.top,
                tx0: view.tx, ty0: view.ty,
                panFrom: [Math.round(view.tx), Math.round(view.ty)], points: [] };
  }
  function moveGesture() {
    const pts = [...touches.values()];
    if (!gesture || pts.length < 2) return;
    gesture.n = Math.max(gesture.n, touches.size);
    const r = viewport.getBoundingClientRect();
    const _m = _mid(pts[0], pts[1]), d = _dist(pts[0], pts[1]);
    const m = { x: _m.x - r.left, y: _m.y - r.top };     // 和 view.tx/ty 同一套坐标
    gesture.moved = Math.max(gesture.moved, Math.hypot(m.x - gesture.mx0, m.y - gesture.my0),
                             Math.abs(d - gesture.d0));
    const prev = view.z;
    // 一步算完：让「手指落下时那个中点下面的画布位置」始终待在当前中点下面
    const z = clamp(gesture.d0 > 0 ? gesture.z0 * (d / gesture.d0) : view.z, MIN_ZOOM, MAX_ZOOM);
    const lx = (gesture.mx0 - gesture.tx0) / gesture.z0, ly = (gesture.my0 - gesture.ty0) / gesture.z0;
    view.z = z;
    view.tx = m.x - lx * z;
    view.ty = m.y - ly * z;
    applyView();
    if (Math.abs(z - prev) > 1e-4) noteZoom(prev, "pinch");
    if (gesture.points.length < MAX_GESTURE_STEPS)
      gesture.points.push([Math.round(elapsed() - gesture.t0), Math.round(view.tx), Math.round(view.ty)]);
    markActive();
  }
  function endGesture() {
    const g = gesture; gesture = null;
    if (!g) return;
    // 轻点：两根手指点一下撤销，三根手指点一下重做
    if (g.moved < 12 && elapsed() - g.t0 < 300) {
      if (g.n >= 3) redo(); else undo();
      return;
    }
    const to = [Math.round(view.tx), Math.round(view.ty)];
    if (g.points.length && (to[0] !== g.panFrom[0] || to[1] !== g.panFrom[1]))
      logEvent(EV.PAN, { from: g.panFrom, to, zoom: R(view.z, 3),
        dur_ms: Math.round(elapsed() - g.t0), points: g.points, source: "touch" });
    flushZoom();
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "pen") penSeen = true;
    if (eyedrop) { e.preventDefault(); canvas.setPointerCapture(e.pointerId); dropping = true; sampleAt(e); return; }
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size >= 2) {
        e.preventDefault();
        cancelStroke("multitouch");
        if (zoomAllowed()) startGesture();
        return;
      }
      // 手里拿着笔的时候，落在屏幕上的手指是手掌，不是画笔
      if (penSeen) { e.preventDefault(); return; }
    }
    if (wantsPan(e)) { e.preventDefault(); panStart(e); return; }
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (state.timeUp) return;
    flushZoom();   // a zoom gesture closes before the stroke it was made for
    if (pro && !proCanDraw()) return;
    canvas.setPointerCapture(e.pointerId); drawing = true; last = pos(e);
    if (pro) { beginStroke(e); proDown(); markActive(); return; }
    pushUndo(); beginStroke(e);
    strokeStyle(last.p); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(last.x + 0.01, last.y); ctx.stroke();
    markActive();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (dropping) { sampleAt(e); return; }
    if (e.pointerType === "touch" && touches.has(e.pointerId)) {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gesture) { e.preventDefault(); return moveGesture(); }
    }
    if (panning) return panMove(e);
    if (!drawing) return;
    // coalesced events keep the full input rate of a pen (up to ~240 Hz)
    const evs = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
    freshSamples(evs.length ? evs : [e]).forEach(ev => {
      // 合并事件里每个采样各有各的时间：按它比这次派发早了多少往回拨，不然一批四个点记成同一毫秒
      const lag = clamp((e.timeStamp - ev.timeStamp) || 0, 0, 100);
      if (pro) { if (curStroke) { const pt = samplePoint(ev, curStroke.t0, lag); curStroke.points.push(pt); proFeed(pt); } return; }
      const p = pos(ev); strokeStyle(p.p);
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p;
      if (curStroke) curStroke.points.push(samplePoint(ev, curStroke.t0, lag));
    });
    markActive();
  });
  const endStroke = (e) => {
    if (dropping) { if (!e || e.type !== "pointerleave") commitDrop(); return; }
    if (e && e.pointerType === "touch") {
      touches.delete(e.pointerId);
      if (gesture && touches.size < 2) { endGesture(); return; }
      if (gesture) return;
    }
    if (panning) return panEnd();
    if (drawing) { drawing = false; ctx.globalAlpha = 1; finishStroke(); }
    buddyQuiet(false);
  };
  canvas.addEventListener("pointerup", endStroke); canvas.addEventListener("pointercancel", endStroke); canvas.addEventListener("pointerleave", endStroke);

  // ---------- view: zoom / pan ----------
  // A *view* transform, never a drawing transform. The canvas element is scaled
  // and translated with CSS; the drawing context never learns about it. Pointer
  // coordinates go through getBoundingClientRect(), which already reports the
  // transformed box, so `pos()` keeps returning canvas pixels at every zoom
  // level — stroke data, undo, snapshots and replay are all untouched by zoom.
  // What zoom *does* change is what the child could see, so each stroke records
  // the zoom it was drawn at and each gesture lands in the event log.
  const viewport = $("#viewport");
  const MIN_ZOOM = 1, MAX_ZOOM = 8, ZOOM_STEP = 1.25;
  const ZOOM_SETTLE_MS = 300;   // a burst of wheel ticks is one gesture
  const MAX_GESTURE_STEPS = 80;
  const view = { z: 1, tx: 0, ty: 0 };
  let handMode = false, spaceDown = false, panning = null, zoomGesture = null, zoomTimer = null;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const zoomAllowed = () => state.condition.zoom_allowed !== false;
  const drawViewOpen = () => !$("#view-draw").classList.contains("hidden");
  const wantsPan = (e) => zoomAllowed() && (handMode || spaceDown || e.button === 1);

  /** 画布必须整张看得见。
   *
   *  样式表里写的是 `canvas { max-height:100% }`，它**解析不出值**：
   *  .canvas-viewport 的高度是 flex 收缩出来的，specified height 还是 auto，
   *  百分比没有可依的高度，于是 max-height 计算成 none——画布按宽度撑满、
   *  比框高出一截，被 overflow:hidden 切掉。iPad 横屏上下各切 22px（整幅画的
   *  7.7%），桌面各切 16px。孩子看不到自己画到了边上没有，而构图这一维评的
   *  正是他从来没看全过的那个框。
   *
   *  所以上限按**像素**写进 style：先松开让布局自己说有多少地方，再按量到的
   *  高度封顶。画布小于框的那一边留白是白的，和画布同色，看不出来。 */
  function fitCanvas() {
    if (!viewport) return;
    const studio = $("#view-draw .studio"), stage = $("#view-draw .stage");
    if (studio) { studio.style.gridTemplateRows = ""; studio.style.gridTemplateColumns = ""; }   // 先松开再量
    canvas.style.maxHeight = "";                 // 先松开，否则量到的是上一次的结果
    // 画布的高度上限**只能问 viewport**：它是 flex 子项，画布的自然高度一旦
    // 超过能给的空间就会被压缩，压缩后的 clientHeight 正是画布该有的上限。
    // 换成 stage.clientHeight 就是拿了压缩**前**的空间，画布照着长出去，
    // 再被 overflow:hidden 切掉——test_no_edge_of_the_canvas_is_cut_off 守的就是这个。
    const avail = viewport.clientHeight;
    if (avail > 0) canvas.style.maxHeight = avail + "px";
    // 这一屏留给画布的地方有多大：记下来，选画布时「贴合屏幕」按它定形状（见 fitCanvasSize）。
    // 宽屏是格子，行列刚松开，画布区的宽高由格子定；单列排的时候只有右栏收起来高度才是定的。
    if (stage && stage.clientWidth > 0) {
      const off = document.body.classList.contains("brief-off"), isGrid = studio && getComputedStyle(studio).display === "grid";
      const bh = isGrid || off ? stage.clientHeight : Math.round(innerHeight * 0.46);
      if (bh > 0) {
        let all = {};
        try { all = JSON.parse(lsGet("artquest.stage_box") || "{}") || {}; } catch (e) { all = {}; }
        const key = `${innerWidth}x${innerHeight}|${off ? 1 : 0}`;
        if (!all[key] || all[key][0] !== stage.clientWidth || all[key][1] !== bh) {
          const keys = Object.keys(all); if (keys.length > 8) delete all[keys[0]];
          all[key] = [stage.clientWidth, bh]; lsSet("artquest.stage_box", JSON.stringify(all));
        }
      }
    }
    // 画布是 1024:704（1.45），画布区通常比这更扁，于是画布总是**宽度先到顶**、
    // 高度余出一截。那一截不处理的话：居中会让三列的顶边各错开一半，
    // 全甩到底下又会在画布和 dock 之间裂出一条空带。
    // 所以把第一行收到画布的实高——顶边齐，dock 也贴着画布。
    // 右栏跨这两行，跟着一起收，它底部的主按钮就和 dock 落在同一条线上。
    // 窄屏是 flex 单列，这个属性不起作用，设了也无害。
    // 收行高是另一回事，那要问 stage —— 它才知道这一行**本来**有多少高度。
    const h = canvas.offsetHeight, room = stage ? stage.clientHeight : avail;
    if (studio && h > 0 && h < room - 1) studio.style.gridTemplateRows = h + "px auto";
    // 左边细条和画布等高：撤销/重做各占一头，两根槽把剩下的高度平分。
    // 槽 = 轨道 --sl-len + 22px 的圆头余量；元素之间 10px。
    const rail = $("#view-draw .railbar");
    if (rail && h > 0 && getComputedStyle(rail).flexDirection === "column") {
      const btns = [...rail.querySelectorAll(".railbtn")].filter(b => !b.classList.contains("hidden"));
      const btnH = btns.reduce((a, b) => a + b.offsetHeight, 0), items = btns.length + 2;
      const sl = Math.floor((h - btnH - 10 * (items - 1) - 44) / 2);
      rail.style.setProperty("--sl-len", clamp(sl, 100, 320) + "px");
    }
    // 视口矮的时候（真 iPad 的 Safari 有工具栏，比模拟器矮一截）画布是**高度**先到顶，
    // 宽度占不满中间那一列：画布在列里居中，dock 和右栏却还按整列排——
    // dock 比画框宽出一截，右栏离画布比离 dock 远。把中间那一列收到画布的实宽，
    // 三列一起在屏幕里居中，细条、画布、dock、右栏就永远贴在一起。
    // 宽度先到顶的时候实宽就是整列，等于没改。
    const w = canvas.offsetWidth, grid = studio && getComputedStyle(studio).display === "grid";
    if (grid && stage && w > 0 && w < stage.clientWidth - 1) {
      const cols = getComputedStyle(studio).gridTemplateColumns.split(" ");
      // 专业版的竖幅画布很窄：中间那列跟着收到那么窄的话 dock 要折三四行。给它留个底，画布在列里居中。
      // 右栏收起来时 dock 上多一颗「画好了」，再给宽一点让它排成一行——折成三行反而把画布压矮了。
      const briefOff = document.body.classList.contains("brief-off");
      const floor = briefOff ? Math.min(stage.clientWidth, 940) : pro ? Math.min(stage.clientWidth, 560) : 0;
      // 右栏收起来时只有两列（细条 | 画布）
      const setCol = (cw) => { if (cols.length === 3 || cols.length === 2) studio.style.gridTemplateColumns = [cols[0], `${Math.max(cw, floor)}px`, ...cols.slice(2)].join(" "); };
      setCol(w);
      // 列收窄之后 dock 可能多折一行，把画布区压矮——画布还按刚才量的高度长着，就被框切掉了。
      // 所以收完再量：框比画布矮就按框重新封顶（画布变矮也就变窄，列再跟一次）。标准画布走不到这儿。
      for (let i = 0; i < 4; i++) {
        const room2 = viewport.clientHeight;
        if (!(room2 > 0 && room2 < canvas.offsetHeight - 0.5)) break;
        canvas.style.maxHeight = room2 + "px"; setCol(canvas.offsetWidth);
      }
    }
    applyView();                                  // 框变了，平移的边界跟着变
  }
  // 右栏（任务卡 / 参考图 / 彩点）能收起来，画布拿走那块地方。记在这台设备上；收起来时「画好了」在 dock 上。
  const BRIEF_KEY = "artquest.brief_off";
  function setBrief(off, remember) {
    document.body.classList.toggle("brief-off", off);
    const b = $("#btn-brief"), t = off ? "展开右栏" : "收起右栏";
    b.classList.toggle("active", off); b.title = T(t); b.setAttribute("aria-label", T(t)); b.setAttribute("aria-pressed", String(off));
    $("#btn-submit-dock").classList.toggle("hidden", !off);
    if (remember) lsSet(BRIEF_KEY, off ? "1" : "0");
    if (drawViewOpen()) fitCanvas();      // fitCanvas 末尾会按新框重新夹一次平移
  }
  $("#btn-brief").onclick = () => setBrief(!document.body.classList.contains("brief-off"), true);
  $("#btn-submit-dock").onclick = () => {
    // 收尾那几步（空画布的提示、修改阶段的按钮）都在右栏里：交的时候把它放回来再点
    const sub = $("#btn-submit");
    setBrief(false, false);
    sub.click();
  };
  let fitPending = false;
  const scheduleFit = () => {
    if (fitPending) return;
    fitPending = true;
    requestAnimationFrame(() => { fitPending = false; if (drawViewOpen()) fitCanvas(); });
  };
  addEventListener("resize", scheduleFit);
  addEventListener("orientationchange", scheduleFit);
  if (window.visualViewport) visualViewport.addEventListener("resize", scheduleFit);

  function applyView() {
    const w = viewport.clientWidth, h = viewport.clientHeight;
    // the artwork always covers the viewport — no drifting off into empty space
    view.tx = clamp(view.tx, w - w * view.z, 0);
    view.ty = clamp(view.ty, h - h * view.z, 0);
    canvas.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.z})`;
    $("#zoom-level").textContent = Math.round(view.z * 100) + "%";
    viewport.classList.toggle("grab", !panning && (handMode || spaceDown) && zoomAllowed());
  }

  /** Zoom about a point in viewport coordinates, keeping that point still. */
  function zoomAt(z, cx, cy, source) {
    const prev = view.z;
    z = clamp(z, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(z - prev) < 1e-4) return;
    const lx = (cx - view.tx) / prev, ly = (cy - view.ty) / prev;
    view.z = z; view.tx = cx - lx * z; view.ty = cy - ly * z;
    applyView(); noteZoom(prev, source);
  }

  function resetView(source) {
    const prev = view.z, moved = view.z !== 1 || view.tx || view.ty;
    view.z = 1; view.tx = view.ty = 0; applyView();
    if (moved && source) noteZoom(prev, source);
  }

  // A gesture is logged as one record with its raw steps inside — the same
  // shape as a stroke, so the log keeps the trace without a flood of rows.
  function noteZoom(from, source) {
    const t = elapsed();
    if (!zoomGesture) zoomGesture = { t0: t, from, source, steps: [] };
    if (zoomGesture.steps.length < MAX_GESTURE_STEPS)
      zoomGesture.steps.push([Math.round(t - zoomGesture.t0), R(view.z, 3)]);
    clearTimeout(zoomTimer); zoomTimer = setTimeout(flushZoom, ZOOM_SETTLE_MS);
    markActive();
  }
  function flushZoom() {
    clearTimeout(zoomTimer); zoomTimer = null;
    const g = zoomGesture; zoomGesture = null;
    if (!g) return;
    logEvent(EV.ZOOM, { from: R(g.from, 3), to: R(view.z, 3), source: g.source,
      at: [Math.round(view.tx), Math.round(view.ty)],
      dur_ms: Math.round(elapsed() - g.t0), steps: g.steps });
  }

  function panStart(e) {
    canvas.setPointerCapture(e.pointerId);
    panning = { id: e.pointerId, x: e.clientX, y: e.clientY, t0: elapsed(),
                from: [Math.round(view.tx), Math.round(view.ty)], points: [] };
    viewport.classList.add("panning"); viewport.classList.remove("grab");
  }
  function panMove(e) {
    if (e.pointerId !== panning.id) return;
    view.tx += e.clientX - panning.x; view.ty += e.clientY - panning.y;
    panning.x = e.clientX; panning.y = e.clientY;
    applyView();
    if (panning.points.length < MAX_GESTURE_STEPS)
      panning.points.push([Math.round(elapsed() - panning.t0), Math.round(view.tx), Math.round(view.ty)]);
    markActive();
  }
  function panEnd() {
    const g = panning; panning = null;
    viewport.classList.remove("panning"); applyView();
    if (!g || !g.points.length) return;     // a click that never moved is not a pan
    logEvent(EV.PAN, { from: g.from, to: [Math.round(view.tx), Math.round(view.ty)],
      zoom: R(view.z, 3), dur_ms: Math.round(elapsed() - g.t0), points: g.points });
  }

  viewport.addEventListener("wheel", (e) => {
    if (!zoomAllowed()) return;
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    zoomAt(view.z * Math.pow(1.0015, -e.deltaY), e.clientX - r.left, e.clientY - r.top, "wheel");
  }, { passive: false });

  const stepZoom = (f, source) => {
    const r = viewport.getBoundingClientRect();
    zoomAt(view.z * f, r.width / 2, r.height / 2, source);
  };
  $("#btn-zoom-in").onclick = () => stepZoom(ZOOM_STEP, "button");
  $("#btn-zoom-out").onclick = () => stepZoom(1 / ZOOM_STEP, "button");
  $("#btn-zoom-reset").onclick = () => resetView("button");
  $("#btn-hand").onclick = () => {
    handMode = !handMode;
    $("#btn-hand").classList.toggle("active", handMode); applyView(); syncName();
  };

  function undo() {
    if (pro) return proUndo(false);
    if (!undoStack.length) return;
    redoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height)); redoDoc.push(visible.slice());
    ctx.putImageData(undoStack.pop(), 0, 0);
    const prev = visible; visible = undoDoc.pop() || [];
    logEvent(EV.UNDO, docDiff(prev, visible));
  }
  function redo() {
    if (pro) return proUndo(true);
    if (!redoStack.length) return;
    undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height)); undoDoc.push(visible.slice());
    ctx.putImageData(redoStack.pop(), 0, 0);
    const prev = visible; visible = redoDoc.pop() || [];
    logEvent(EV.REDO, docDiff(prev, visible));
  }
  $("#btn-undo").onclick = undo; $("#btn-redo").onclick = redo;
  const clearModal = $("#clear-modal");
  $("#btn-clear").onclick = () => {
    const n = visible.length;
    $("#clear-body").textContent = pro ? "将清空当前图层，之后可以用「撤销」恢复。" : n
      ? `将清除这 ${n} 笔，之后可以用「撤销」恢复。`
      : "画布上还没有内容。";
    clearModal.classList.remove("hidden");
  };
  $("#btn-clear-keep").onclick = () => clearModal.classList.add("hidden");
  $("#btn-clear-go").onclick = () => {
    clearModal.classList.add("hidden");
    if (pro) { proOp("layer_clear", { layer: proLayer }); return; }
    pushUndo(); ctx.globalAlpha = 1; ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const prev = visible; visible = [];
    logEvent(EV.CLEAR, docDiff(prev, visible));
  };
  document.addEventListener("keydown", (e) => {
    if (!drawViewOpen()) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    if (!zoomAllowed()) return;
    if (e.code === "Space" && !spaceDown) { spaceDown = true; e.preventDefault(); applyView(); }
    if (e.key === "+" || e.key === "=") { e.preventDefault(); stepZoom(ZOOM_STEP, "key"); }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); stepZoom(1 / ZOOM_STEP, "key"); }
    if (e.key === "0") { e.preventDefault(); resetView("key"); }
  });
  document.addEventListener("keyup", (e) => {
    if (e.code === "Space" && spaceDown) { spaceDown = false; applyView(); }
  });
  window.addEventListener("blur", () => { spaceDown = false; applyView(); });
  // ---------- dock 上那一个小框：现在手里是什么 ----------
  // 图标底下不放字。选中的工具名常驻在这儿；按一下就发生的按钮（缩放、清空、
  // 撤销……）和拖滑块的时候，它闪一下那个名字，一秒后回到当前工具。
  const TOOL_NAMES = { pencil: "铅笔", brush: "笔刷", marker: "马克笔", eraser: "橡皮",
                       charcoal: "炭笔", ink: "毛笔", wash: "淡墨", oil: "油画笔" };
  let nameTimer = null;
  function syncName() {
    const el = $("#dock-name"); if (!el) return;
    clearTimeout(nameTimer); el.classList.remove("flash");
    el.textContent = handMode ? "移动" : (eyedrop ? "取色" : (customBrush ? customBrush.name : TOOL_NAMES[tool]));
  }
  function flashName(text) {
    const el = $("#dock-name"); if (!el) return;
    clearTimeout(nameTimer); el.textContent = text; el.classList.add("flash");
    nameTimer = setTimeout(syncName, 1000);
  }
  document.querySelectorAll(".dock [data-name], .railbar [data-name]").forEach(b =>
    b.addEventListener("pointerdown", () => { if (!b.disabled) flashName(b.dataset.name); }));

  /** 把界面调到某个工具的状态。不记事件——记事件是点击那一步的事。 */
  function applyTool(name, keepCustom) {
    tool = name;
    if (!keepCustom) customBrush = null;          // 点了内置的笔，就不再是自定义那支
    document.querySelectorAll("#tools button").forEach(x => x.classList.toggle("active", x.dataset.tool === name && !customBrush));
    $("#btn-brushes").classList.toggle("active", !!customBrush);
    handMode = false; $("#btn-hand").classList.remove("active"); applyView();
    // 橡皮永远 100%、也没有颜色：浓淡那根滑块变灰、色块变成空心，别让孩子拖了半天没反应
    const erasing = tool === "eraser";
    document.body.classList.toggle("erasing", erasing);
    $("#opacity").disabled = erasing; $("#opacity").closest(".vsl").classList.toggle("off", erasing);
    setEyedrop(false);
    syncName();
    paintNib();     // 换了工具，笔尖的粗细倍率和浓淡都变了
  }
  // 专业版换一套笔时 dock 上的按钮是重新生成的，所以绑定单拎出来
  function bindTools() {
    document.querySelectorAll("#tools button").forEach(b => b.onclick = () => {
      if (b.disabled) return;
      applyTool(b.dataset.tool); logEvent(EV.BRUSH_CHANGE, { tool });
    });
  }
  // ---------- 我的笔刷（专业版）----------
  // 一支自定义笔 = 从哪支内置笔改 + 改了哪几项。存在这台设备上（artquest.brushes，最多 12 支）；
  // 用它画的每一笔都带着这份参数进日志，所以过程回放和服务器重放画出来的是同一支笔。
  const BS_PARAMS = [["size", "粗细", ""], ["spacing", "笔触间距", ""], ["hard", "边缘软硬", ""], ["flow", "浓度", ""],
                     ["pSize", "用力变粗", ""], ["pFlow", "用力变浓", ""], ["tilt", "侧锋变宽", "mask"], ["grainAmt", "纸纹深浅", "mask"],
                     ["bristle", "飞白", ""], ["load", "含墨量", ""], ["wet", "洇开", "mask"],
                     ["pickup", "带起底色", "paint"], ["relief", "颜料厚度", "paint"], ["smooth", "跟手程度", ""]];
  const BS_BASES = ["pencil", "charcoal", "ink", "wash", "oil"], BS_GRAINS = [["fine", "细纹纸"], ["rough", "粗纹纸"], ["fiber", "宣纸"]], BS_MAX = 12;
  const myBrushes = () => lsList("artquest.brushes").filter(b => b && b.id && BS_BASES.indexOf(b.base) >= 0).slice(0, BS_MAX);
  let bsEd = null, bsRaf = 0;
  const bsCopy = (b) => ({ id: b.id, name: b.name, base: b.base, p: Object.assign({}, b.p) });
  const bsNew = () => ({ id: "b" + Date.now().toString(36), name: `${T("我的笔")} ${myBrushes().length + 1}`, base: BS_BASES.indexOf(tool) >= 0 ? tool : "pencil", p: {} });
  const bsVal = (k) => bsEd.p[k] != null ? bsEd.p[k] : (Paint.BRUSHES[bsEd.base][k] != null ? Paint.BRUSHES[bsEd.base][k] : (k === "load" ? 1600 : 0));
  /** 试笔：一条先轻后重再轻的波浪线，用的就是画画的那个引擎 */
  function bsPreview() {
    bsRaf = 0;
    const cv = $("#bs-preview"), W = cv.width, H = cv.height, N = 56;
    const doc = Paint.create({ width: W, height: H, background: "#ffffff" }); doc.noHistory = true;
    doc.beginStroke({ op: "p1", custom: { base: bsEd.base, p: bsEd.p }, layer: "L1", color, size: clamp(size, 4, 12) * 1.5, opacity: 1, seed: 20261210 });
    for (let i = 0; i <= N; i++) { const t = i / N;
      doc.strokeTo(R(30 + (W - 60) * t, 1), R(H / 2 + H * 0.24 * Math.sin(t * Math.PI * 2), 1), R(0.12 + 0.88 * Math.sin(Math.PI * t), 3), null, null, i * 14); }
    doc.endStroke();
    const c2 = cv.getContext("2d"), img = c2.createImageData(W, H);
    doc.composite({ x: 0, y: 0, w: W, h: H }, img.data); c2.putImageData(img, 0, 0);
  }
  const bsQueue = () => { if (!bsRaf) bsRaf = requestAnimationFrame(bsPreview); };
  function bsRender() {
    const list = myBrushes(), saved = list.some(b => b.id === bsEd.id), mode = Paint.BRUSHES[bsEd.base].mode;
    $("#bs-list").innerHTML = list.map(b => `<button class="bs-chip${b.id === bsEd.id ? " on" : ""}" data-id="${b.id}" data-no-i18n>${escapeHtml(b.name)}</button>`).join("")
      + `<button class="bs-chip new${saved ? "" : " on"}" data-id="">${icon("pencil", 14)}新建一支</button>`;
    $("#bs-list").querySelectorAll("[data-id]").forEach(b => b.onclick = () => {
      const hit = myBrushes().find(x => x.id === b.dataset.id);
      bsEd = hit ? bsCopy(hit) : bsNew(); bsRender();
    });
    $("#bs-name").value = bsEd.name;
    $("#bs-bases").innerHTML = BS_BASES.map(k => `<button class="bs-chip${k === bsEd.base ? " on" : ""}" data-base="${k}">${TOOL_NAMES[k]}</button>`).join("");
    $("#bs-bases").querySelectorAll("[data-base]").forEach(b => b.onclick = () => { bsEd.name = $("#bs-name").value; bsEd.base = b.dataset.base; bsEd.p = {}; bsRender(); });
    const rows = BS_PARAMS.filter(r => !r[2] || r[2] === mode).map(([k, name]) => {
      const [lo, hi] = Paint.PARAMS[k], step = k === "load" ? 50 : 0.01;
      return `<label class="bs-row"><span>${name}</span><input type="range" data-k="${k}" min="${lo}" max="${hi}" step="${step}" value="${bsVal(k)}"><output data-no-i18n>${R(bsVal(k), 2)}</output></label>`;
    }).join("");
    const g = bsEd.p.grain || Paint.BRUSHES[bsEd.base].grain || "fine";
    $("#bs-params").innerHTML = (mode === "mask" ? `<p class="bs-cap">纸</p><div class="bs-chips" id="bs-grains">${BS_GRAINS.map(([k, n]) =>
      `<button class="bs-chip${k === g ? " on" : ""}" data-grain="${k}">${n}</button>`).join("")}</div>` : "") + rows;
    $("#bs-params").querySelectorAll("[data-grain]").forEach(b => b.onclick = () => { bsEd.name = $("#bs-name").value; bsEd.p.grain = b.dataset.grain; bsRender(); });
    $("#bs-params").querySelectorAll("input[data-k]").forEach(inp => inp.oninput = () => {
      bsEd.p[inp.dataset.k] = R(+inp.value, 3); inp.nextElementSibling.textContent = R(+inp.value, 2); bsQueue();
    });
    $("#bs-del").classList.toggle("hidden", !saved);
    $("#bs-msg").classList.add("hidden");
    bsQueue();
  }
  function openBrushStudio() {
    if (!pro) return;
    const list = myBrushes(), cur = customBrush && list.find(b => b.id === customBrush.id);
    bsEd = cur ? bsCopy(cur) : (list.length ? bsCopy(list[0]) : bsNew());
    $("#bs-feel").value = Math.round(penCurve() * 100);
    bsRender(); $("#brush-modal").classList.remove("hidden");
  }
  function bindBrushStudio() {
    $("#btn-brushes").onclick = openBrushStudio;
    $("#bs-feel").oninput = (e) => lsSet("artquest.pen_curve2", String(clamp(+e.target.value / 100, 0, 2)));   // 从下一笔起算
    $("#bs-close").onclick = () => $("#brush-modal").classList.add("hidden");
    $("#bs-use").onclick = () => {
      bsEd.name = ($("#bs-name").value || "").trim().slice(0, 12) || T("我的笔");
      const list = myBrushes(), i = list.findIndex(b => b.id === bsEd.id);
      if (i < 0 && list.length >= BS_MAX) { const m = $("#bs-msg"); m.textContent = T("最多存 12 支，先删掉一支再新建。"); m.classList.remove("hidden"); return; }
      if (i < 0) list.push(bsCopy(bsEd)); else list[i] = bsCopy(bsEd);
      lsSet("artquest.brushes", JSON.stringify(list));
      customBrush = bsCopy(bsEd);
      applyTool(customBrush.base, true);
      logEvent(EV.BRUSH_CHANGE, { tool, custom: customBrush.name });
      $("#brush-modal").classList.add("hidden");
    };
    $("#bs-del").onclick = () => {
      const list = myBrushes().filter(b => b.id !== bsEd.id);
      lsSet("artquest.brushes", JSON.stringify(list));
      if (customBrush && customBrush.id === bsEd.id) applyTool(tool);
      bsEd = list.length ? bsCopy(list[0]) : bsNew(); bsRender();
    };
  }
  bindTools(); bindLayerPanel(); bindEdition(); bindBrushStudio();
  // 壳把画存进相册之后回一句：成了就把钮变成「存好了」，没成说一句孩子看得懂的话，能再试
  window.addEventListener("artquest:saved", (e) => {
    const sv = $("#btn-save"); if (!sv) return;
    const ok = !!(e.detail && e.detail.ok);
    sv.textContent = ok ? "已保存到相册" : "保存失败，请再试一次";
    sv.disabled = ok;
    if (ok) native("haptic", { style: "success" });
  });

  // Apple Pencil 双击（原生壳转发过来）：橡皮 ↔ 刚才用的那支笔。记成 BRUSH_CHANGE，
  // 多一个 source 说它是笔杆上来的——和点 dock 是两种不同的动作。
  let toolBeforeEraser = "pencil";
  window.addEventListener("artquest:pencilTap", () => {
    if ($("#view-draw").classList.contains("hidden")) return;
    const next = tool === "eraser" ? toolBeforeEraser : "eraser";
    if (tool !== "eraser") toolBeforeEraser = tool;
    const btn = document.querySelector(`[data-tool="${next}"]`);
    if (!btn || btn.disabled) return;
    applyTool(next); logEvent(EV.BRUSH_CHANGE, { tool, source: "pencil_tap" });
  });
  // 粗细的刻度是**非线性**的：1→2 是把线加粗一倍，40→41 根本看不出来。
  // 滑杆走 0–100 的均匀格子，映射到 1–60 的平方曲线，细的那头才有分辨力。
  // 存进 stroke 的仍然是最终像素值，语义没变。
  const SIZE_MIN = 1, SIZE_MAX = 60;
  const posToSize = (v) => Math.max(SIZE_MIN, Math.round(SIZE_MIN + (SIZE_MAX - SIZE_MIN) * Math.pow(v / 100, 2)));
  const sizeToPos = (px) => Math.round(100 * Math.sqrt(Math.max(0, (px - SIZE_MIN) / (SIZE_MAX - SIZE_MIN))));

  /** 笔尖预览：按当前粗细和浓淡画一个**真实大小**的点。
   *  滑杆上的「24」说不清 24px 有多粗，一个点说得清。 */
  function paintNib() {
    const dot = $("#nib-dot"); if (!dot) return;
    // 初始化时创作屏还是 hidden，clientHeight 是 0——直接减 8 会得到负宽度，
    // 预览框就一直是空的。量不到就按样式里的 48px 算。
    const box = ($("#nib").clientHeight || 74) - 10;
    const w = Math.min(box, Math.max(2, size * (TOOLS[tool].size || 1)));
    dot.style.width = dot.style.height = w + "px";
    dot.style.opacity = toolAlpha();
    dot.style.background = tool === "eraser" ? "#fff" : color;
    dot.style.boxShadow = tool === "eraser" ? "inset 0 0 0 2px var(--line)" : "none";
  }

  /** 拖滑块的那几秒把笔尖预览浮在滑块边上，松手九百毫秒后收走。
   *  原来它常驻在画笔条里占着 48px；现在细条上只有滑块本身，
   *  真实大小的点在需要的时候才出现——这比一个「粗细 24」的标签直观。 */
  let nibTimer = null;
  function flashNib(input) {
    const nib = $("#nib"); if (!nib) return;
    paintNib();
    const r = input.getBoundingClientRect(), S = 74, gap = 10;
    // 滑块立着的时候浮在它右边，躺着的时候浮在它上方
    const vertical = r.height > r.width;
    const left = vertical ? r.right + gap : r.left + r.width / 2 - S / 2;
    const top = vertical ? r.top + r.height / 2 - S / 2 : r.top - S - gap;
    nib.style.left = clamp(left, 8, innerWidth - S - 8) + "px";
    nib.style.top = clamp(top, 8, innerHeight - S - 8) + "px";
    nib.classList.add("show");
    clearTimeout(nibTimer);
    nibTimer = setTimeout(() => nib.classList.remove("show"), 900);
  }

  /** 竖排里那颗看得见的拇指是我们自己画的（原生的居中各家算法不同），按 value 摆位置。 */
  function placeThumb(input) {
    const well = input.closest(".vsl"); if (!well) return;
    const lo = +input.min || 0, hi = +input.max || 100;
    well.style.setProperty("--pos", String((+input.value - lo) / (hi - lo)));
  }
  $("#size").oninput = (e) => {
    placeThumb(e.target);
    size = posToSize(+e.target.value);
    $("#size-val").textContent = size; flashNib(e.target); flashName("粗细");
    logEvent(EV.SIZE_CHANGE, { size });
  };
  $("#opacity").oninput = (e) => {
    placeThumb(e.target);
    opacity = Math.round(+e.target.value) / 100;
    $("#opacity-val").textContent = Math.round(opacity * 100) + "%"; flashNib(e.target); flashName("浓淡");
    logEvent(EV.OPACITY_CHANGE, { opacity: R(opacity, 2) });
  };

  /** 点开才浮出、点别处就收。这是 Procreate 那套简约真正的来源——
   *  不是把面板挪到哪条边上，是**默认一个面板都不展开**。 */
  let popOpen = null;
  const closePop = () => { if (popOpen) { popOpen.classList.add("hidden"); popOpen = null; } };
  function openPop(pop, anchor) {
    closePop();
    pop.classList.remove("hidden");
    popOpen = pop;
    // 先放到触发它的按钮上方；上面塞不下就翻到下方。左右都夹在屏幕里。
    const a = anchor.getBoundingClientRect(), r = pop.getBoundingClientRect(), gap = 10;
    let top = a.top - r.height - gap;
    if (top < 8) top = Math.min(a.bottom + gap, innerHeight - r.height - 8);
    pop.style.top = clamp(top, 8, Math.max(8, innerHeight - r.height - 8)) + "px";
    pop.style.left = clamp(a.left + a.width / 2 - r.width / 2, 8,
                           Math.max(8, innerWidth - r.width - 8)) + "px";
  }
  // 捕获阶段监听：面板里的点击照常走自己的 handler，外面的一律先收面板。
  document.addEventListener("pointerdown", (e) => {
    if (!popOpen || popOpen.contains(e.target) || e.target.closest("#btn-color")) return;
    closePop();
  }, true);
  addEventListener("resize", closePop);
  const PALETTE = ["#222222", "#7a7a7a", "#ffffff", "#e63946", "#f4a261", "#ffd166", "#2a9d8f", "#4caf50", "#1d6fe0", "#7b4fd6", "#f28cb1", "#8d5524"];
  const pal = $("#palette");
  PALETTE.forEach(c => { const d = document.createElement("div"); d.style.background = c; d.title = c;
    d.onclick = () => { setColor(c, d, "palette"); closePop(); }; pal.appendChild(d); });
  // ---------- 彩点的窗 ----------
  // 第一次创作时蒙着一层模糊，孩子点一下才揭开。不做输入框是有意的：
  // 8–14 岁打一句话要半分钟，输入法还盖住画布；而**他什么时候点**本身
  // 就是这个研究要的信号，一次点击比一段聊天记录好编码得多。
  const ASSIST_COOLDOWN_MS = 30000;
  let assistNth = 0, assistAt = 0, assistLast = "", assistLastCall = null;
  // 每一下点击一个 id（nth 照旧）。点了 / 生成了 / 显示了是三件事：ASSIST_OPEN 记点击，
  // calls.jsonl（服务器）记生成，ASSIST_SHOW 记真的显示出来了、显示的是哪次生成（call_id）。
  const newClickId = () => "clk_" + Math.random().toString(16).slice(2, 12);
  /** 没调模型的点击（冷却期内 / 离线）也把那一刻的画面交上去：显示这句话时画布什么样，
   *  和生成它时画布什么样，是两张图。没网或没送出去就进发件箱，等有网重放。 */
  async function sendAssistClick(body) {
    if (!state.sessionId) return;
    if (navigator.onLine) {
      try { await api(`${API}/sessions/${state.sessionId}/assist/click`, { method: "POST", body: JSON.stringify(body) }); return; }
      catch (e) { /* 存发件箱 */ }
    }
    ArtLog.defer("assist_click", state.sessionId, Object.assign({}, body, { deferred: true }));
  }

  // 对照组（dialogue_mode=none）整扇窗都不出现——后端也会 403，两头一致。
  const assistOn = () => (state.condition.dialogue_mode || "on_demand") !== "none";

  const INTENT_LEADS = ["我想要画", "我想画", "我要画", "我想要", "我想", "我要", "想画", "画一个", "画"];
  function bareIntent(t) {
    t = String(t || "").trim();
    for (const lead of INTENT_LEADS) if (t.startsWith(lead) && t.length > lead.length) { t = t.slice(lead.length); break; }
    return t.replace(/^[。！!，,、\s]+|[。！!，,、\s]+$/g, "");
  }

  function assistSay(text, cls) {
    const log = $("#assist-log");
    const d = document.createElement("div");
    d.className = "assist-msg" + (cls ? " " + cls : "");
    d.textContent = text;
    log.appendChild(d); log.scrollTop = log.scrollHeight;
    return d;
  }

  function assistReset(intent) {
    const box = $("#assist"); if (!box) return;
    box.classList.toggle("hidden", !assistOn());
    if (!assistOn()) return;
    $("#assist-log").innerHTML = "";
    box.classList.add("veiled"); box.classList.remove("open-fb");
    $("#btn-assist").classList.remove("hidden");
    $(".assist-veil-t").textContent = `看看${buddyName()}怎么说`;
    assistNth = 0; assistAt = 0; assistLast = ""; assistLastCall = null;
    // 心情那张卡去掉了，但他自己写的意图还给他：画到一半最容易忘的
    // 就是本来要画什么。蒙着的时候看不见，揭开第一眼就是这句。
    const want = ((intent && intent.text) || "").trim();
    // 孩子写的几乎都从「我想画」起头，直接拼是「你说你想画我想画……」。剥掉起头和句号再嵌。
    if (want) assistSay(`你想画的是「${bareIntent(want)}」。`);
  }

  /** 第二阶段：那份正式反馈直接摊开，**不再蒙**——他正要照着改，得能反复看。
   *  这时也不用再调接口，反馈早就在手里了。 */
  function assistShowFeedback(text) {
    const box = $("#assist"); if (!box || !assistOn()) return;
    box.classList.remove("hidden", "veiled");
    $("#assist-log").innerHTML = "";
    if (text) assistSay(text, "fb");
    // 正式反馈比过程中的一句话长得多，给它整块地方，别让孩子在小窗里滚着读
    box.classList.add("open-fb");
    // 这里用 .hidden 类而不是 hidden 属性：全局的 `button { display:inline-flex }`
    // 压过 UA 样式表里的 `[hidden] { display:none }`，属性对按钮根本不生效。
    $("#btn-assist").classList.add("hidden");
  }

  const btnAssist = $("#btn-assist");
  if (btnAssist) btnAssist.onclick = async () => {
    const box = $("#assist");
    // 连点命中冷却时也照记（cached=true）：否则「想看」的次数会被吃掉，
    // 而那正是他卡住的强度。
    const cached = Date.now() - assistAt < ASSIST_COOLDOWN_MS && !!assistLast;
    assistNth++;
    const clickId = newClickId();
    const nStrokes = visible.length;
    logEvent(EV.ASSIST_OPEN, { nth: assistNth, cached, phase: state.phase, offline: !navigator.onLine,
                               click_id: clickId, n_strokes: nStrokes });
    box.classList.remove("veiled");
    $(".assist-veil-t").textContent = `${buddyName()}，帮帮我`;
    if (!navigator.onLine) {
      // 点击照样记了账（上面那行）；话只能等网回来。画面也交上去（进发件箱）——什么都没显示，所以没有 ASSIST_SHOW。
      assistSay(`现在没有网，${buddyName()}等连上网再陪你。`, "wait");
      sendAssistClick({ click_id: clickId, nth: assistNth, image: canvas.toDataURL("image/png"), elapsed_ms: Math.round(elapsed()),
                        n_strokes: nStrokes, phase: state.phase, cached: false, offline: true, source_call_id: null });
      return;
    }
    if (cached) {
      // 冷却里再点，不追加一条一模一样的（那看着像坏了）——让最后那条闪一下，
      // 他就知道「就是刚才那句」。点击本身照样记了账，上面那行；显示的是上一次生成的那句（source_call_id）。
      const last = $("#assist-log").lastElementChild;
      if (last) { last.classList.remove("again"); void last.offsetWidth; last.classList.add("again"); }
      logEvent(EV.ASSIST_SHOW, { nth: assistNth, click_id: clickId, cached: true, call_id: assistLastCall, source_call_id: assistLastCall });
      sendAssistClick({ click_id: clickId, nth: assistNth, image: canvas.toDataURL("image/png"), elapsed_ms: Math.round(elapsed()),
                        n_strokes: nStrokes, phase: state.phase, cached: true, offline: false, source_call_id: assistLastCall });
      return;
    }
    const wait = assistSay("……", "wait");
    // 请求真的发出去了才换成「想一想」；回来（或挂了）就换回来。点开窗本身不换。
    paintBuddy($("#draw-sprite"), "thinking", color);
    mascotLog("thinking", "waiting", "assist_request", { nth: assistNth });
    try {
      const r = await api(`${API}/sessions/${state.sessionId}/assist`, {
        method: "POST",
        body: JSON.stringify({ image: canvas.toDataURL("image/png"),
                               elapsed_ms: Math.round(elapsed()), nth: assistNth,
                               click_id: clickId, n_strokes: nStrokes, phase: state.phase }),
      });
      wait.remove();
      assistLast = r.text; assistAt = Date.now(); assistLastCall = r.call_id || null;
      assistSay(r.text);
      logEvent(EV.ASSIST_SHOW, { nth: assistNth, click_id: clickId, cached: false, call_id: assistLastCall, source_call_id: null,
                                 backend: r.backend || "" });
    } catch (e) {
      // 陪伴挂了绝不能挡住画画
      wait.remove(); assistSay("我在这里，按你的节奏画。");
    }
    paintBuddy($("#draw-sprite"), "normal", color);
    mascotLog("normal", "companion_quiet", "assist_reply");
  };

  const BUDDY_LINES = ["选择颜色，我就变成它！", "我身上的颜料也换成这个颜色了。", "画错也没关系。", "换个颜色试试？", "我在这里陪你画。"];
  function updateBuddy() {
    state.color = color;
    paintBuddy($("#draw-sprite"), "normal", color);
    // 那行「选个颜色，我就变成它！」的静态台词退役了：彩点现在在窗里真的说话。
    // sprite 还留着（窗的头像），所以它仍然跟着当前颜色变。
    if (!$("#view-draw").classList.contains("hidden")) renderFlow(state.phase === "after" ? "evolve" : "draw");
  }
  // 刚用过的颜色。重复挑同一个色本身就是过程信号，别让孩子每次重新找。
  const RECENT_MAX = 8;
  let recent = [];
  function pushRecent(c) {
    c = String(c).toLowerCase();
    if (PALETTE.includes(c)) return;              // 预设本来就在手边，不占这几格
    recent = [c, ...recent.filter(x => x !== c)].slice(0, RECENT_MAX);
    const wrap = $("#pk-recent-wrap"), box = $("#pk-recent");
    if (!wrap || !box) return;
    wrap.classList.toggle("hidden", !recent.length);
    box.innerHTML = "";
    recent.forEach(x => {
      const b = document.createElement("button");
      b.style.background = x; b.title = x;
      b.onclick = () => { setPickerColor(x); };
      box.appendChild(b);
    });
  }

  // source：palette / picker / eyedropper——同一个 COLOR_CHANGE，多一个字段说它从哪儿来。
  // 从自己画里吸出来的颜色和从色板上点的，在「他怎么用色」这件事上不是一回事。
  // 可当起手色的那几格：不含黑、灰、白
  const START_COLORS = PALETTE.filter(c => !["#222222", "#7a7a7a", "#ffffff"].includes(c));
  function defaultColorFor(taskId) {
    let h = 0; for (const ch of String(taskId || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return START_COLORS[h % START_COLORS.length];
  }
  function setColor(c, el, source) {
    el = el || [...pal.querySelectorAll("div")].find(d => d.title === c) || null;
    color = c;
    document.documentElement.style.setProperty("--cur", c);
    pal.querySelectorAll("div").forEach(x => x.classList.toggle("active", x === el));
    if (tool === "eraser") document.querySelector('[data-tool="pencil"]').click();
    logEvent(EV.COLOR_CHANGE, source ? { color: c, source } : { color: c });
    state.buddyTick++; updateBuddy(); paintNib();
  }
  pal.firstChild.classList.add("active");

  // ---------- 取色器 ----------
  // 饱和度/明度面板是两层 CSS 渐变叠出来的，不用 canvas：任何尺寸都清晰，
  // 也不用管 devicePixelRatio。横轴饱和度、纵轴明度、下面一条色相。
  const hex2 = (n) => n.toString(16).padStart(2, "0");
  function hsv2hex(h, sv, v) {
    const f = (n) => { const k = (n + h / 60) % 6; return v - v * sv * Math.max(0, Math.min(k, 4 - k, 1)); };
    return "#" + hex2(Math.round(f(5) * 255)) + hex2(Math.round(f(3) * 255)) + hex2(Math.round(f(1) * 255));
  }
  function hex2hsv(hx) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hx || "");
    if (!m) return { h: 0, s: 0, v: 0.13 };
    const n = parseInt(m[1], 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? 60 * (((g - b) / d) % 6) : mx === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
    return { h: (h + 360) % 360, s: mx ? d / mx : 0, v: mx };
  }

  const pkModal = $("#color-modal"), pkSv = $("#pk-sv"), pkCur = $("#pk-cur"), pkHue = $("#pk-hue");
  let pk = { h: 0, s: 0, v: 0.13 };
  function paintPicker() {
    const hx = hsv2hex(pk.h, pk.s, pk.v);
    document.documentElement.style.setProperty("--pk-h", String(Math.round(pk.h)));
    pkCur.style.left = (pk.s * 100) + "%";
    pkCur.style.top = ((1 - pk.v) * 100) + "%";
    pkCur.style.background = hx;
    $("#pk-now-hex").textContent = hx.toUpperCase();
    $("#pk-now-dot").style.background = hx;
    pkHue.value = Math.round(pk.h);
    return hx;
  }
  function setPickerColor(hx) { pk = hex2hsv(hx); paintPicker(); }
  function pickAt(e) {
    const r = pkSv.getBoundingClientRect();
    pk.s = clamp((e.clientX - r.left) / r.width, 0, 1);
    pk.v = 1 - clamp((e.clientY - r.top) / r.height, 0, 1);
    paintPicker();
  }
  let picking = false;
  pkSv.addEventListener("pointerdown", (e) => { picking = true; pkSv.setPointerCapture(e.pointerId); pickAt(e); e.preventDefault(); });
  pkSv.addEventListener("pointermove", (e) => { if (picking) pickAt(e); });
  pkSv.addEventListener("pointerup", () => { picking = false; });
  pkSv.addEventListener("pointercancel", () => { picking = false; });
  pkHue.oninput = (e) => { pk.h = +e.target.value; paintPicker(); };

  $("#btn-color").onclick = () => {
    if (popOpen === $("#pop-color")) { closePop(); return; }
    openPop($("#pop-color"), $("#btn-color"));
  };
  $("#btn-more-color").onclick = () => {
    closePop(); setPickerColor(color); pkModal.classList.remove("hidden");
  };
  $("#pk-ok").onclick = () => {
    const hx = paintPicker();
    pkModal.classList.add("hidden");
    setColor(hx, null, "picker"); pushRecent(hx);
  };
  $("#pk-cancel").onclick = () => pkModal.classList.add("hidden");
  pkModal.onclick = (e) => { if (e.target === pkModal) pkModal.classList.add("hidden"); };

  // ---------- 吸管：从自己的画里取颜色 ----------
  // 取色器整个盖住画布，孩子想要「刚才那个蓝」只能凭记忆。吸管让他直接去画里指。
  // 按住可以拖，笔尖那个泡泡跟着指尖显示当前颜色，松手才算数——
  // 手指本身就挡住了要吸的那个点，不预览的话吸到哪儿全靠运气。
  let eyedrop = false, dropping = false, dropHex = null;
  function setEyedrop(on) {
    eyedrop = on; dropping = false; dropHex = null;
    document.body.classList.toggle("eyedrop", on);
    $("#eyedrop-tip").classList.toggle("hidden", !on);
    if (typeof syncName === "function") syncName();
    if (!on) $("#nib").classList.remove("show");
  }
  function sampleAt(e) {
    const p = pos(e);
    const x = clamp(Math.floor(p.x), 0, canvas.width - 1), y = clamp(Math.floor(p.y), 0, canvas.height - 1);
    const d = ctx.getImageData(x, y, 1, 1).data;
    dropHex = "#" + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, "0")).join("");
    const nib = $("#nib"), dot = $("#nib-dot"), S = 74;
    dot.style.width = dot.style.height = "40px"; dot.style.opacity = 1; dot.style.background = dropHex;
    dot.style.boxShadow = "inset 0 0 0 2px rgba(0,0,0,.08)";
    nib.style.left = clamp(e.clientX - S / 2, 8, innerWidth - S - 8) + "px";
    nib.style.top = clamp(e.clientY - S - 26, 8, innerHeight - S - 8) + "px";
    nib.classList.add("show"); clearTimeout(nibTimer);
  }
  function commitDrop() {
    const hx = dropHex; setEyedrop(false);
    if (!hx) return;
    const el = [...pal.querySelectorAll("div")].find(d => d.title === hx) || null;
    setColor(hx, el, "eyedropper"); pushRecent(hx);
  }
  $("#btn-eyedrop").onclick = () => { closePop(); setEyedrop(true); };
  $("#btn-eyedrop-ref").onclick = () => { closePop(); toggleRef(true); setRefDrop(true); };
  $("#btn-eyedrop-cancel").onclick = () => setEyedrop(false);

  // 两根滑杆的初始位置得从状态反推，不能写死在 HTML 里——粗细的刻度是非线性的，
  // 写死一个 value 就意味着「滑块在哪」和「size 是多少」从第一帧起就对不上。
  $("#size").value = sizeToPos(size);
  $("#size-val").textContent = size;
  $("#opacity").value = Math.round(opacity * 100);
  $("#opacity-val").textContent = Math.round(opacity * 100) + "%";
  placeThumb($("#size")); placeThumb($("#opacity"));
  document.documentElement.style.setProperty("--cur", color);
  paintNib();
  $("#btn-download").onclick = () => { const a = document.createElement("a"); a.download = `artquest-${state.sessionId || "draft"}.png`; a.href = canvas.toDataURL("image/png"); a.click(); logEvent(EV.DOWNLOAD); };

  // ---------- process recording ----------
  const elapsed = () => state.startedAt ? Date.now() - state.startedAt : 0;
  const IDLE_MS = 3000;   // no input for this long counts as a pause worth logging
  /** One line of the append-only operation log; buffered locally, flushed in batches. */
  function logEvent(type, payload) { if (state.sessionId) ArtLog.event(type, elapsed(), payload || null); markActive(); }
  function markActive() {
    const t = elapsed();
    if (state.idle) { ArtLog.event(EV.PAUSE_END, t, { duration_ms: Math.round(t - state.lastActivity), phase: state.phase }); state.idle = false; }
    state.lastActivity = t;
  }
  function checkIdle() {
    if (!state.sessionId || state.idle) return;
    const t = elapsed();
    if (t - state.lastActivity >= IDLE_MS) { state.idle = true; ArtLog.event(EV.PAUSE_START, t, { since_ms: Math.round(state.lastActivity), phase: state.phase }); }
  }
  /** Push everything queued locally, then report what is still unsent. */
  async function flushLog() {
    flushZoom();   // close any open gesture before anything leaves the client
    // 传两轮：第一轮开始后才落进队列的那一两条（比如刚记的 TASK_SUBMIT）第二轮带走，
    // 不然交卷时 pending 总是 1，质检里 uploads_flushed 就会误报（2026-10-05 看数据时 16 幅里有 4 幅）
    try { await ArtLog.flush(); await ArtLog.flush(); } catch (e) { /* keep the queue */ }
    return await ArtLog.pending();
  }
  function startTimers() {
    stopTimers();
    // 不再定时拍画布快照（2026-10-12）：`toDataURL` 把整张画布在主线程上编成 PNG，
    // 而且只在画过之后才拍，所以那几十毫秒必然落在孩子正在画的时候——线上每分钟卡一下就是它。
    // 任何时刻的画面都能从 stroke/event 日志重建；老师看的三张过程图现在由服务器在 QC 时重建
    // （reconstruct.rebuild → process_frames）。服务端的 snapshot_interval_sec 配置项留着，这里不读它。
    state.timers.push(setInterval(checkIdle, 1000));
    state.timers.push(setInterval(tickTimeLimit, 1000));
  }
  function tickTimeLimit() {
    const limit = state.condition.time_limit_sec;
    if (!limit || state.timeUp) return;
    const left = Math.max(0, limit - Math.floor(elapsed() / 1000));
    // 不在孩子眼前倒数（原来这里写「· 剩 08:59」）：倒计时本身就是压力，
    // 到点自动交卷的逻辑照旧。研究要的 TIME_LIMIT_REACHED 一条不少。
    if (left === 0) {
      state.timeUp = true; logEvent("TIME_LIMIT_REACHED", { limit_sec: limit });
      $("#btn-submit").click();
    }
  }
  function stopTimers() { state.timers.forEach(clearInterval); state.timers = []; }

  // ===== 画廊：自己的画（画完的和没画完的都在）=====
  async function loadCollection() {
    const wrap = $("#collection-wrap"), grid = $("#collection"), empty = $("#dex-empty");
    // 一张画都没有的时候也**把墙挂在那儿**，只是墙上空着——
    // 整块消失会让人以为这一屏坏了，而它只是还在等第一张画。
    // 和下面「大家的画廊」是同一个做法。连不上服务器时同理：宁可挂一面空墙。
    wrap.classList.remove("hidden");
    let rows = [];
    const off = $("#dex-offline");
    if (off) off.classList.add("hidden");
    try { rows = await mySessions(); }
    catch (e) {
      // 没网：说「连上网再看」，别用「还没有作品」那句——画明明在，只是现在拿不到
      if (!navigator.onLine && off) off.classList.remove("hidden");
      else if (empty) empty.classList.remove("hidden");
      return;
    }
    state.allSessions = rows;          // 地图的星、跨作品徽章、成长视图都读它
    // 撤回是真删，界面里也不留痕；没画完的**留着**——半张画也是画过的证据，
    // 把它藏起来等于说「没画完就不算」。
    const mine = rows.filter(r => r.status !== "withdrawn");
    const done = mine.filter(r => r.status === "done");
    if (empty) empty.classList.toggle("hidden", !!mine.length);
    const titleOf = (qid) => (state.quests.find(q => q.id === qid) || state.classQuests[qid] || {}).title || qid;
    grid.innerHTML = mine.map((r, i) => {
      const st = styleOf(r.quest_id);
      const feat = (r.featured || {}).state;
      const flag = feat === "accepted"
        ? `<button class="dex-featured on" data-sid="${r.session_id}" data-accept="0"
             title="取消分享">${icon("pin", 12)}已在大家的画廊展出</button>`
        : feat === "declined"
          ? `<button class="dex-featured" data-sid="${r.session_id}" data-accept="1"
               title="曾被老师选中，你当时说先不要">${icon("pin", 12)}曾被老师选中</button>`
          : "";
      const flagName = WORK_STATUS[r.status];
      // 「修改过一次」不再贴在卡片上（2026-10-12 用户）：点开后的详细内容里写
      const tags = (flagName ? `<span class="work-chip ${flagName.cls}">${flagName.zh}</span>` : "");
      // 贴在墙上的照片没有一张是绝对正的。角度按 id 定死，不随机——
      // 每次打开都换一个角度就成了晃动，不是手贴的感觉。
      const tilt = ((r.session_id || "").charCodeAt(0) + i) % 5 - 2;
      return `<div class="dex-card" style="--qc:${st.c};--tilt:${(tilt * 0.8).toFixed(2)}deg">
        <button class="dex-open" data-sid="${r.session_id}" data-qid="${r.quest_id}">
          <span class="dex-thumb">${r.status === "done"
            ? `<img src="${FILES}/${r.session_id}/after.png" alt="" loading="lazy"
                 onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'dex-unfinished'}))">`
            : `<span class="dex-unfinished">${icon("pencil", 22)}</span>`}</span>
          <span class="dex-cap"><b>${markOf(st, 14)}${titleOf(r.quest_id)}</b>
            <span class="dex-when">${whenText(r.created_at)}</span>
            ${tags ? `<span class="dex-tags">${tags}</span>` : ""}</span>
        </button>${flag}</div>`;
    }).join("");
    grid.querySelectorAll(".dex-open").forEach(b => {
      b.onclick = () => openWork(b.dataset.sid, b.dataset.qid);
    });
    grid.querySelectorAll(".dex-featured").forEach(b => {
      b.onclick = async (e) => {
        e.stopPropagation();
        await api(`${API}/sessions/${b.dataset.sid}/featured?${whoQuery()}`,
          { method: "POST", body: JSON.stringify({ accept: b.dataset.accept === "1" }) });
        await loadCollection(); await renderWall();
      };
    });
    // 右上角说的是「你画了多少」，不是「还差多少」。
    // 「3/75 种」看着永远像还差得远，而把 75 个 form 摊给孩子本来也没意义。
    const fams = new Set(done.map(r => familyOf(r.task_id || r.quest_id)).filter(Boolean));
    const allFams = (state.families || []).length;
    const dp = $("#dex-progress");
    const every = allFams > 0 && fams.size >= allFams;
    dp.classList.toggle("done", every);
    dp.textContent = !mine.length ? "" : every ? "所有主题都画过了" : `${mine.length} 张`;
  }

  /** 彩点's nine attributes, grown from what the child actually practised.
   *
   *  Practice comes from the task library's rubric contract: doing a task built
   *  to exercise a dimension grows it. That is real today and needs no model,
   *  and it rewards breadth — the way to grow an attribute is to go and do the
   *  missions that train it.
   *
   *  The evaluation layer stays dark until a backend can genuinely judge that
   *  dimension. Four of the nine are placeholders offline; drawing a bar over
   *  those would be a progress meter over numbers nobody produced. */
  async function renderGrowth() {
    const wrap = $("#growth-wrap");
    if ((state.condition.growth_display || "full") === "none") { wrap.classList.add("hidden"); return; }
    let g;
    try { g = await api(`${API}/participants/${encodeURIComponent(savedPid() || " ")}/growth?${whoQuery()}`); }
    catch (e) { return; }
    // 一张都没画也照样摆出来：灰的彩点和九项「还没练」本身就是「从这儿开始长」的样子。
    // 以前整块藏起来，iPad 上这一屏只剩一枚章，大半屏是空的。
    if (!g) { wrap.classList.add("hidden"); return; }
    wrap.classList.remove("hidden");

    const byKey = Object.fromEntries(state.cfg.dimensions.map(d => [d.key, d]));
    $("#growth-total").textContent = `成长 ${g.total_level}/${g.max_total}`;

    $("#growth-dims").innerHTML = CHART_ORDER.map(key => {
      const d = byKey[key], v = g.dims[key];
      if (!d || !v) return "";
      const fam = FAMILIES[DIM_FAMILY[key]];
      const pips = Array.from({ length: v.max_level }, (_, i) =>
        `<i class="${i < v.level ? "on" : ""}"></i>`).join("");
      // 每一项底下不报数（「再画 3 幅长一格」把成长变回进度条），也不说评估层的事
      // （「等模型来评」是后台的话；没有就空着）。给的是一个**去处**：哪块地练这一项。
      const rec = recommendFor(key);
      const go = rec ? `<button class="ggo" data-fam="${rec.id}" data-dim="${key}">去${rec.name}练习</button>` : "";
      return `<div class="gdim" style="--gc:${fam.color}">
        <div class="gtop"><span class="gname">${dimName(d)}</span>${go}</div>
        <div class="gpips">${pips}</div></div>`;
    }).join("");
    $("#growth-dims").querySelectorAll(".ggo").forEach(b => {
      b.onclick = async () => {
        const fam = b.dataset.fam;
        const req = shadowTaskOptions({ entrypoint: "growth", dim: b.dataset.dim || "", client_offered: [fam] });
        let q = null;
        if (selectionAuthority() === "server") {
          // 权威在服务端：等它抽（最多 1.5 秒），拿不到就本机抽
          const r = await Promise.race([req, new Promise(res => setTimeout(() => res(null), 1500))]);
          const pick = r && r.cards && r.cards.picks ? r.cards.picks[fam] : null;
          q = pick ? state.quests.find(x => x.id === pick) : null;
        }
        q = q || randomForm(fam);
        if (q) chooseQuest(q, { entrypoint: "growth", choice_source: "recommend_for" });
      };
    });
  }
  /** 哪个家族主要练这一维：按任务的 rubric 主考维度找，没去过的优先。 */
  function recommendFor(dimKey) {
    // M0 是「想画什么画什么」，什么都练一点，推荐它等于没推荐——只在别的家族都不练这一维时才轮到它
    const fams = (state.families || []).filter(f => f.id !== "M0" && (state.quests || []).some(q =>
      q.family === f.id && ((q.rubric || {}).primary_dimensions || []).includes(dimKey)));
    if (!fams.length) fams.push(...(state.families || []).filter(f => f.id === "M0"));
    if (!fams.length) return null;
    const been = new Set((state.allSessions || []).filter(r => r.status === "done").map(r => (r.task_id || r.quest_id || "").split("_")[0]));
    return fams.find(f => !been.has(f.id)) || fams[0];
  }

  // ---------- Study Mode ----------
  // The game is never stripped away; Study Mode only *fixes and records* what
  // would otherwise vary silently — task order, UI condition, reference, undo,
  // time limit, self-report. The condition is frozen per session, never mid-way.
  async function setupStudy() {
    const urlPid = (params.get("pid") || "").trim();
    if (urlPid) setPid(urlPid);
    state.condition = { ...state.cfg.default_condition };
    if (!(params.get("study") === "1" || state.cfg.study.active)) return;
    try {
      state.study = await api(`${API}/study/assign`, { method: "POST",
        body: JSON.stringify({ participant_id: savedPid(), anon_id: state.anonId, group: params.get("group") || "" }) });
      state.condition = { ...state.condition, ...state.study.condition };
      state.seqIdx = 0;
    } catch (e) { console.warn("study assign failed", e); }
    renderStudyBar();
  }
  function renderStudyBar() {
    if (!state.study) return;
    const bar = $("#studybar"); bar.classList.remove("hidden");
    const pid = savedPid() || "（尚未分配代号）";
    $("#study-info").textContent = `${state.study.study_id || "study"} · 被试 ${pid} · 条件 ${state.condition.ui}`;
    // 序列短才一格一格列出来；没指定 tasks 时序列是整个任务库（一百多道），竖屏上能占掉四分之一屏——只报「第几 / 共几」
    const seq = state.study.sequence || [];
    $("#study-seq").textContent = seq.length > 12 ? `${Math.min(state.seqIdx + 1, seq.length)} / ${seq.length}`
      : seq.map((t, i) => `${i < state.seqIdx ? "✓" : i === state.seqIdx ? "▶" : "·"}${i + 1}`).join(" ");
    syncEdition();
  }
  $("#btn-study-exit").onclick = () => { setPid(""); location.href = location.pathname; };
  /** What the personalisation arm chose to tell this child about their own past.
   *  The control arm (history_mode "none") returns nothing and nothing renders,
   *  so the three arms differ in what the child actually sees — which is the
   *  point of comparing them. What was shown is frozen server-side in
   *  personalization.json, alongside the representation it was derived from. */
  function renderHistory(p) {
    const card = $("#history-card"), lines = (p && p.shown) || [];
    card.classList.toggle("hidden", !lines.length);
    if (!lines.length) return;
    card.innerHTML = `<h4>${icon("compass", 15)}你的创作历程</h4>`
      + lines.map(l => `<p>${escapeHtml(l.text || "")}</p>`).join("");
  }
  const escapeHtml = (t) => String(t).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /** Apply the frozen condition to the UI (gamification level, undo, reference). */
  // 2026-10-12 用户：「简单版 / 完整版」两档删掉，只留简单版——不问心情和心愿、不做问卷、不摆成长图、彩点只说一句。
  // ui 只剩 simple | quiet：quiet 是研究员定的对照组（去游戏化），其余一律 simple。
  const isSimple = () => state.condition.ui === "simple";
  function applyCondition() {
    const c = state.condition;
    if (c.ui !== "quiet") c.ui = "simple";
    document.body.classList.toggle("simple", c.ui === "simple");
    const rv = $("#btn-revise"), sk = $("#btn-skip-revise");
    if (rv) rv.innerHTML = `${icon("sparkle", 19)}再改一改${icon("arrowRight", 17)}`;
    if (sk) sk.textContent = "保留原样";
    document.body.classList.toggle("quiet", c.ui === "quiet");
    ["#btn-undo", "#btn-redo"].forEach(sel => { const b = $(sel); if (b) { b.disabled = !c.undo_allowed; b.classList.toggle("hidden", !c.undo_allowed); } });
    $("#zoombar").classList.toggle("hidden", !zoomAllowed());
    if (!zoomAllowed()) { handMode = false; $("#btn-hand").classList.remove("active"); resetView(null); }
  }
  /** Per-task condition: reference image, time limit, allowed tools. */
  function applyTask(q) {
    drawStimulus(q.stimulus);
    const ref = q.reference, allowRef = state.condition.reference_allowed && !!ref;
    $("#refpanel").classList.toggle("hidden", !allowRef);
    $("#btn-eyedrop-ref").classList.toggle("hidden", !allowRef);   // 有参考图才能从图里吸
    refPix = null;
    $("#ref-modal").classList.add("hidden");
    refView.z = 1; refView.tx = refView.ty = 0; refViewedMs = 0; refOpenedAt = null; attention = "canvas";
    // 这两个 <img> 是所有任务共用的：直接改 src 的话，新图解码出来之前浏览器一直显示上一张
    // （用户 2026-10-05：「参考图为啥卡一下是张椅子」——那是上一道 M4 的椅子）。先把旧图清掉再换。
    const refImgs = [$("#ref-img"), $("#ref-thumb-img")];
    if (allowRef) {
      const src = ref.file || `/static/refs/${ref.id}.png`;
      refImgs.forEach(im => { if (im.getAttribute("src") !== src) { im.removeAttribute("src"); im.src = src; } });
      // always：缩略图一直在右栏里；on_demand：只有一颗钮，画面要他自己点开
      $("#refpanel").classList.toggle("peek", ref.mode !== "always");
      // 首访任务库：参考图完整显示（contain），不能裁掉叶柄、车轮、笔筒底
      $("#refpanel").classList.toggle("fit-contain", !!(q.stimulus && q.stimulus.fit === "contain"));
      applyRefView();
      // presented by the task, as distinct from the child choosing to open it
      logEvent(EV.REFERENCE_SHOW, { reference_id: ref.id, mode: ref.mode,
        placeholder: !!(q.stimulus && q.stimulus.placeholder), task_id: q.id });
    }
    else refImgs.forEach(im => im.removeAttribute("src"));
    state.timeUp = false;
    const allowed = pro ? null : q.allowed_tools;      // 「只许用铅笔」说的是日常版那四支笔
    document.querySelectorAll("#tools button").forEach(b => {
      const ok = !allowed || allowed.indexOf(b.dataset.tool) >= 0;
      b.disabled = !ok; b.classList.toggle("off", !ok);
      if (!ok && b.classList.contains("active")) document.querySelector('[data-tool="pencil"]').click();
    });
  }
  // ---------- reference interaction ----------
  // Look → draw → check → correct only becomes visible if the reference records
  // more than "it was open": how long, how far in, and when attention moved.
  const refView = { z: 1, tx: 0, ty: 0 };
  let refOpenedAt = null, refViewedMs = 0, refDrag = null, attention = "canvas";

  function applyRefView() {
    const vp = $("#ref-viewport"), img = $("#ref-img");
    if (!vp || !img) return;
    const w = vp.clientWidth, h = vp.clientHeight;
    refView.tx = clamp(refView.tx, w - w * refView.z, 0);
    refView.ty = clamp(refView.ty, h - h * refView.z, 0);
    img.style.transform = `translate(${refView.tx}px, ${refView.ty}px) scale(${refView.z})`;
    $("#ref-zoom").textContent = Math.round(refView.z * 100) + "%";
  }
  function refZoomAt(z, cx, cy, source) {
    const prev = refView.z;
    z = clamp(z, 1, 8);
    if (Math.abs(z - prev) < 1e-4) return;
    const lx = (cx - refView.tx) / prev, ly = (cy - refView.ty) / prev;
    refView.z = z; refView.tx = cx - lx * z; refView.ty = cy - ly * z;
    applyRefView();
    logEvent(EV.REFERENCE_ZOOM, { reference_id: refId(), from: R(prev, 3), to: R(refView.z, 3),
      source, at: [Math.round(refView.tx), Math.round(refView.ty)] });
  }
  const refId = () => ((state.quest && state.quest.reference) || {}).id || "";
  function noteAttention(where) {
    if (attention === where || !state.sessionId) return;
    attention = where;
    logEvent(where === "reference" ? EV.REFERENCE_FOCUS : EV.CANVAS_FOCUS,
      { reference_id: refId(), zoom: R(refView.z, 3) });
  }

  /** 大图的框按图片的长宽比撑到 86vw × 74vh 里最大的那个尺寸。
   *  框和图严丝合缝，applyRefView 的平移边界才是对的（和画布 viewport 同一个道理）。 */
  function sizeRefStage() {
    const vp = $("#ref-viewport"), img = $("#ref-img");
    const nw = img.naturalWidth || 4, nh = img.naturalHeight || 3;
    const maxW = innerWidth * 0.86, maxH = innerHeight * 0.66;   // 卡里还有工具栏和内衬
    const w = Math.min(maxW, maxH * nw / nh);
    vp.style.width = Math.round(w) + "px"; vp.style.height = Math.round(w * nh / nw) + "px";
  }
  // ---------- 从参考图里吸色 ----------
  // 画里能吸，参考图里也得能吸：孩子照着画的时候，要的往往正是图上那个颜色。
  // 吸色开着的时候，图上不是拖动，是指哪儿吸哪儿；按住拖，钮里的小圆跟着变，松手才算数。
  let refDrop = false, refDropHex = null, refPix = null;
  function setRefDrop(on) {
    refDrop = on; refDropHex = null;
    $("#btn-ref-drop").classList.toggle("on", on);
    $("#ref-viewport").classList.toggle("dropping", on);
    const sw = $("#ref-drop-swatch"); sw.classList.toggle("hidden", !on); sw.style.background = "transparent";
  }
  function refPixels() {
    // 参考图读一次进离屏画布，之后每次取样只读一个像素
    const img = $("#ref-img");
    if (!img.naturalWidth) return null;
    if (refPix && refPix.src === img.src) return refPix.ctx;
    const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const cx = c.getContext("2d", { willReadFrequently: true }); cx.drawImage(img, 0, 0);
    refPix = { src: img.src, ctx: cx };
    return cx;
  }
  function refSampleAt(e) {
    const img = $("#ref-img"), cx = refPixels(); if (!cx) return;
    const r = img.getBoundingClientRect();           // 已含缩放和平移
    const x = clamp(Math.floor((e.clientX - r.left) / r.width * img.naturalWidth), 0, img.naturalWidth - 1);
    const y = clamp(Math.floor((e.clientY - r.top) / r.height * img.naturalHeight), 0, img.naturalHeight - 1);
    let d;
    try { d = cx.getImageData(x, y, 1, 1).data; } catch (err) { return; }   // 跨源图读不出来就算了
    refDropHex = "#" + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, "0")).join("");
    $("#ref-drop-swatch").style.background = refDropHex;
  }
  function refCommitDrop() {
    const hx = refDropHex; setRefDrop(false);
    if (!hx) return;
    setColor(hx, null, "reference"); pushRecent(hx);
    logEvent("REFERENCE_COLOR_PICK", { reference_id: refId(), color: hx });
    toggleRef(false);                                // 吸到了就回去画
  }
  $("#btn-ref-drop").onclick = () => setRefDrop(!refDrop);

  function toggleRef(open) {
    const modal = $("#ref-modal"), willOpen = open !== undefined ? open : modal.classList.contains("hidden");
    modal.classList.toggle("hidden", !willOpen);
    if (!willOpen && refDrop) setRefDrop(false);
    const now = elapsed();
    if (willOpen) {
      refOpenedAt = now;
      logEvent(EV.REFERENCE_OPEN, { reference_id: refId(), task_id: state.quest && state.quest.id });
      const img = $("#ref-img");
      if (img.complete && img.naturalWidth) { sizeRefStage(); applyRefView(); }
      else img.onload = () => { sizeRefStage(); applyRefView(); };
      noteAttention("reference");
    } else {
      const dur = refOpenedAt != null ? Math.round(now - refOpenedAt) : null;
      if (dur != null) refViewedMs += dur;
      refOpenedAt = null;
      noteAttention("canvas");
      logEvent(EV.REFERENCE_CLOSE, { reference_id: refId(), task_id: state.quest && state.quest.id,
        view_duration_ms: dur, viewed_total_ms: refViewedMs, zoom: R(refView.z, 3) });
    }
  }
  $("#btn-ref-toggle").onclick = () => toggleRef(true);
  $("#btn-ref-close").onclick = () => toggleRef(false);
  $("#ref-modal").onclick = (e) => { if (e.target === $("#ref-modal")) toggleRef(false); };
  addEventListener("resize", () => { if (!$("#ref-modal").classList.contains("hidden")) { sizeRefStage(); applyRefView(); } });

  (function wireReference() {
    const vp = $("#ref-viewport");
    if (!vp) return;
    vp.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = vp.getBoundingClientRect();
      refZoomAt(refView.z * Math.pow(1.0015, -e.deltaY), e.clientX - r.left, e.clientY - r.top, "wheel");
    }, { passive: false });
    // 第二根手指落下就是捏合：两指距离的比值直接当缩放倍率，焦点在两指中间
    const fingers = new Map(); let pinch = null;
    vp.addEventListener("pointerdown", (e) => {
      vp.setPointerCapture(e.pointerId);
      if (refDrop) { e.preventDefault(); refSampleAt(e); return; }
      if (e.pointerType === "touch") {
        fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (fingers.size === 2) {
          const [a, b] = [...fingers.values()];
          pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: refView.z };
          refDrag = null; vp.classList.remove("dragging");
          return;
        }
      }
      refDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, t0: elapsed(),
                  from: [Math.round(refView.tx), Math.round(refView.ty)], moved: false };
      vp.classList.add("dragging");
    });
    vp.addEventListener("pointermove", (e) => {
      if (refDrop) { if (e.buttons || e.pointerType === "touch") refSampleAt(e); return; }
      if (e.pointerType === "touch" && fingers.has(e.pointerId)) {
        fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pinch && fingers.size === 2) {
          const [a, b] = [...fingers.values()], r = vp.getBoundingClientRect();
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          refZoomAt(pinch.z * d / pinch.d, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top, "pinch");
          return;
        }
      }
      if (!refDrag || e.pointerId !== refDrag.id) return;
      refView.tx += e.clientX - refDrag.x; refView.ty += e.clientY - refDrag.y;
      refDrag.x = e.clientX; refDrag.y = e.clientY; refDrag.moved = true;
      applyRefView();
    });
    const endRefDrag = (e) => {
      if (refDrop) { if (e && e.type === "pointerup") refCommitDrop(); return; }
      if (e && e.pointerType === "touch") { fingers.delete(e.pointerId); if (fingers.size < 2) pinch = null; }
      if (!refDrag) return;
      const g = refDrag; refDrag = null; vp.classList.remove("dragging");
      if (!g.moved) return;
      logEvent(EV.REFERENCE_PAN, { reference_id: refId(), from: g.from,
        to: [Math.round(refView.tx), Math.round(refView.ty)], zoom: R(refView.z, 3),
        dur_ms: Math.round(elapsed() - g.t0) });
    };
    vp.addEventListener("pointerup", endRefDrag);
    vp.addEventListener("pointercancel", endRefDrag);
    vp.addEventListener("pointerenter", () => noteAttention("reference"));
    canvas.addEventListener("pointerenter", () => noteAttention("canvas"));
    const stepRef = (f, src) => { const r = vp.getBoundingClientRect(); refZoomAt(refView.z * f, r.width / 2, r.height / 2, src); };
    $("#btn-ref-in").onclick = () => stepRef(1.25, "button");
    $("#btn-ref-out").onclick = () => stepRef(1 / 1.25, "button");
    $("#btn-ref-reset").onclick = () => {
      const prev = refView.z;
      refView.z = 1; refView.tx = refView.ty = 0; applyRefView();
      if (prev !== 1) logEvent(EV.REFERENCE_ZOOM, { reference_id: refId(), from: R(prev, 3), to: 1, source: "button", at: [0, 0] });
    };
  })();

  // ---------- flow ----------
  /** Pick which parallel form of a family this child gets in free play.
   *  In Study Mode the protocol has already chosen; here it is just variety. */
  // v2.2：每个家族小学版 5 道、初中版 5 道（其中 2 道两版共用）。孩子看哪一版跟着
  // 只剩简单版（2026-10-12）：地图上是锚定题 + 小学题；初中题（J）留在库里给旧数据查 id，不再上地图。抽一道**没做过**的
  // 取种子：没做完之前重进还是这一道，做完下一次换一道。v1 的题（legacy）不再上地图。
  const myTier = () => "simple";
  function tierForms(familyId) {
    const tier = myTier();
    return state.quests.filter(q => q.family === familyId && !q.legacy && (q.tiers || []).includes(tier));
  }
  function seededIndex(key, n) {
    let h = 2166136261;
    for (const ch of String(key)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    return n ? h % n : 0;
  }
  // ===== 任务库按年龄起步、跟着成果长大（2026-10-12，docs/Task_Library_zh_CN.md + 用户下午的决定）=====
  // 一个新账号的地图上先只有**按年龄固定的五道**（观察 / 表达 / 图形片段 / 物品改造 / 视觉设计），一次做一道。
  // 每画完一张，地图上就多开一个「地方」（M 族的一个家族，按 UNLOCK_ORDER 的顺序），画完的题留在地图上带星。
  // 年龄是入口路由，不是能力分数：没有年龄就先问一句，范围外（<3；账号年龄下限）不静默分配，回到原地图（3–7 岁同用第一段，17 岁以上第六段）。
  // ?bank=0 强制看原来的十家族地图，给研究员和测试用。
  const bankCfg = () => (state.cfg && state.cfg.first_visit) || {};
  const isBank = (q) => !!(q && q.bank);
  const ASKED_AGE_KEY = "artquest.age";
  /** 年龄从哪来：账号 > 刚才问的（localStorage）> 没有。来源一起记进 condition。 */
  function myAge() {
    const acc = state.account;
    if (acc && acc.role !== "teacher" && acc.age != null) return { age: +acc.age, source: "account" };
    try { const a = localStorage.getItem(ASKED_AGE_KEY); if (a) return { age: +a, source: "asked" }; } catch (e) { /* 无所谓 */ }
    return { age: null, source: "" };
  }
  function bandOf(age) {
    if (age == null || isNaN(age)) return null;
    return (bankCfg().bands || []).find(b => age >= b.age_min && age <= b.age_max) || null;
  }
  function bankForced() { try { return new URLSearchParams(location.search).get("bank"); } catch (e) { return null; } }
  function firstVisitMode() {
    if (!bankCfg().enabled) return false;
    if (bankForced() === "0") return false;
    if (state.study && state.study.sequence) return false;          // 研究协议定的序列优先
    return true;
  }
  // 画完几张就多开几个地方：顺序固定，先讲故事、换颜色这些门槛低的，再到规则世界
  const UNLOCK_ORDER = ["M9", "M6", "M3", "M4", "M5", "M1", "M2", "M7", "M8", "M0"];
  function bankForms(band) {
    if (!band) return [];
    const order = bankCfg().order || [];
    return state.quests.filter(q => q.bank && q.band === band.id)
      .sort((a, b) => order.indexOf(a.family) - order.indexOf(b.family));
  }
  const revisionOff = () => !!(state.quest && state.quest.condition && state.quest.condition.revision_enabled === false);
  // 新任务第一次出现在地图上，右边打一个 NEW；点过（选中过）就不再打。记在本机。
  const SEEN_KEY = "artquest.seen_tasks";
  function seenTasks() { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || "[]")); } catch (e) { return new Set(); } }
  function markSeen(key) {
    const seen = seenTasks(); if (seen.has(key)) return;
    seen.add(key);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify([...seen])); } catch (e) { /* 无所谓 */ }
  }

  // 每次进地图重新抽（state.rolls 在 renderQuests 里清空）：同一次停留里点同一个地方是同一道，
  // 离开再回来换一道。原来按「账号|家族|做过几道」取种子、做完一道才换，用户 2026-10-05：
  // 「不是说任务随机吗，我打开一直是一个」。仍然只在本版、没做过的题里抽。
  function randomForm(familyId) {
    const forms = tierForms(familyId);
    if (!forms.length) return null;
    state.rolls = state.rolls || {};
    if (state.rolls[familyId]) return state.rolls[familyId];
    // 权威在服务端：这一下随机是服务端抽的（挂在这次展示上），本机不再掷
    const picks = selectionAuthority() === "server" && state.serverOffer && state.serverOffer.cards ? (state.serverOffer.cards.picks || {}) : {};
    if (picks[familyId]) {
      const sq = forms.find(q => q.id === picks[familyId]);
      if (sq) { state.rolls[familyId] = sq; return sq; }
    }
    const done = new Set((state.allSessions || []).filter(r => r.status === "done").map(r => r.task_id || r.quest_id));
    const left = forms.filter(q => !done.has(q.id));
    const pool = left.length ? left : forms;
    const q = pool[Math.floor(Math.random() * pool.length)];
    state.rolls[familyId] = q;
    return q;
  }

  // 地点名只在**语义断点**换行：名字区够宽时一行，不够时按这里拆（CSS 里 keep-all 禁掉别处的断行）。
  // 没列的名字不拆。英文界面不用它（英文本来按空格断）。
  const NAME_BREAKS = { "博物馆修复师": "博物馆|修复师", "变异物体实验室": "变异物体|实验室",
    "探险家速写": "探险家|速写", "融合发明家": "融合|发明家", "不可能世界": "不可能|世界",
    "失落的碎片": "失落的|碎片", "情绪世界": "情绪|世界", "故事挑战": "故事|挑战", "线条冒险": "线条|冒险" };
  const nameHtml = (t) => (NAME_BREAKS[t] || t).split("|").join("<wbr>");

  // 进了世界看到的是**一张地图上的十个地方**，不是一条排队的线。
  // 任务家族之间本来就没有先后 —— 孩子想画哪个就画哪个，一条线会凭空
  // 承诺一个不存在的顺序。有顺序的那件事（做一幅画的六步）在顶栏进度条上。
  // 十个家族是一张排过的图，不是自动摆出来的格子——手放的位置才有「地方」的感觉
  const MAP_LAYOUTS = {
    // 地图现在是横的（约 850×600）：三排之间稍微错落就够，别留大的纵向空档
    10: [[12, 20], [37, 15], [62, 21], [87, 16],
         [22, 50], [50, 54], [78, 48],
         [14, 81], [44, 84], [74, 78]],
  };
  /** 同一个数量永远摆出同一张图：换设备、换屏宽，地方还在原来的位置。 */
  function mapSpots(n) {
    if (MAP_LAYOUTS[n]) return MAP_LAYOUTS[n];
    const rows = [];
    for (let i = 0, r = 0; i < n; r++) {
      const take = Math.min(n - i, r % 2 === 0 ? 3 : 4);
      rows.push(take); i += take;
    }
    const out = [];
    rows.forEach((take, ri) => {
      const y = 17 + (rows.length > 1 ? (ri / (rows.length - 1)) * 63 : 34);
      for (let c = 0; c < take; c++) {
        const x = ((c + 0.5) / take) * 100;
        // 一点错位，免得读成一张表格
        out.push([clamp(x + (((ri * 7 + c * 13) % 5) - 2) * 1.6, 12, 88),
                  clamp(y + (((ri * 11 + c * 5) % 5) - 2) * 2.2, 14, 82)]);
      }
    });
    return out;
  }
  function paintMapBackground() {
    const grid = $("#quest-grid"); if (!grid) return;
    const wide = innerWidth >= innerHeight;
    const bg = artFor("map", wide ? "map-wide" : "map-tall") || artFor("map", "map-wide");
    grid.classList.toggle("has-bg", !!bg);
    grid.style.backgroundImage = bg ? `url("${bg}")` : "";
  }
  // ===== 选题的服务端影子（agent 级数据 PR 3，2026-10-14）=====
  // 地图照旧在这里算、在这里摆；渲染完把「我摆了哪几道」报给服务端，它按同一套规则再算一遍、记下候选和对照，
  // 回一个 decision_id + offer_id，建 session 时带回去。**不等它、不用它的结果改任何一张卡。**
  state.decision = null;
  state.choice = null;
  state.serverOffer = null;
  // 选题权威（PR 4）：client = 浏览器算、服务端影子（默认）；server = 服务端算好发来摆。服务端一个环境变量开关，切回去就是回滚。
  const selectionAuthority = () => (((state.cfg || {}).selection || {}).authority) || "client";
  const clientDone = () => [...new Set((state.allSessions || []).filter(r => r.status === "done").map(r => r.task_id || r.quest_id))].sort();
  const OFFER_KEY = "artquest.offer";
  // 首访列表上叉掉的日常任务：不删，排到队尾（前面的都画完了它才回来）。只存在这台设备上，每次报给服务端按同一条规则排
  const dailySkipped = () => lsList("artquest.daily.skipped").filter(x => typeof x === "string").slice(-300);
  const myIdentityKey = () => savedPid() ? `pid:${savedPid()}` : accountId() ? `acc:${accountId()}` : state.anonId ? `anon:${state.anonId}` : "";
  /** 离线时用的那份：最近一次服务端排位（只认同一个身份、同样的完成集合、同一个入口）。 */
  function cachedOffer(entrypoint) {
    try {
      const o = JSON.parse(localStorage.getItem(OFFER_KEY) || "null");
      if (o && o.identity_key === myIdentityKey() && o.done_key === clientDone().join(",") && (o.skip_key || "") === dailySkipped().join(",") && o.entrypoint === entrypoint && o.cards) return o;
    } catch (e) { /* 无所谓 */ }
    return null;
  }
  function shadowTaskOptions(payload, opts) {
    state.decision = null;
    if (!navigator.onLine || !state.quests.length) return Promise.resolve(null);
    const body = Object.assign({
      participant: { anon_id: state.anonId, participant_id: savedPid(), account_id: accountId() },
      study: state.study ? { active: !!state.study.active, study_id: state.study.study_id, group: state.study.group || "" } : {},
      client_done: clientDone(), skipped: dailySkipped(),
      app_version: (state.cfg || {}).version || "",
    }, payload);
    const mine = ++shadowSeq;
    return api(`${API}/task-options`, { method: "POST", body: JSON.stringify(body) })
      .then(r => {
        if (mine !== shadowSeq) return null;
        const server = r.authority === "server" && !!r.cards;
        state.decision = { decision_id: r.decision_id, offer_id: r.offer_id, entrypoint: body.entrypoint,
                           client_offered: body.client_offered, authority: server ? "server" : "client" };
        if (server) {
          state.serverOffer = { entrypoint: body.entrypoint, decision_id: r.decision_id, offer_id: r.offer_id, cards: r.cards,
                                identity_key: r.identity_key, done_key: (r.done_task_ids || []).join(","), skip_key: body.skipped.join(","), at: Date.now() };
          try { localStorage.setItem(OFFER_KEY, JSON.stringify(state.serverOffer)); } catch (e) { /* 无所谓 */ }
          // 服务端摆的和屏幕上的不一样（只有首访的五个待办位会不一样）：按服务端的重摆
          if (body.entrypoint === "map" && r.cards.rule === "bank_rotation" && (opts || {}).displayed &&
              r.cards.offered.map(c => c.key).join("|") !== (opts.displayed || []).join("|")) renderQuests({ fromServer: true });
        }
        return r;
      })
      .catch(() => null);   /* 记录失败不影响任何事 */
  }
  let shadowSeq = 0;

  function renderQuests(opts) {
    opts = opts || {};
    paintMapBackground();
    state.rolls = {};                 // 重新进地图，每个主题重新抽一道
    // 权威在服务端：联网时等服务端那份回来再按它重摆（先按本机规则摆一版，两边一样就什么都不动）；
    // 没网就用缓存里最近那份（同一身份、同样的完成集合），没有缓存才回到本机算、并标 client_offline。
    const serverMode = selectionAuthority() === "server";
    let fromServer = null;
    if (serverMode && opts.fromServer && state.serverOffer && state.serverOffer.entrypoint === "map") fromServer = state.serverOffer;
    if (serverMode && !navigator.onLine && !fromServer) {
      const c = cachedOffer("map");
      if (c) { fromServer = c; state.serverOffer = c; state.decision = { decision_id: c.decision_id, offer_id: c.offer_id, entrypoint: "map", authority: "server_cached", client_offered: c.cards.offered.map(x => x.key) }; }
    }
    const grid = $("#quest-grid"); if (!grid) return;
    grid.querySelectorAll(".quest-card, .map-col").forEach(el => el.remove());
    const dd0 = $("#done-daily"); if (dd0) dd0.innerHTML = "";      // 搬去「已完成」那一段的旧卡也清掉
    const seq = state.study && state.study.sequence ? state.study.sequence : null;
    const byId = Object.fromEntries(state.quests.map(q => [q.id, q]));

    // Study Mode: the protocol names exact forms, in order. Free play: the child
    // picks a *mission family* — 75 forms is a task library, not a treasure map,
    // and which parallel form they get is not a choice the child should make.
    // 首访：先问年龄（没有就不往下走），有了就按年龄段摆五道固定的题
    const fv = !seq && firstVisitMode();
    const who = fv ? myAge() : { age: null, source: "" };
    const band = fv ? bandOf(who.age) : null;
    const gate = $("#age-gate");
    if (gate) {
      gate.classList.toggle("hidden", !(fv && who.age == null));
      const note = $("#age-gate-note");
      if (note) note.classList.toggle("hidden", !(fv && who.age != null && !band));
    }
    if (fv && who.age == null) {
      paintToday(null, 0, 0); $("#map-lead-text").textContent = "";
      shadowTaskOptions({ entrypoint: "map", first_visit: true, age: null, age_source: "", client_offered: [] });
      return;
    }
    state.bank = fv && band ? { band: band.id, age: who.age, age_source: who.source } : null;
    // 待办只有 PENDING_SLOTS 个位置（2026-10-12 用户：一个号同时就该只有四五个没完成的）。本段的五道先占着；
    // 做完一个，序列里的下一个地方才进来；一个地方的题全画完了它也算完成。完成的折在下面。
    const PENDING_SLOTS = 5;
    const doneIds = new Set((state.allSessions || []).filter(r => r.status === "done").map(r => r.task_id || r.quest_id));
    const famCard = (f) => ({ key: f.id, icon: f.icon, color: f.color, kind: `${tierForms(f.id).length} 种玩法`,
                              title: f.name, locked: false, family: f.id });
    // 位置上放的是**一道道具体的题**，不是「地方」（2026-10-12 线上：用户画完故事挑战的一道，它既没进已完成也没出新的——
    // 因为地方要五道全画完才算完成）。本段五道之后，按 UNLOCK_ORDER 轮着从每个家族取一道没画过的（第一轮每家一道，再第二轮……），
    // 画完一道进已完成、下一道补上来。画过的 M 族题也列进已完成。
    const taskCard = (q, finished) => ({ key: q.id, icon: q.icon, color: q.color, kind: q.type, title: q.title,
                                         locked: false, task: q, blurb: q.card || FAMILY_BLURB[q.family] || "", finished });
    let sequence = [];
    if (state.bank && fromServer && fromServer.cards.rule === "bank_rotation") {
      // 服务端算好的排位：待办位 + 已完成 + 后面还有没有
      sequence = fromServer.cards.offered.map(c => byId[c.task_id]).filter(Boolean).map(q => taskCard(q, false))
        .concat(fromServer.cards.finished.map(id => byId[id]).filter(Boolean).map(q => taskCard(q, true)));
      if (fromServer.cards.locked_more) sequence.push({ key: "locked:more" });
    } else if (state.bank) {
      sequence = bankForms(band).map(q => taskCard(q, doneIds.has(q.id)));
      // 每家族的题按库里的顺序排成几轮（含画过的，画过的直接进已完成）：这样画完 M9 的第一道，下一道补进来的是 M6 的，不是 M9 的第二道
      const perFam = Object.fromEntries(UNLOCK_ORDER.map(f => [f, tierForms(f)]));
      for (let round = 0; round < 5; round++) UNLOCK_ORDER.forEach(f => { const q = perFam[f][round]; if (q) sequence.push(taskCard(q, doneIds.has(q.id))); });
      // 叉掉的排到队尾（和 selection.py 同一条）；画过的不算跳过
      const sk = new Set(dailySkipped());
      if (sk.size) sequence = sequence.filter(c => c.finished || !sk.has(c.key)).concat(sequence.filter(c => !c.finished && sk.has(c.key)));
    }
    const pendingCards = [], finishedCards = [];
    const seen = seenTasks();
    let rest = 0;
    sequence.forEach(c => {
      if (c.key === "locked:more") { rest += 1; return; }      // 服务端那份只说「后面还有」，不说有多少
      if (c.finished) finishedCards.push(c);
      else if (pendingCards.length < PENDING_SLOTS) pendingCards.push(c);
      else rest += 1;
    });
    const nextFam = rest ? "more" : null;
    // 「自由创作」一直钉在第一位（2026-12-21 用户）：不占待办位、不进已完成、不参加轮换，画完还在原处可以再画。
    // 不上报成「摆出来的题」（那份是轮换规则的记录），默认选中的仍是第一道待办。
    const freeQ = state.bank ? state.quests.find(q => q.pinned) : null;
    const freeCard = freeQ ? [{ key: freeQ.id, icon: freeQ.icon, color: freeQ.color, kind: freeQ.type, title: freeQ.title,
                                locked: false, task: freeQ, blurb: freeQ.card || "", finished: false, pinned: true }] : [];
    const cards = seq
      ? seq.map(id => byId[id]).filter(Boolean).map((q, i) => ({
          key: q.id, icon: q.icon, color: q.color, kind: q.type, title: q.title,
          locked: i !== state.seqIdx, task: q }))
      : state.bank
      ? freeCard.concat(pendingCards)
          // 后面还有没开的：摆一张锁卡，说「有」，不说还有多少
          .concat(nextFam ? [{ key: "locked:next", icon: "", color: "#cfcbc4", kind: "等待解锁", title: "更多任务", locked: true, family: "" }] : [])
          .concat(finishedCards)
      // 家族卡：标题已经是家族名了，副标题换成「这个家族有几种玩法」
      : (state.families || []).filter(f => tierForms(f.id).length).map(f => ({
          key: f.id, icon: f.icon, color: f.color, kind: `${tierForms(f.id).length} 种玩法`,
          title: f.name, locked: false, family: f.id }));

    const doneRows2 = (state.allSessions || []).filter(r => r.status === "done");
    const doneFam = new Set(doneRows2.map(r => familyOf(r.task_id)).filter(Boolean));
    // 上面那一行：研究模式里任务是定好的，不能一边限制一边写「随便选」
    $("#map-lead-text").textContent = seq ? "这是今天的任务，点「开始画」就可以开始。"
      : state.bank ? "选一个，开始今天的创作。" : "选一个主题，开始今天的创作。";
    // 「已体验 n 个主题」= 存过作品的不同主题数：点过不算，同一主题画三次算一个。没有就不显示。
    const cnt = $("#map-count");
    cnt.textContent = doneFam.size ? `已体验 ${doneFam.size} 个主题` : "";
    cnt.classList.toggle("hidden", !doneFam.size);
    // 去过的地方挂**自己画的那张画**当地标：服务端按时间倒序给，所以第一张就是最近的。
    // 这是这张地图上唯一不需要美术资源、而且只有这个 app 才有的素材——
    // 一排一模一样的图标谁都做得出来，十扇开着自己画的窗做不到。
    const shotOf = {};
    doneRows2.forEach(r => {
      const f = familyOf(r.task_id || r.quest_id);
      if (f && !shotOf[f]) shotOf[f] = r.session_id;
    });
    const spots = mapSpots(cards.length);
    // 首访的地图只有四五道，散点是给十个地方设计的：这里排成一列，老的插画图标放左边，名字和一句简介放右边
    const listMode = !!state.bank && !seq;
    grid.classList.toggle("list", listMode);
    // 一列：待办在上；已完成折在下面（像游戏的任务栏），默认收着
    let colTodo = null, colDone = null, colPin = null;
    if (listMode) {
      colTodo = document.createElement("div"); colTodo.className = "map-col todo";
      colDone = document.createElement("details"); colDone.className = "map-col done";
      colDone.innerHTML = `<summary>已完成 · ${finishedCards.length}</summary>`;
      if (freeCard.length) { colPin = document.createElement("div"); colPin.className = "map-col pin"; grid.appendChild(colPin); }
      grid.appendChild(colTodo);
      if (finishedCards.length) grid.appendChild(colDone);
    }
    // 初始选中的还是原来「今天从这儿开始」那一个：第一个没走过的地方。
    // 孩子自己点过别的地方，回到地图时还选着它（state.mapPick），不另加推荐规则。
    let nextMarked = false, nDone = 0, nextCard = null;
    const pickable = cards.find(c => c.key === state.mapPick && !c.locked);
    cards.forEach((c, i) => {
      const fam = c.family || (c.task && c.task.family) || "";
      const done = !c.locked && (listMode ? !!c.finished : (c.task ? doneRows2.some(r => (r.task_id || r.quest_id) === c.task.id) : doneFam.has(fam)));
      const isNext = pickable ? c === pickable : (!c.locked && !done && !nextMarked && !c.pinned);
      if (done) nDone++;
      if (isNext) nextMarked = true;
      const el = document.createElement("div");
      el.className = "quest-card" + (c.locked ? " locked" : "") + (done ? " done" : "") + (isNext ? " next" : "");
      el.dataset.key = c.key;
      el.style.setProperty("--qc", c.color || "#f79433");
      const qc = c.color || "#f79433";
      el.style.setProperty("--qc-edge", mixHex(qc, 72, "#000"));
      el.style.setProperty("--qc-soft", mixHex(qc, 18, "#fff"));
      const spot = spots[i] || [50, 50];
      el.style.setProperty("--mx", spot[0] + "%");
      el.style.setProperty("--my", spot[1] + "%");
      const art = artFor("families", listMode ? (GLYPH_ALIAS[fam] || fam) : fam);   // 首访五类借用最近的 M 族插画图标
      const glyphMark = art ? `<img class="node-art" src="${art}" alt="">`
        : glyph(fam, "currentColor", 34) || `<span class="qc-icon">${c.icon || ""}</span>`;
      // 2026-09-28 用户：圆里换成孩子的画反而难看，字形保持原样；去过的地方靠实心色圆 + 星表示
      const shot = false; void shotOf;
      // 画没加载出来（撤回过、还没传上去）就退回那枚字形，别留一个洞
      const mark = shot
        ? `<img class="node-shot" src="${FILES}/${shot}/after.png" alt="" loading="lazy"
             onerror="this.closest('.node-btn').classList.remove('has-shot');this.remove()">`
        : c.locked ? icon("lock", 30) : glyphMark;
      // 精灵不站在节点上了：它在右边的任务卡里（一屏只有一只）
      el.innerHTML =
        `<div class="node-btn${shot ? " has-shot" : ""}">${mark}`
        // 挂着自己画的画的时候不用再盖一颗星：那张画本身就是「来过」
        + (done && !shot ? `<span class="node-star">${icon("star", 14)}</span>` : "")
        + `</div><div class="qc-text"><h3>${nameHtml(c.title)}</h3>`
        + `<div class="node-sub">${c.locked ? (c.kind || "稍后开放") : (listMode ? (c.blurb || FAMILY_BLURB[fam] || "") : c.kind)}</div></div>`
        + (listMode && !c.locked && !c.finished && !c.pinned && !seen.has(c.key) ? `<span class="qc-new" data-no-i18n>NEW</span>` : "")
        // 右上角的叉：不想画的这一道跳过去，下一道补进来
        + (listMode && !c.locked && !c.finished && !c.pinned ? `<button class="ct-x" data-skip title="${T("跳过这道任务")}" aria-label="${T("跳过这道任务")}">${icon("close", 14)}</button>` : "");
      const sx = el.querySelector("[data-skip]");
      if (sx) { el.classList.add("can-skip"); sx.onclick = (e) => {
        e.stopPropagation();
        lsSet("artquest.daily.skipped", JSON.stringify(dailySkipped().filter(k => k !== c.key).concat(c.key)));
        state.dailyUndo = { key: c.key, title: c.title };
        if (state.mapPick === c.key) state.mapPick = null;
        renderQuests();
      }; }
      // 点一个地方 = 选中它：右边的任务卡跟着换，进去的那一步由卡上的「开始画」做
      if (!c.locked) el.onclick = () => {
        state.mapPick = c.key;
        markSeen(c.key); el.querySelector(".qc-new")?.remove();
        // 手机上那张卡在地图上面：点了下面的主题，滚回去让「开始画」露出来
        if (innerWidth <= 700) requestAnimationFrame(() => { const t = $("#today"); if (t) t.scrollIntoView({ behavior: "smooth", block: "start" }); });
        grid.querySelectorAll(".quest-card").forEach(x => x.classList.toggle("next", x === el));
        paintToday(c, nDone, cards.length);
      };
      if (isNext) nextCard = c;
      if (listMode) (c.pinned ? colPin : c.finished ? colDone : colTodo).appendChild(el);
      else grid.appendChild(el);
    });
    if (listMode && state.dailyUndo && colTodo) {      // 刚叉掉的那一道：这一页上还能放回来
      const u = state.dailyUndo;
      colTodo.insertAdjacentHTML("beforeend", `<p class="ct-undo"><span data-no-i18n>${T("跳过了")}「${escapeHtml(T(u.title))}」</span><button class="linkbtn" id="daily-undo">${T("放回来")}</button></p>`);
      $("#daily-undo").onclick = () => {
        lsSet("artquest.daily.skipped", JSON.stringify(dailySkipped().filter(k => k !== u.key)));
        state.dailyUndo = null; renderQuests();
      };
    }
    // 待办全画完了：右边那张卡落在自由创作上，不落到「随机选一个」
    paintToday(nextCard || freeCard[0] || null, nDone, cards.length - freeCard.length);
    if (!nextCard && freeCard.length) grid.querySelector(`.quest-card[data-key="${freeCard[0].key}"]`)?.classList.add("next");
    renderClassTasks();      // 三段的段头、数字跟着地图一起更新（画完的日常任务要搬进「已完成」）
    paintMapPath();
    // 上报：摆了哪几道（protocol 是整条序列；老地图是家族卡；首访是五个待办位，不含锁卡和已完成）。
    // client 权威下这是影子对照；server 权威下回来的那份就是要摆的（不一样就重摆一次）。按服务端那份重摆时不再上报。
    const offeredKeys = seq ? cards.map(c => c.key)
      : state.bank ? pendingCards.map(c => c.key)
      : cards.map(c => c.key);
    if (fromServer) {
      if (!state.decision || state.decision.authority !== "server_cached")
        state.decision = { decision_id: fromServer.decision_id, offer_id: fromServer.offer_id, entrypoint: "map", authority: "server", client_offered: offeredKeys };
      return;
    }
    shadowTaskOptions({
      entrypoint: seq ? "protocol" : "map", first_visit: !!fv, age: who.age, age_source: who.source || "",
      sequence: seq || [], seq_index: state.seqIdx || 0, client_offered: offeredKeys,
      client_new: listMode ? pendingCards.filter(c => !seen.has(c.key)).map(c => c.key) : [],
    }, { displayed: offeredKeys });
  }

  /** 十个地方之间那条小路。
   *
   *  按**渲染之后各个钮的真实位置**算，不按布局的那张坐标表——宽屏是一张
   *  绝对定位的图，窄屏是交错的两列，两套布局共用这一段代码。
   *  地图藏着的时候量出来全是 0，所以 `show("quest")` 里还会再画一次。
   *
   *  它不带箭头、不编号、粗细也不变：家族之间没有先后，这条路说的是
   *  「这十个地方连在一起」，不是「按这个顺序走」。 */
  function paintMapPath() {
    const map = $("#quest-grid"), svg = $("#map-path");
    if (!map || !svg) return;
    if (map.classList.contains("list")) { svg.innerHTML = ""; return; }   // 一列的时候没有小路
    const nodes = [...map.querySelectorAll(".quest-card .node-btn")];
    const mb = map.getBoundingClientRect();
    if (nodes.length < 2 || !mb.width || !mb.height) { svg.innerHTML = ""; return; }
    const pts = nodes.map(n => {
      const r = n.getBoundingClientRect();
      return [r.left + r.width / 2 - mb.left, r.top + r.height / 2 - mb.top];
    });
    svg.setAttribute("viewBox", `0 0 ${Math.round(mb.width)} ${Math.round(mb.height)}`);
    svg.innerHTML = `<path d="${smoothPath(pts)}"/>`;
  }
  /** 一条穿过所有点的平滑曲线（Catmull-Rom 折成三次贝塞尔）。
   *  直接连直线的话十个点会连成一张折线图；这条要像一条散步道。 */
  function smoothPath(pts) {
    if (pts.length < 2) return "";
    const d = [`M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      d.push(`C ${c1[0].toFixed(1)} ${c1[1].toFixed(1)}, ${c2[0].toFixed(1)} ${c2[1].toFixed(1)},`
        + ` ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`);
    }
    return d.join(" ");
  }

  /** 「今天从这儿开始」——地图上那个默认入口。
   *
   *  十个家族一样大、一样亮地平铺着，孩子得一次评估十个陌生的名字才敢下手。
   *  这张卡不替他决定（十个仍然全开着，下面那片地图一个没少），它做的是
   *  **让「不想决定」也能开始**：彩点站在这儿，说清楚今天画什么，一个按钮进去。
   *  走完一轮之后它会变成下一个没走过的家族；全走完了就收起来，
   *  那时候孩子已经认识这十个地方了，不需要人再领路。 */
  /** 地图顶上那一条。**一条，不是一张海报**。
   *
   *  它只回答一个问题：「不想挑的话，从哪儿开始」。所以上面不再有
   *  「8 种玩法」（那是个数量，不是给孩子的话——地图上的同一行字早就删了，
   *  这儿是漏网的那份），进度也并了进来，中间那条说明灰带整条去掉。
   *  十个地方都走过之后它不消失，换句话继续站在那儿：整块消失会让人
   *  以为这一屏坏了。 */
  function paintToday(card, nDone, nTotal) {
    const box = $("#today"); if (!box) return;
    if (state.ctSel) { state.ctSel = null; document.querySelectorAll(".ct-row.next").forEach(x => x.classList.remove("next")); }
    const all = !card && nTotal > 0 && nDone >= nTotal;
    if (!card && !all) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    const c = (card && card.color) || buddyColor();
    box.style.setProperty("--tc-l", mixHex(c, 14, "#fff"));   // 14% 家族色兑白，一层淡底不是一块色卡
    box.style.setProperty("--tc-d", mixHex(c, 72, "#000"));
    // 这张卡上不写小字（原来有一行「从这儿开始 · 走过 n/10 关」）：精灵、家族名、按钮，够了。
    // 走过几关，地图上的圆钮亮着就是答案。
    // 右边那张卡（2026-10-04 用户定的顺序）：当前选择 / 任务名 / 一句简介（没有就不放）/ 开始画 / 探索精灵。
    // 地图上的地点被点中就换这张卡；「开始画」还是原来那条进入逻辑。
    const fam = card && (card.family || (card.task && card.task.family)) || "";
    // 描述：首访的题用整句题面（用户 2026-10-12：详细一点），地方用那一句介绍
    const blurb = card ? ((card.task && card.task.prompt) || card.blurb || FAMILY_BLURB[fam] || "") : "";
    // 精灵和「开始画」在上，标题和描述在下（用户 2026-10-12）
    box.innerHTML =
      buddyHtml("t-sprite", all ? "happy" : "explore", null, "fig")
      + `<div class="t-go"><button class="primary big grow" id="btn-today">`
      +   `${all ? "随机选一个" : "开始画"}${icon("arrowRight", 17)}</button></div>`
      + `<div class="t-body">`
      +   `<div class="t-title">${all ? "再挑一个" : card.title}</div>`
      +   (blurb ? `<p class="t-blurb">${blurb}</p>` : "")
      + `</div>`;
    box.classList.remove("hidden");
    $("#btn-today").onclick = () => {
      const q = card ? (card.task || randomForm(card.family))
        : randomForm(((state.families || [])[Math.floor(Math.random() * (state.families || []).length)] || {}).id);
      if (q) chooseQuest(q);
    };
  }

  // 年龄门：只在首访模式、而且账号里也没有年龄时出现。填了就记在本机（账号在的话也写进账号），然后重新摆地图。
  $("#age-gate-input") && ($("#age-gate-input").oninput = (e) => { e.target.value = e.target.value.replace(/\D/g, "").slice(0, 2); });
  $("#btn-age-gate") && ($("#btn-age-gate").onclick = async () => {
    const v = parseInt($("#age-gate-input").value, 10);
    if (!(v >= 3 && v <= 99)) { $("#age-gate-input").focus(); return; }
    try { localStorage.setItem(ASKED_AGE_KEY, String(v)); } catch (e) { /* 无所谓 */ }
    if (state.account && state.account.role !== "teacher" && state.account.age == null) {
      try {
        const r = await api(`${API}/accounts/profile`, { method: "POST", body: JSON.stringify({ token: savedToken(), age: v }) });
        state.account = r.account; cacheAccount(r.account); paintAccount();
      } catch (e) { /* 账号没写上也不拦：本机那份已经够路由 */ }
    }
    renderQuests(); paintMapPath();
  });

  /** One child-facing line per family — never the research goal. */
  const FAMILY_BLURB = {
    M0: "画什么由你定。",
    M1: "照着原图，把整幅画面原样重现出来。",
    M2: "仔细看，把物体的大小和前后画准。",
    M3: "从留下的碎片开始，接着画成一幅完整的作品。",
    M4: "改一改熟悉的东西，让它有个新用途。",
    M5: "把两样东西组合起来，画出你的新发明。",
    M6: "换一换颜色，让同一个场景有不同的感觉。",
    M7: "先画一些线条，再从这些线条接着画。",
    M8: "这里的世界有不同的规则，画出大家怎样生活。",
    M9: "故事已经开头，接下来发生什么由你来画。",
  };
  const familyBlurb = (f) => FAMILY_BLURB[f.id] || "";
  // ---------- 左侧导航栏：收起 / 展开 ----------
  // 上一轮我反对过做这个，理由是「它在创作流程里本来就已经收起来了」。
  // 那条现在只对了一半：字号调到 135% 之后，这一栏要装下「KidsArtQuest」
  // 得比原来宽不少，而它在四块 tab 界面上是一直占着的。能收起来，
  // 展开时才敢给够宽度。收起的状态记在这台设备上。
  const RAIL_KEY = "artquest.rail_off";
  function paintRail() {
    const off = document.body.classList.contains("rail-off");
    const b = $("#btn-rail");
    if (b) { b.title = off ? "展开导航" : "收起导航"; b.setAttribute("aria-label", b.title); }
  }
  try { document.body.classList.toggle("rail-off", localStorage.getItem(RAIL_KEY) === "1"); } catch (e) { /* 无所谓 */ }
  if ($("#btn-rail")) $("#btn-rail").onclick = () => {
    const off = document.body.classList.toggle("rail-off");
    try { off ? localStorage.setItem(RAIL_KEY, "1") : localStorage.removeItem(RAIL_KEY); } catch (e) { /* 无所谓 */ }
    paintRail();
    scheduleFit();      // 栏宽变了，画布能用的地方也变了
  };
  paintRail();

  // ---------- 备用创作名额（票）----------
  // 有网的时候把设备上的票补满，断网时才有得花。一张票 = 服务端发的
  // session_id + 冻好的 condition；设备从不自己编 id，理由见 DESIGN.md「离线创作」。
  const TICKET_TARGET = 10;    // 带回家画一晚上要够用（用户 2026-10-05）
  async function topUpTickets() {
    if (!navigator.onLine) return;
    try {
      if (!(await ArtLog.ready())) return;               // 无痕模式没有 IndexedDB，就不假装能离线
      const have = await ArtLog.countTickets();
      if (have >= TICKET_TARGET) return;
      const r = await api(`${API}/tickets`, { method: "POST", body: JSON.stringify({
        n: TICKET_TARGET - have,
        participant: { anon_id: state.anonId, participant_id: savedPid(), account_id: accountId(),
                       label: "", buddy_name: state.buddyName },
        study: state.study ? { active: !!state.study.active, study_id: state.study.study_id,
                               group: state.study.group || "" } : {},
      }) });
      await ArtLog.saveTickets(r.tickets || []);
    } catch (e) { /* 领不到票只是不能离线开新的，不该挡住任何事 */ }
  }
  // ---------- 没网的时候 ----------
  // 画画本身一点不受影响；要服务器的东西（大家的画廊、别人的画法、精灵的邀请、登录注册）
  // 没网就不露面（.needs-net），彩点的窗和「画好了」换个说法（见各处 onLine 判断）。
  function paintNet() {
    document.body.classList.toggle("offline", !navigator.onLine);
    paintSync(0, navigator.onLine);
  }
  addEventListener("online", () => { paintNet(); topUpTickets(); ArtLog.flush(); });
  addEventListener("offline", paintNet);
  addEventListener("resize", () => paintMapBackground());

  // 上一次启动时服务器说的那一档 ui。只用来决定**先显示哪一屏**，
  // 真正生效的仍然是这一次 /config 回来的那份（下面 applyCondition 会盖掉）。
  const UI_KEY = "artquest.ui";
  const lastUi = () => { try { return localStorage.getItem(UI_KEY) || ""; } catch (e) { return ""; } };

  /** 不问服务器就能定下来的那一屏。定不下来返回 ""，那就还按老办法等数据。
   *
   *  为什么要有它：门口和封面这两屏**不需要服务器的任何东西**（彩点的颜色、
   *  名字、看没看过导览全在本机），可原来的 init 要等 config + quests + families
   *  + accounts/me + sessions 五个来回才把 `booting` 收掉，线上实测 3.2 秒按钮才露面。
   *  对照组（quiet）落在地图，那一屏确实要任务数据，所以不在这里提前显示。 */
  function earlyLanding() {
    if (lastUi() === "quiet") return "";                 // 对照组落地图，地图要任务数据
    // 老师这一条**必须排在 TEACHER_ENTRANCE 前面**：已经登录的老师从 /teacher 进来，
    // 先给他看一眼登录页再跳到打分列表，等于每次启动闪一下。打分列表的壳
    // （筛选条 + 空列表）不需要服务器任何东西，作品回来了再填进去。
    if ((cachedAccount() || {}).role === "teacher") return "teacher";
    if (TEACHER_ENTRANCE) return "welcome";
    if (!welcomeSeen() && !cachedAccount()) return "welcome";
    if (!guideSeen()) return "world";                    // 导览第一步指着封面上的彩点
    try { if (sessionStorage.getItem("artquest.entered") === "1") return ""; } catch (e) { /* 无所谓 */ }
    return "world";
  }

  async function init() {
    paintWelcome();                  // JS 一起来就把门口的彩点画上，别让封面空着等网络
    state.anonId = anonId();
    loadBuddyName(); paintBuddyName();
    state.account = cachedAccount(); // 本机那份先用着，/accounts/me 回来再校正
    // 先把该落的那一屏显示出来，再去问服务器。门口 / 封面要的东西本机全有。
    const early = earlyLanding();
    let teacherList = null;
    if (early) {
      if (early === "world") paintWorldLocal();
      if (early === "welcome") welcomeOn = true;
      if (early === "teacher") applyRole();   // 先把 tab 条换成老师那套，别闪一下学生的
      show(early);
      document.body.classList.remove("booting");
      // 打分列表只认令牌（localStorage 里就有），不等 config 也不等 accounts/me。
      // 排在它们后面要多花两个来回：实测 880 ms → 470 ms。
      // 打分列表回来之后，顺手把评分参考也取了。那一份是静态内容（9 维 × 5 档 + 示范，
      // gzip 后 6 KB），老师迟早要点，预取之后第一次点开从 850 ms 变成即时；
      // 打分屏里的五档说明也靠它，顺带不用再等一次。不 await：它不该挡住任何事。
      if (early === "teacher") teacherList = loadTeacherList().then((r) => { loadRubric(); return r; });
    }
    // 三个都是静态配置，谁也不依赖谁：一起发。串行的时候连上海要等三个来回。
    [state.cfg, state.quests, state.families] = await Promise.all([
      api(`${API}/config`), api(`${API}/quests`), api(`${API}/families`)]);
    // 账号要在取任何「我的」数据之前问清楚：画廊、地图上的星都按它来筛
    await loadAccount();
    $("#backend-badge").textContent = modelLine(state.cfg);
    $("#me-model").classList.toggle("ok", ((state.cfg.llm || {}).health || {}).state === "ok" && !!state.cfg.claude_available);
    // 设备上跑的是哪一版外壳。iPad 上「到底更新了没有」以前只能靠猜——
    // 这一行就是答案：和电脑上 `curl .../api/config` 里的 shell 对一下就知道。
    const sb = $("#shell-badge");
    if (sb) sb.textContent = (state.cfg.shell || "—") + (NATIVE ? ` · app ${NATIVE.version || ""}`.trimEnd() : "");
    // 「全部记录」= 这台设备 / 这个账号自己的那些。全服的列表要研究员令牌，不是界面上的一个链接。
    const ex = $("#export-link"); if (ex) ex.href = `${API}/sessions?${whoQuery()}`;
    await setupStudy();
    applyCondition();
    $("#participant").value = savedPid();
    renderQuests();
    const chips = $("#emotion-chips"); chips.innerHTML = "";
    // 每个心情配一个表情：孩子扫一眼表情比读两个字快，存下来的仍然是那两个字。
    // （这个 app 别处不用 emoji，心情这一排是用户拍板的唯一例外：表情比字快。）
    const EMOJI = { "开心": "😊", "平静": "😌", "兴奋": "🤩", "好奇": "🤔", "期待": "😃",
                    "紧张": "😬", "难过": "😢", "生气": "😠", "累了": "😴", "难说": "😶" };
    state.cfg.emotions.forEach(em => {
      const b = document.createElement("button");
      b.innerHTML = (EMOJI[em] ? `<span class="emo">${EMOJI[em]}</span>` : "") + `<span>${em}</span>`;
      // 不是必选：再点一下就取消
      b.onclick = () => {
        state.emotion = state.emotion === em ? "" : em;
        chips.querySelectorAll("button").forEach(x => x.classList.toggle("active", x === b && !!state.emotion));
      };
      chips.appendChild(b);
    });
    // 老师不看画廊、不看地图、也不画画 —— 这三件事在他的启动路径上是白等的。
    // `/sessions` 那一个来回实测占 400 ms（RTT 200 ms 的条件下）。
    if (!isTeacher()) {
      await loadCollection();        // 地图要知道哪几关走过了
      renderQuests();
      topUpTickets();                // 不 await：领票慢也不该让界面等着
      paintNet();
      ArtLog.ready().then(ok => { if (ok) ArtLog.flush(); });   // 上次离线存下的交卷，网在就补交
    }
    try { state.entered = sessionStorage.getItem("artquest.entered") === "1"; } catch (e) { /* 无所谓 */ }
    // 落在哪一屏，按这个顺序定：
    //   对照组（quiet）直接进地图；
    //   第一次来、还没名字 → 门口；
    //   导览没看完 → 封面 + 导览（导览第一步指的是封面上的彩点，得让它在屏幕上）；
    //   这个标签页里进过地图 → 地图；否则封面。
    const quiet = state.condition.ui === "quiet";
    try { localStorage.setItem(UI_KEY, state.condition.ui || "full"); } catch (e) { /* 无所谓 */ }
    applyRole();
    if (teacherList) await teacherList;        // 上面已经发出去了，别再要一遍
    // **早显示之后这一屏就能点了，而这里还在等服务器。** 等回来的时候人可能已经
    // 自己点去了别的 tab —— 这一步再 show 一次就是把他拽回来。实测：老师启动后
    // 立刻点「评分参考」，几百毫秒后被拽回打分列表。所以只有「他还停在我们早显示
    // 的那一屏」时，这一步才作数。
    if (early && curView() !== early) { document.body.classList.remove("booting"); return; }
    if (isTeacher()) { if (!teacherList) await openTab("grade"); else show("teacher"); }
    else if (TEACHER_ENTRANCE) { welcomeOn = true; show("welcome"); }     // 老师入口：先登录，别的什么都没有
    else if (quiet) { show("quest"); checkFeatured(); }
    else if (!welcomeSeen() && !state.account) { welcomeOn = true; show("welcome"); }
    else if (state.entered) { show("quest"); checkFeatured(); }
    else {
      // 封面要先问服务器彩点长到哪了。**等的这一下人也可能点去了别的 tab**（2026-11-17 实测：刚打开就点「课堂」，
      // 课堂页出来几百毫秒后被拽回封面，看起来像卡住）。和上面同一条规矩：他还停在原来那一屏，这一步才作数。
      const at = curView();
      await renderWorld();
      if (curView() === at) { show("world"); if (!guideSeen()) startTour(); else checkFeatured(); }
    }
    document.body.classList.remove("booting");
  }
  /** 专业版：进任务之前先定画布（也可以在这里换回日常版）。→ true 开画 / false 不画了 */
  /** 「贴合屏幕」：画画那一屏留给画布的那块地方有多大，画布就按它的形状、乘上屏幕的像素密度。
   *  那块地方只有画画屏显示着才量得到（fitCanvas 每次量完记下来，按「窗口大小 + 右栏收没收」存）；
   *  这台设备还没进过画画屏，就按版式里的固定尺寸估一个——形状差不了多少，进去之后 fitCanvas 照样会把它摆满。 */
  function fitCanvasSize() {
    const off = lsGet(BRIEF_KEY) === "1", key = `${innerWidth}x${innerHeight}|${off ? 1 : 0}`;
    let box = null;
    try { box = (JSON.parse(lsGet("artquest.stage_box") || "{}") || {})[key] || null; } catch (e) { box = null; }
    if (!box) {
      const wide = innerWidth >= 900 && innerHeight >= 600;
      box = wide ? [innerWidth - 52 - 58 - (off ? 0 : 268), innerHeight - 126 - 72]
                 : [innerWidth - 20, off ? innerHeight - 300 : innerHeight * 0.46];
    }
    const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    let w = Math.max(200, box[0]) * dpr, h = Math.max(200, box[1]) * dpr;
    const k = Math.min(1, CANVAS_MAX / Math.max(w, h));
    return [clamp(Math.round(w * k / 2) * 2, CANVAS_MIN, CANVAS_MAX), clamp(Math.round(h * k / 2) * 2, CANVAS_MIN, CANVAS_MAX)];
  }
  function askCanvas() {
    const modal = $("#canvas-modal"), seg = $("#cv-seg"), grid = $("#cv-presets"), cw = $("#cv-w"), ch = $("#cv-h");
    const paint = () => {
      const fit = lsGet("artquest.canvas.fit") === "1", fitWH = fitCanvasSize();
      if (fit) lsSet("artquest.canvas", fitWH.join("x"));          // 屏幕转过、右栏收放过，每次打开都重新量
      const ed = edition(), [w, h] = proCanvasSize(), key = `${w}x${h}`;
      const custom = !fit && (lsGet("artquest.canvas.custom") === "1" || !CANVAS_PRESETS.some(p => p[0] === key));
      seg.querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.edition === ed));
      seg.parentElement.classList.toggle("locked", !!editionLock());
      $("#cv-pro").classList.toggle("hidden", ed !== "pro");
      $("#cv-daily").classList.toggle("hidden", ed === "pro");
      grid.innerHTML = CANVAS_PRESETS.map(([v, t]) => {
        // 每格一个样：上面一块同样大的地方放画布的形状（按比例），下面一行名字、一行尺寸
        const [pw, ph] = v === "custom" ? [w, h] : v === "fit" ? fitWH : v.split("x").map(Number), k = 46 / Math.max(pw, ph);
        const on = v === "custom" ? custom : v === "fit" ? fit : !custom && !fit && v === key;
        return `<button class="cv-tile${on ? " on" : ""}" data-v="${v}" aria-pressed="${on}">
          <span class="cv-shape"><i style="width:${Math.max(10, Math.round(pw * k))}px;height:${Math.max(10, Math.round(ph * k))}px"></i></span>
          <b>${t}</b><small data-no-i18n>${v === "custom" && !custom ? "…" : `${pw} × ${ph}`}</small></button>`;
      }).join("");
      $("#cv-custom").classList.toggle("hidden", !custom);
      cw.value = w; ch.value = h;
      grid.querySelectorAll("[data-v]").forEach(b => b.onclick = () => {
        lsSet("artquest.canvas.custom", b.dataset.v === "custom" ? "1" : "0");
        lsSet("artquest.canvas.fit", b.dataset.v === "fit" ? "1" : "0");
        if (b.dataset.v === "fit") lsSet("artquest.canvas", fitWH.join("x"));
        else if (b.dataset.v !== "custom") lsSet("artquest.canvas", b.dataset.v);
        paint();
      });
    };
    seg.querySelectorAll("button").forEach(b => b.onclick = () => { if (!editionLock()) lsSet("artquest.edition", b.dataset.edition); paint(); });
    const custom = () => {
      const w = clamp(Math.round(+cw.value) || DAILY_SIZE[0], CANVAS_MIN, CANVAS_MAX), h = clamp(Math.round(+ch.value) || DAILY_SIZE[1], CANVAS_MIN, CANVAS_MAX);
      lsSet("artquest.canvas.fit", "0"); lsSet("artquest.canvas", `${w}x${h}`); paint();
    };
    cw.onchange = custom; ch.onchange = custom;
    paint();
    modal.classList.remove("hidden");
    return new Promise((done) => {
      const close = (ok) => { modal.classList.add("hidden"); if (typeof bindEdition === "function") bindEdition(); done(ok); };
      $("#canvas-go").onclick = () => close(true);
      $("#canvas-cancel").onclick = () => close(false);
    });
  }
  function chooseQuest(q, via) {
    const printed = q && q.stimulus && q.stimulus.kind === "fragments";     // 印着图形的题只有日常版
    if (edition() === "pro" && window.Paint && !printed) { askCanvas().then(ok => { if (ok) beginQuest(q, via); }); return; }
    return beginQuest(q, via);
  }
  function beginQuest(q, via) {
    state.quest = q;
    // 这道题怎么来的（PR 3）：默认是孩子在地图上点的；成长面板「去 X 练习」和研究协议另记
    const seqMode = !!(state.study && state.study.sequence);
    state.choice = Object.assign({ entrypoint: seqMode ? "protocol" : "map",
                                   choice_source: seqMode ? "protocol" : "child_click" }, via || {});
    // 简单版：不问心情、不写心愿，选了就画
    if (isSimple()) { state.emotion = ""; $("#intent-text").value = ""; return startDrawing(); }
    // 任务自带参考图、而且是「一直可见」那种的，心愿屏的任务卡里就先给他看：
    // 写心愿之前知道要照着什么画。on_demand 的不放——画面要等他自己点开。
    const ref = q.reference, showRef = ref && state.condition.reference_allowed && ref.mode === "always";
    // 写心愿的时候就把参考图拉进缓存，进创作屏时不用等
    if (ref && state.condition.reference_allowed) { const pre = new Image(); pre.src = ref.file || `/static/refs/${ref.id}.png`; }
    const refImg = showRef ? `<img class="intent-ref" src="${ref.file || `/static/refs/${ref.id}.png`}" alt="参考图">` : "";
    const req = isBank(q) && q.requirements ? `<p class="req"><span class="req-k">要做到</span>${q.requirements}</p>` : "";
    $("#intent-quest-card").innerHTML = `<div class="type">${q.type}</div><h3 id="intent-quest-title">${q.title}</h3><p id="intent-quest-prompt">${q.prompt}</p>${req}${refImg}`;
    paintIntentIdentity();
    paintBuddy($("#intent-sprite"), "reading", buddyColor(), "fig");
    buddyPrefetch("thinking", "happy", "encourage");   // 画画屏要用的，趁写心愿的时候拉
    show("intent");
  }

  /** 画之前这一屏上的「我是谁」。
   *
   *  以前这儿摆着一个「给自己起个代号（别用真名）」的输入框，每个孩子都看得见。
   *  那是**研究员的把手**——代号由研究员分配（`?pid=P007` 带进来），
   *  和这个项目里其他把手（后端名、本机代号、导出 JSON）是一类东西，
   *  它们该折起来，不该摆在孩子的创作流程里。现在它只在实验模式下出现。
   *
   *  孩子自己的身份是**账号**：注册过就跟着人走，没注册也照样画——所以这里
   *  只留一句可选的提示，而且点它就地注册，不用离开这一屏、不用重挑任务。 */
  function paintIntentIdentity() {
    const box = $("#pidbox");
    if (box) box.classList.toggle("hidden", !state.study);
    // 「起个名字」的提示不再出现在这一屏：起名在「我的」里，画画的入口只问两件事。
  }
  $("#btn-back-quest").onclick = () => show("quest");

  // ---------- leaving a task partway ----------
  // Picking the wrong mission used to be a trap: no way back, and the session
  // stayed open on the server for ever as a zombie "drawing" row.
  const leaveModal = $("#leave-modal");
  function askToLeave() {
    if (state.phase === "after") return;            // mid-revision: finish it
    const n = visible.length;
    $("#leave-body").textContent = n
      ? `当前已画 ${n} 笔，要先保存吗？`
      : "画布上还没有内容，可以直接切换。";
    $("#btn-leave-save").classList.toggle("hidden", !n);
    leaveModal.classList.remove("hidden");
  }
  async function leaveTask(save) {
    leaveModal.classList.add("hidden");
    if (!save) return dropTask();
    overlay("正在保存…");
    stopTimers();
    try {
      const pending = await flushLog();
      if (save) {
        // a real submission: it goes through the normal scoring + QC path
        logEvent(EV.TASK_SUBMIT, { phase: "before", strokes: visible.length, via: "leave" });
        await api(`${API}/sessions/${state.sessionId}/submit`, { method: "POST",
          body: JSON.stringify({ image: canvas.toDataURL("image/png"), elapsed_ms: elapsed(),
                                 phase: "before", pending }) });
        await api(`${API}/sessions/${state.sessionId}/finalize`, { method: "POST",
          body: JSON.stringify({ elapsed_ms: elapsed(), pending }) });
      } else {
        // the strokes are kept, the session is marked — changing your mind is
        // process data, and a silently deleted session makes a task_id lie
        await api(`${API}/sessions/${state.sessionId}/abandon`, { method: "POST",
          body: JSON.stringify({ elapsed_ms: elapsed(), reason: "wrong_task", pending }) });
      }
    } catch (e) { console.warn("leave failed", e); }
    state.sessionId = null; state.feedback = null; state.phase = "before";
    overlay(null);
    await loadCollection();
    renderQuests();
    show("quest");
  }
  /** 「不保存，直接切换」：马上回任务页，不让人等（2026-12-21 用户：点了不保存还转一圈「正在完成提交…」）。
   *  以前这里要等最后几笔的记录传完、服务器回话才放人，网慢的时候要等十几秒，那句提示也不对。
   *  给服务器的那声招呼放到后台去说：这张画标成「放弃」（不进画廊、不算完成），一笔没画的直接删。 */
  function dropTask() {
    stopTimers();
    const sid = state.sessionId, t = elapsed();
    state.sessionId = null; state.feedback = null; state.phase = "before";
    renderQuests();
    show("quest");
    (async () => {
      try {
        const pending = await flushLog();
        await api(`${API}/sessions/${sid}/abandon`, { method: "POST",
          body: JSON.stringify({ elapsed_ms: t, reason: "wrong_task", pending }) });
      } catch (e) { console.warn("leave failed", e); }
      try { await loadCollection(); if (curView() === "quest") renderQuests(); } catch (e) { /* 下次进任务页再取 */ }
    })();
  }
  $("#btn-back-draw").onclick = askToLeave;
  $("#btn-leave-keep").onclick = () => leaveModal.classList.add("hidden");
  $("#btn-leave-save").onclick = () => leaveTask(true);
  $("#btn-leave-drop").onclick = () => leaveTask(false);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    [leaveModal, clearModal, pkModal].forEach(m => m.classList.add("hidden"));
    if (!privacySheet.classList.contains("hidden")) closePrivacy();
    if (!$("#ref-modal").classList.contains("hidden")) toggleRef(false);
    if (eyedrop) setEyedrop(false);
  });
  $("#btn-start-draw").onclick = () => startDrawing();
  async function startDrawing() {
    prepareCanvas(state.quest);          // 先定画布：建 session 时要把它的尺寸和引擎报上去
    const intent = { emotion: state.emotion || "", text: $("#intent-text").value.trim() };   // 心情不是必选
    const pid = $("#participant").value.trim();
    if (pid && pid !== savedPid()) setPid(pid);
    const body = {
      quest_id: state.quest.id, intent,
      participant: { anon_id: state.anonId, participant_id: savedPid(), account_id: accountId(),
                     label: "", buddy_name: state.buddyName, age: (state.account || {}).age ?? null },
      condition: state.condition, device: deviceInfo(), canvas: canvasGeom(),
      // 首访任务库：这张地图是按年龄路由的——年龄、年龄从哪来、年龄段；从首访地图上进来的 M 族题也带（bank 为空），
      // 服务端预算下一次决策时靠它知道下一张地图还是首访模式。老地图 / 研究模式这里是空的。
      // 课堂任务：带上是哪个班的（哪节课、练习还是作业服务端按任务自己认）
      routing: isClassTask(state.quest) ? { classroom: { class_code: (state.classroom || {}).class_code || "" } } : state.bank ? { ...(state.bank || {}), first_visit: true, bank: isBank(state.quest) ? state.quest.bank : "" } : {},
      // 这道题怎么来的 + 服务端影子决策的 id（有就带；没网就标 offline，服务端记成 client_offline）
      selection: Object.assign({}, state.choice || {}, state.decision && state.decision.entrypoint === ((state.choice || {}).entrypoint || "map")
        ? { decision_id: state.decision.decision_id, offer_id: state.decision.offer_id, client_offered: state.decision.client_offered,
            authority: state.decision.authority || "client" } : { authority: "client" },
        { offline: !navigator.onLine }),
      study: state.study ? { active: !!state.study.active, study_id: state.study.study_id, group: state.study.group || "",
        order_index: state.seqIdx, sequence_id: (state.study.sequence || []).join(">") } : {},
    };
    // 联网就照旧：服务端当场发 id、冻条件。连不上就花一张**预领的票**——
    // 那张票上的 id 和条件也是服务端定的，只是定得早一点。设备从不自己编 id。
    let r = null, ticket = null;
    try {
      r = await api(`${API}/sessions`, { method: "POST", body: JSON.stringify(body) });
    } catch (e) {
      ticket = await ArtLog.takeTicket(state.quest.id).catch(() => null);
      if (!ticket) {
        alert("当前无法联网。\n画作还在，联网后可以再次提交。");
        return;
      }
      body.session_id = ticket.session_id;
      await ArtLog.defer("create", ticket.session_id, body);
      r = { session_id: ticket.session_id, session: { condition: ticket.condition || {} }, personalization: {} };
    }
    state.sessionId = r.session_id; state.phase = "before"; state.before = null; state.revised = null;
    state.feedback = null; state.offlineSession = !!ticket;
    renderHistory(r.personalization);
    state.condition = { ...state.condition, ...(r.session.condition || {}) };  // the server froze it; mirror it back
    resetCanvas(); proStart(); state.startedAt = Date.now();
    strokeCount = 0; state.lastActivity = 0; state.idle = false;
    applyTool("pencil");                 // 上一张用橡皮收的尾，不该带进下一张
    // 起手色：不是黑。每个任务按 id 定一个（同一任务永远同一色，任务之间不同），孩子随时能换。
    // 走 setColor 是为了让它进 COLOR_CHANGE 流（source=task_default），分析时看得出是默认还是他选的。
    setColor(defaultColorFor(state.quest.id), null, "task_default");
    resetView(null); applyCondition(); syncName();   // a fresh canvas starts at 100 %, pen in hand
    await ArtLog.start(state.sessionId);
    applyTask(state.quest);
    $("#draw-quest-card").innerHTML = `<div class="type">${state.quest.type}</div><h3>${state.quest.title}</h3><p>${state.quest.prompt}</p>`;
    $("#draw-quest-card").classList.toggle("bank", isBank(state.quest));   // 首访：题面常显、不夹行
    paintHints(state.quest);
    assistReset(intent);
    // 不承诺走不到的站：条件里没有 AI 反馈时，这颗按钮后面根本没有「支招」那一步。
    // 「画好了」什么都不许诺，两臂用同一句；有没有反馈是后面那一屏的事。
    $("#btn-submit").innerHTML = "画好了" + icon("arrowRight", 18);
    state.buddyTick = 0; updateBuddy();
    startTimers(); show("draw");
    // the canvas has a real size only once the view is visible
    logEvent(EV.CANVAS_GEOMETRY, canvasGeom());
  }

  /** 首访任务库的「要做到」+ 按需提示：提示是预先固定的过程支持，点一次露一条，每次记 HINT_SHOW（hint_id / 第几次）。
   *  看过提示不等于没独立思考——所以这里只记事实。M 族没有这些，卡上什么都不加。 */
  function paintHints(q) {
    const card = $("#draw-quest-card"); if (!card || !isBank(q)) return;
    if (q.requirements) card.insertAdjacentHTML("beforeend", `<p class="req"><span class="req-k">要做到</span>${q.requirements}</p>`);
    // 提示（H1/H2）不显示给孩子（用户 2026-10-12：那是分析时的踩点参考，不是题目里显示的）。
    // 它们仍在快照里；HINT_SHOW 事件留在词表里，现在没人发。
  }
  /** 整张画布还是白的？每隔 4 个像素抽一个看，1024×704 也就几万次比较。 */
  function canvasIsBlank() {
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < d.length; i += 16) if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) return false;
    return true;
  }
  // 空画布不保存（用户 2026-10-05）：不弹「仍要提交吗」，直接说一句，留在画画屏
  let noteTimer = 0;
  function submitNote() {
    const n = $("#submit-note"); if (!n) return;
    n.classList.remove("hidden"); clearTimeout(noteTimer);
    noteTimer = setTimeout(() => n.classList.add("hidden"), 2600);
  }
  const nothingDrawn = () => !visible.length || canvasIsBlank();
  /** 没网时的「画好了」：画存在设备上，网一回来发件箱自动交上去（服务器那头记成「无反馈、未修改」）。
   *  孩子当场听不到反馈——这是离线的代价，不假装有。 */
  async function submitOffline() {
    stopTimers();
    logEvent(EV.TASK_SUBMIT, { phase: "before", strokes: visible.length, offline: true });
    const image = canvas.toDataURL("image/png");
    await flushLog();                                       // 笔画先排进队列（现在发不出去，但顺序定了）
    const ok = await ArtLog.defer("submit", state.sessionId,
      { image, elapsed_ms: elapsed(), phase: "before", deferred: true });
    if (!ok) { alert("这台设备存不下离线的画（无痕模式？），连上网再交。"); startTimers(); return; }
    overlay("画存好了，连上网会自动交上去。");
    await new Promise(r => setTimeout(r, 2200));
    overlay(null);
    ArtLog.stop();
    state.sessionId = null; state.feedback = null; state.phase = "before";
    renderQuests(); show("quest");
  }
  $("#btn-submit").onclick = async () => {
    if (state.phase === "after") return submitAfter();
    if (nothingDrawn()) return submitNote();
    if (!navigator.onLine) return submitOffline();
    overlay("正在保存笔画…"); stopTimers();
    logEvent(EV.TASK_SUBMIT, { phase: state.phase, strokes: visible.length });
    const image = canvas.toDataURL("image/png");
    try {
      const pending = await flushLog();
      overlay(pro ? "正在保存这张画…" : "正在查看你的画…");      // 专业版不打分，没有「查看」这回事
      const r = await submitImage("before", { image, elapsed_ms: elapsed(), pending });
      state.before = { image, scores: r.scores };
      state.cheerPending = true;    // 保存成功了：下一屏的精灵播一次 happy
      if (!r.feedback) {
        // the frozen condition says this session carries no feedback, so there
        // is nothing to read and nothing to revise in response to
        const done = await api(`${API}/sessions/${state.sessionId}/finalize`,
          { method: "POST", body: JSON.stringify({ elapsed_ms: elapsed(), pending }) });
        overlay(null);
        return endSession(done.session, image, image, null);
      }
      $("#result-img").src = image; renderScores($("#scores"), r.scores, null);
      // 评分后端的那句摘要（「离线启发式评分：画面覆盖率 1%…」）是研究员看的，不是孩子看的——只在实验模式下露
      $("#score-summary").textContent = state.study ? (r.scores.summary || "") : "";
      paintOrCheer($("#fb-sprite"), "happy", "save_ok");
      // remember which feedback this is, so the revision can be attributed to it
      state.feedback = { id: r.feedback.feedback_id || "", text: r.feedback.text || "", shown_ms: elapsed() };
      $("#feedback-text").textContent = r.feedback.text;
      // 首访默认不开修改轮：只有「继续」，反馈照样给看
      $("#btn-revise").classList.toggle("hidden", revisionOff());
      if (revisionOff()) $("#btn-skip-revise").innerHTML = "继续" + icon("arrowRight", 17);
      show("result");
    } catch (e) { alert("提交失败：" + e.message); startTimers(); }
    overlay(null);
  };
  /** Leaving the feedback screen — how long it was read is a process signal. */
  function dismissFeedback(action) {
    const fb = state.feedback || {};
    if (!fb.id) return;
    logEvent(EV.FEEDBACK_DISMISS, { feedback_id: fb.id, action,
      read_ms: fb.shown_ms != null ? Math.round(elapsed() - fb.shown_ms) : null });
  }
  $("#btn-revise").onclick = () => {
    const fb = state.feedback || {};
    dismissFeedback("revise");
    state.phase = "after";
    // the link the feedback experiments need: this revision answers *that*
    // feedback, and the child sat with it this long before acting
    logEvent("REVISION_START", { feedback_id: fb.id || null,
      latency_ms: fb.shown_ms != null ? Math.round(elapsed() - fb.shown_ms) : null });
    assistShowFeedback(fb.text || "");
    // 同一颗钮、同一个位置，只换两个字。不加任何「改一小处就行」的说明——说明是彩点的窗里那段话的事
    $("#btn-submit").innerHTML = "改好了" + icon("arrowRight", 18); startTimers(); show("draw");
  };
  $("#btn-skip-revise").onclick = async () => {
    dismissFeedback("skip");
    overlay("正在保存…");
    const pending = await flushLog();
    const r = await api(`${API}/sessions/${state.sessionId}/finalize`, { method: "POST", body: JSON.stringify({ elapsed_ms: elapsed(), pending }) });
    endSession(r.session, state.before.image, state.before.image, null); overlay(null);
  };
  async function submitAfter() {
    if (canvasIsBlank()) return submitNote();      // 进化关把画全擦掉了也不收
    overlay("正在查看修改内容…"); stopTimers();
    const image = canvas.toDataURL("image/png");
    try {
      const pending = await flushLog();
      const r = await submitImage("after", { image, elapsed_ms: elapsed(), pending });
      state.cheerPending = true;
      endSession(r.session, state.before.image, image, r.comparison);
    } catch (e) { alert("提交失败：" + e.message); startTimers(); }
    overlay(null);
  }
  // ---------- self-report ----------
  const SURVEY = [
    { key: "difficulty", q: "这次画起来难吗？", lo: "很简单", hi: "很难" },
    { key: "confidence", q: "对这幅画满意吗？", lo: "还不太满意", hi: "挺满意" },
    { key: "enjoyment", q: "这次画画开心吗？", lo: "一般", hi: "很开心" },
  ];
  const answers = {};
  function renderSurvey() {
    SURVEY.forEach(i => delete answers[i.key]);
    // a closed set makes the answer comparable across tasks and children; the
    // text box stays beside it, because a list that fits nobody is worse
    state.hardestChoice = null;
    const chips = $("#survey-hardest-choices"); chips.innerHTML = "";
    const paintHard = () => chips.querySelectorAll("button").forEach(x =>
      x.classList.toggle("active", x.dataset.key === state.hardestChoice));
    (state.cfg.hardest_parts || []).forEach(opt => {
      if (opt.key === "other") {
        // 「其他」不是一颗钮，就是那格输入框：写了字 = 选了其他，清空 = 取消
        const inp = document.createElement("input");
        inp.type = "text"; inp.id = "survey-hardest"; inp.placeholder = opt.label + "…"; inp.autocomplete = "off";
        inp.oninput = () => { state.hardestChoice = inp.value.trim() ? "other" : (state.hardestChoice === "other" ? null : state.hardestChoice); paintHard(); };
        chips.appendChild(inp); return;
      }
      const b = document.createElement("button");
      b.textContent = opt.label; b.dataset.key = opt.key;
      b.onclick = () => {
        state.hardestChoice = state.hardestChoice === opt.key ? null : opt.key;
        if (state.hardestChoice !== "other") $("#survey-hardest").value = "";
        paintHard();
      };
      chips.appendChild(b);
    });
    paintOrCheer($("#survey-sprite"), "encourage", "save_ok");
    $("#survey").innerHTML = SURVEY.map(item => `<div class="sq" data-key="${item.key}">
      <div class="sq-q">${item.q}</div>
      <div class="sq-scale"><span class="sq-end">${item.lo}</span>${[1, 2, 3, 4, 5].map(v => `<button data-v="${v}">${v}</button>`).join("")}<span class="sq-end">${item.hi}</span></div></div>`).join("");
    $("#survey").querySelectorAll(".sq").forEach(row => row.querySelectorAll("button").forEach(b => b.onclick = () => {
      answers[row.dataset.key] = +b.dataset.v;
      row.querySelectorAll("button").forEach(x => x.classList.toggle("active", x === b));
    }));
  }
  // 首访任务库的完成后三题（first_visit_common_v1）：喜欢程度、感觉难度、题目自己的反思——每一题都可以不答，
  // 没答的记进 skipped，不补成 0；「哪里最难」那格不出现。
  const SURVEY_BANK = [
    { key: "enjoyment", q: "喜欢这次画画吗？", lo: "不喜欢", hi: "很喜欢" },
    { key: "difficulty", q: "这次画起来难吗？", lo: "很简单", hi: "很难" },
  ];
  function renderBankSurvey() {
    SURVEY.forEach(i => delete answers[i.key]);
    state.hardestChoice = null;
    paintOrCheer($("#survey-sprite"), "encourage", "save_ok");
    const q = state.quest || {};
    $("#survey").innerHTML = SURVEY_BANK.map(item => `<div class="sq" data-key="${item.key}">
      <div class="sq-q">${item.q}</div>
      <div class="sq-scale"><span class="sq-end">${item.lo}</span>${[1, 2, 3, 4, 5].map(v => `<button data-v="${v}">${v}</button>`).join("")}<span class="sq-end">${item.hi}</span></div></div>`).join("")
      + (q.reflection ? `<div class="sq sq-reflect"><div class="sq-q">${q.reflection}</div><textarea id="survey-reflection" rows="2" placeholder="可以不写"></textarea></div>` : "");
    $("#survey").querySelectorAll(".sq[data-key]").forEach(row => row.querySelectorAll("button").forEach(b => b.onclick = () => {
      answers[row.dataset.key] = +b.dataset.v;
      row.querySelectorAll("button").forEach(x => x.classList.toggle("active", x === b));
    }));
  }
  async function sendSurvey(skip) {
    let body;
    if (isBank(state.quest)) {
      const refl = ($("#survey-reflection") || {}).value || "";
      const skipped = SURVEY_BANK.filter(i => skip || answers[i.key] == null).map(i => i.key);
      if (skip || !refl.trim()) skipped.push("reflection");
      body = { instrument: (state.quest.post_config || "first_visit_common_v1"), skipped, t_ms: elapsed() };
      if (!skip) { SURVEY_BANK.forEach(i => { if (answers[i.key] != null) body[i.key] = answers[i.key]; }); body.reflection = refl.trim(); }
    } else {
      body = skip ? { t_ms: elapsed() } : { ...answers,
        hardest_part_choice: state.hardestChoice || null,
        hardest_part: $("#survey-hardest").value.trim(), t_ms: elapsed() };
    }
    try { await api(`${API}/sessions/${state.sessionId}/questionnaire`, { method: "POST", body: JSON.stringify(body) }); }
    catch (e) { console.warn("questionnaire failed", e); }
    const f = state.pendingFinal; if (f) showFinal(f.session, f.beforeImg, f.afterImg, f.comparison);
  }
  $("#btn-survey-submit").onclick = () => sendSurvey(false);
  $("#btn-survey-skip").onclick = () => sendSurvey(true);

  /** Close out a session: push the local queue, then self-report (if the
   *  condition asks for it) before the final screen. */
  async function endSession(session, beforeImg, afterImg, comparison) {
    stopTimers();
    const pending = await flushLog();
    if (pending) console.warn(`${pending} 条记录尚未上传，已保留在本地队列`);
    state.pendingFinal = { session, beforeImg, afterImg, comparison };
    state.revised = session.revised;   // the trail must show ✨进化关 correctly on the survey too
    document.querySelector("#view-survey .sq-hard")?.classList.toggle("hidden", isBank(state.quest));
    if (isBank(state.quest)) { renderBankSurvey(); show("survey"); return; }   // 首访：三题各可跳过，简单版也问（有「跳过」）
    // 专业版：没有打分和反馈那一步，交完到这张自评（三题，都可以不答，「跳过」在旁边）
    const proDone = ((session.canvas || {}).edition || "") === "pro";
    if (proDone || (state.condition.questionnaire && !isSimple())) { renderSurvey(); show("survey"); return; }
    showFinal(session, beforeImg, afterImg, comparison);
  }

  function showFinal(session, beforeImg, afterImg, comparison) {
    state.revised = session.revised;
    $("#final-before").src = beforeImg; $("#final-after").src = afterImg;
    // no revision happened, so "before / after" would be the same image twice
    const noRevision = (state.condition && state.condition.feedback_source !== "ai") || revisionOff();
    $("#final-before").closest("figure").classList.toggle("hidden", noRevision);
    document.querySelector("#view-final .compare")?.classList.toggle("single", noRevision);
    const cap = $("#final-after").nextElementSibling;
    if (cap) cap.textContent = noRevision ? "你的作品" : "修改后";
    paintOrCheer($("#cmp-sprite"), session.revised ? "encourage" : "normal", "save_ok");
    // In a no-feedback condition the child is shown their work and their
    // badges, but no evaluation: assessment keeps running server-side, it just
    // stops being an intervention this session.
    const quiet = state.condition.feedback_source !== "ai";
    $("#comparison-text").textContent = (quiet || revisionOff())
      ? "画好了，作品已保存。"
      : (comparison ? comparison.text : "下次在进化关改一处，就能获得「进化大师」。");
    // 「这一关练的是」那张卡不再放在结算页：能力图上练的那几项本来就是橙色高亮的，
    // 再摆一张卡说一遍是重复。（伙伴那页的成长面板照旧用它。）
    renderBadges(session);
    if (earnedNow(session).length) native("haptic", { style: "success" });   // 章亮了，手里也知道
    reportBadges(session).then(() => renderBadges(session));   // rarity needs this session counted
    // 「存进相册」只在 app 里有：浏览器里长按图片就能存，按钮是多的。
    // 一颗钮只做一件事：直接存进相册，不弹系统分享面板——那张面板上一排陌生的图标，
    // 八到十四岁的孩子不知道该点哪个。存好了钮自己变成「存好了」，存不上说一句人话。
    const sv = $("#btn-save");
    if (sv) {
      sv.classList.toggle("hidden", !NATIVE);
      sv.disabled = false;
      sv.innerHTML = `${icon("download", 17)}存进相册`;
      sv.onclick = () => { sv.disabled = true; sv.textContent = "正在保存…"; native("save", { image: afterImg }); };
    }
    renderPeers(session);
    renderInvite(session);
    // What the child is shown of their own growth is its own condition, separate
    // from whether this artwork got feedback: a no-intervention arm can still
    // let a child see their cumulative practice without being told about *this*
    // drawing.
    // 没打分的（专业版、scoring off 的组）没有分可摆：整块不出现，不画一张空的图
    const hasScores = Object.keys(((session.after || {}).scores || {}).dims || {}).length > 0;
    const showScores = hasScores && (state.condition.growth_display || "full") === "full";
    const scores = $("#final-scores");
    scores.classList.toggle("hidden", !showScores);
    if (showScores) renderScores(scores, session.after.scores, session.before.scores);
    // 这一行是给研究员看的，不是给孩子看的：session id、事件条数、盘上的路径。
    // 和「我的」页那批把手同一个道理——实验模式下才露出来。
    const fm = $("#final-meta");
    // 被试也看得见这一屏：不给看成长的组（growth_display none）连这一行也不摆，要看就在网址上加 ?debug=1
    const showMeta = !!state.study && ((state.condition.growth_display || "full") !== "none" || params.get("debug") === "1");
    fm.classList.toggle("hidden", !showMeta);
    if (showMeta) fm.textContent = `Session ${session.session_id} · 过程截图 ${session.snapshots.length} 张`
      + ` · 事件 ${session.events.length} 条 · 数据目录 data/sessions/${session.session_id}/`;
    if (isClassTask(state.quest)) classMarkDone(state.quest.id);     // 课堂页上这道题标成「画过了」
    $("#btn-again").textContent = isClassTask(state.quest) && (state.classroom || {}).from !== "map" ? "回到课堂" : "再画一幅";
    show("final");
  }

  // ===== 精灵的邀请：上大家的画廊 =====
  // 服务器在结束时按最终作品的平均分决定要不要邀请（featured.state=pending, by=buddy/…）。
  // 这里只负责把话说出来、把孩子的答复送回去。分数不出现在任何一句话里。
  const myDisplayName = () => (state.account || {}).name || savedPid() || (LANG === "en" ? "Me" : "我");
  function renderInvite(session) {
    const box = $("#invite-card"); if (!box) return;
    const fe = session.featured || {};
    const show = fe.state === "pending" && (fe.by || "").startsWith("buddy/");
    box.classList.toggle("hidden", !show);
    if (!show) return;
    const title = (state.quests.find(q => q.id === session.quest_id) || state.classQuests[session.quest_id] || {}).title || (session.task || {}).title || session.quest_id;
    paintBuddy($("#invite-sprite"), "encourage", buddyColor(), "fig");
    $("#invite-text").textContent = `你画得好棒！${buddyName()}想把你推荐到展览馆里。`;
    $("#invite-work").textContent = `${myDisplayName()} · 《${title}》`;
    $("#invite-hint").classList.remove("hidden");
    const acts = $("#invite-actions"); acts.classList.remove("hidden");
    const answer = async (accept) => {
      acts.classList.add("hidden"); $("#invite-hint").classList.add("hidden");
      try {
        await api(`${API}/sessions/${session.session_id}/featured?${whoQuery()}`,
          { method: "POST", body: JSON.stringify({ accept }) });
        $("#invite-work").textContent = accept ? "已经放到大家的画廊了。不想展示了，随时可以在画廊里撤下来。" : "好，先不放。";
      } catch (e) {
        $("#invite-work").textContent = "刚才没送出去，下次打开再问你。";
      }
    };
    $("#btn-invite-yes").onclick = () => answer(true);
    $("#btn-invite-no").onclick = () => answer(false);
  }

  // ===== 过程徽章（只奖励过程，不奖励分数）=====
  const dimScore = (s, k) => ((s.after || s.before || {}).scores?.dims?.[k]?.score) ?? 0;
  const drawMs = (s) => (s.after?.elapsed_ms || s.before?.elapsed_ms || 0);
  // Mirrors artquest/events.canonical(): a session recorded under the old
  // vocabulary must still light the same badges.
  const EV_ALIAS = { STROKE: "STROKE_END", IDLE_START: "PAUSE_START",
                     IDLE_END: "PAUSE_END", FEEDBACK_SHOWN: "FEEDBACK_SHOW" };
  const evType = (e) => EV_ALIAS[e.type] || e.type;
  const distinctIn = (s, types, field) => new Set((s.events || [])
    .filter(e => types.indexOf(evType(e)) >= 0)
    .map(e => (e.payload || e.detail || {})[field]).filter(Boolean)).size;
  // Badges read the process log, never the artwork's quality. "You zoomed in to
  // work on a detail" is something the child did; "your drawing is good" is a
  // verdict, and this app does not hand children verdicts.
  const WARM = ["#e63946", "#f4a261", "#ffd166", "#f28cb1", "#8d5524"];
  const COOL = ["#2a9d8f", "#4caf50", "#1d6fe0", "#7b4fd6"];
  const evOf = (s, types) => (s.events || []).filter(e => types.indexOf(evType(e)) >= 0);
  const payloads = (s, types, field) => evOf(s, types)
    .map(e => (e.payload || e.detail || {})[field]).filter(v => v !== undefined && v !== null);
  const colorsUsed = (s) => new Set(payloads(s, ["COLOR_CHANGE", "STROKE_START", "STROKE_END"], "color"));
  const toolsUsed = (s) => new Set(payloads(s, ["BRUSH_CHANGE", "STROKE_START", "STROKE_END", "ERASE"], "tool"));
  const nStrokes = (s) => (s.counts || {}).strokes || 0;   // `strokeCount` is the live counter
  const pauses = (s) => payloads(s, ["PAUSE_END"], "duration_ms").map(Number);
  const longestPause = (s) => Math.max(0, ...pauses(s));
  const zoomMax = (s) => Math.max(1, ...payloads(s, ["ZOOM"], "to").map(Number));
  const refMs = (s) => payloads(s, ["REFERENCE_CLOSE"], "view_duration_ms")
    .map(Number).reduce((a, b) => a + b, 0);
  const hasWarmAndCool = (s) => {
    const c = colorsUsed(s);
    return WARM.some(x => c.has(x)) && COOL.some(x => c.has(x));
  };
  const sizesUsed = (s) => payloads(s, ["SIZE_CHANGE", "STROKE_START", "STROKE_END"], "size").map(Number);
  const firstStrokeMs = (s) => {
    const t = evOf(s, ["STROKE_START"]).map(e => Number(e.t_ms) || 0);
    return t.length ? Math.min(...t) : 0;
  };
  const maxStrokePoints = (s) => Math.max(0, ...payloads(s, ["STROKE_END", "ERASE"], "n").map(Number));
  const doneRows = () => (state.allSessions || []).filter(r => r.status === "done");
  const activeDays = () => new Set(doneRows().map(r => (r.created_at || "").slice(0, 10)).filter(Boolean)).size;
  const deepestFamily = () => {
    const c = {};
    doneRows().forEach(r => { const f = familyOf(r.task_id); if (f) c[f] = (c[f] || 0) + 1; });
    return Math.max(0, ...Object.values(c));
  };
  const familyOf = (taskId) => (state.quests.find(q => q.id === taskId) || {}).family || "";

  // -- 后来那批「奇遇」徽章要的信号 --------------------------------------
  // 阈值类的条件（5 种颜色、30 笔）能点亮，但点亮的时候没人惊讶。
  // 下面这些看的是画法的**形状**（只用黑白、擦得比画得多、全是小点）
  // 和**时机**（半夜画的、同一关又来一次），点亮的那一下才像被发现。
  const hourOf = (s) => {
    const t = new Date(s.created_at || (s.times || {}).created_at || Date.now());
    return isNaN(t) ? -1 : t.getHours();          // 本地时间：孩子经历的那个「几点」
  };
  const isGrey = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
    if (!m) return false;
    const n = parseInt(m[1], 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    return Math.max(r, g, b) - Math.min(r, g, b) <= 18;   // 三分量挨得很近 = 灰阶
  };
  const strokeSizes = (s) => payloads(s, ["STROKE_END"], "size").map(Number).filter(n => n > 0);
  const strokePoints = (s) => payloads(s, ["STROKE_END"], "n").map(Number).filter(n => n > 0);
  const strokeTimes = (s) => evOf(s, ["STROKE_END"]).map(e => Number(e.t_ms) || 0);
  const zoomMin = (s) => Math.min(1, ...payloads(s, ["ZOOM"], "to").map(Number));
  const paletteHits = (s) => [...colorsUsed(s)].filter(c => PALETTE.includes(c)).length;
  const dayOf = (iso) => (iso || "").slice(0, 10);
  const doneDays = () => [...new Set(doneRows().map(r => dayOf(r.created_at)).filter(Boolean))].sort();
  const backToBackDays = () => {
    const d = doneDays();
    return d.some((x, i) => i > 0 && (new Date(x) - new Date(d[i - 1])) === 86400000);
  };
  const twoInOneDay = () => {
    const c = {};
    doneRows().forEach(r => { const k = dayOf(r.created_at); if (k) c[k] = (c[k] || 0) + 1; });
    return Math.max(0, ...Object.values(c)) >= 2;
  };
  const timesAtTask = (taskId) => doneRows().filter(r => (r.task_id || r.quest_id) === taskId).length;
  const onTheWall = () => doneRows().some(r => (r.featured || {}).state === "accepted");

  const ALL_BADGES = [
    // -- 开始 --
    // 第一枚徽章，一打开就有。它**不读任何东西**——不读过程也不读质量，
    // 只是一句「你来了」。所以它不会变成对孩子的判决，而墙上从第一天起
    // 就有东西可看：空墙加上一句「画一幅试试」，读起来像还没及格。
    // 说明写的是事实（你和彩点认识了），不是夸奖。
    { g: "开始", icon: "sprout", name: "加入家庭", desc: "你和彩点认识了",
      welcome: true, earned: () => true },
    // -- 颜色与工具 --
    { g: "色彩与工具", icon: "palette", name: "缤纷调色", desc: "使用了 5 种以上颜色",
      earned: s => colorsUsed(s).size >= 5 },
    { g: "色彩与工具", icon: "contrast", name: "冷暖并用", desc: "同时使用了暖色和冷色",
      earned: s => hasWarmAndCool(s) },
    { g: "色彩与工具", icon: "brush", name: "工具全能", desc: "使用了 3 种以上工具",
      earned: s => toolsUsed(s).size >= 3 },
    { g: "色彩与工具", icon: "pencil", name: "一支到底", desc: "只用一种工具完成作品，画了 30 笔以上",
      earned: s => toolsUsed(s).size === 1 && nStrokes(s) >= 30 },
    // -- 过程与节奏 --
    { g: "过程与节奏", icon: "clock", name: "专注之心", desc: "画了 5 分钟以上",
      earned: s => drawMs(s) >= 300000 },
    { g: "过程与节奏", icon: "think", name: "深思熟虑", desc: "停顿 30 秒以上后继续画",
      earned: s => longestPause(s) >= 30000 && nStrokes(s) >= 5 },
    { g: "过程与节奏", icon: "bolt", name: "一气呵成", desc: "连续画了 20 笔以上，中间几乎没有停顿",
      earned: s => nStrokes(s) >= 20 && longestPause(s) < 10000 },
    { g: "过程与节奏", icon: "loop", name: "反复打磨", desc: "撤销 5 次以上后继续画",
      earned: s => evOf(s, ["UNDO"]).length >= 5 && nStrokes(s) >= 10 },
    { g: "过程与节奏", icon: "trash", name: "推倒重来", desc: "清空画布后，重新完成了作品",
      earned: s => evOf(s, ["CLEAR"]).length >= 1 && nStrokes(s) >= 10 },
    // -- 观察与细节 --
    { g: "观察与细节", icon: "search", name: "细节猎人", desc: "放大到 3 倍以上后作画",
      earned: s => zoomMax(s) >= 3 },
    { g: "观察与细节", icon: "map", name: "大局观", desc: "来回放大、缩小 5 次以上",
      earned: s => evOf(s, ["ZOOM", "PAN"]).length >= 5 },
    { g: "观察与细节", icon: "eye", name: "对照高手", desc: "查看参考图 3 次以上",
      earned: s => evOf(s, ["REFERENCE_OPEN"]).length >= 3, needs: "reference" },
    { g: "观察与细节", icon: "hourglass", name: "看得仔细", desc: "查看参考图累计 30 秒以上",
      earned: s => refMs(s) >= 30000, needs: "reference" },
    // -- 探索与坚持（跨作品）--
    { g: "探索与坚持", icon: "compass", name: "探险家", desc: "体验了 3 个不同的主题",
      earned: () => new Set(doneRows().map(r => familyOf(r.task_id)).filter(Boolean)).size >= 3 },
    { g: "探索与坚持", icon: "books", name: "小有收藏", desc: "完成了 5 幅作品",
      earned: () => doneRows().length >= 5 },
    { g: "探索与坚持", icon: "medal", name: "走遍全图", desc: "每个主题都完成过一次",
      earned: () => {
        const fams = new Set((state.families || []).map(f => f.id));
        const done = new Set(doneRows().map(r => familyOf(r.task_id)).filter(Boolean));
        return fams.size > 0 && [...fams].every(f => done.has(f));
      } },
    { g: "探索与坚持", icon: "sparkle", name: "进化大师", desc: "完成进化关，修改了自己的作品",
      earned: s => s.revised === true, evo: true },
    // -- 后加的一批：没点亮的不展示，所以多一些才有得发现 --
    { g: "色彩与工具", icon: "marker", name: "单色也精彩", desc: "只用一种颜色完成作品，画了 20 笔以上",
      earned: s => colorsUsed(s).size === 1 && nStrokes(s) >= 20 },
    { g: "色彩与工具", icon: "drops", name: "彩虹收集者", desc: "一幅画中使用了 8 种以上颜色",
      earned: s => colorsUsed(s).size >= 8 },
    { g: "色彩与工具", icon: "sliders", name: "粗细都试", desc: "用过的最粗和最细的笔，粗细相差 20 以上",
      earned: s => { const z = sizesUsed(s); return z.length > 1 && Math.max(...z) - Math.min(...z) >= 20; } },
    { g: "过程与节奏", icon: "pause", name: "想好再落笔", desc: "开始后等了 15 秒以上才画第一笔",
      earned: s => firstStrokeMs(s) >= 15000 && nStrokes(s) >= 3 },
    { g: "过程与节奏", icon: "hourglass", name: "慢慢来", desc: "在同一幅画上花了 10 分钟以上",
      earned: s => drawMs(s) >= 600000 },
    { g: "过程与节奏", icon: "wave", name: "长长的一笔", desc: "一笔画了很长，中间没有抬手",
      earned: s => maxStrokePoints(s) >= 300 },
    { g: "过程与节奏", icon: "dense", name: "画得很满", desc: "一幅画中画了 60 笔以上",
      earned: s => nStrokes(s) >= 60 },
    { g: "观察与细节", icon: "swap", name: "来回对照", desc: "在参考图和画布之间来回查看 6 次以上",
      earned: s => evOf(s, ["REFERENCE_FOCUS", "CANVAS_FOCUS"]).length >= 6, needs: "reference" },
    { g: "观察与细节", icon: "route", name: "走遍画布", desc: "移动画布 8 次以上",
      earned: s => evOf(s, ["PAN"]).length >= 8 },
    { g: "探索与坚持", icon: "calendar", name: "常来的人", desc: "在 3 个不同的日子画过画",
      earned: () => activeDays() >= 3 },
    { g: "探索与坚持", icon: "books", name: "十幅收藏", desc: "完成了 10 幅作品",
      earned: () => doneRows().length >= 10 },
    { g: "探索与坚持", icon: "layers", name: "专攻一门", desc: "在同一个主题下完成了 3 次以上",
      earned: () => deepestFamily() >= 3 },

    // ================= 奇遇 =================
    // 这一组的条件都不是「做够多少」，而是「做了件特别的事」。
    // 它们不写在任何地方，只能自己撞上——所以墙上那张「?」卡说的是实话。
    // 白卷的彩蛋：一笔没画也交了，那就只给这一枚，别的都不给（见 earnedNow）。
    { g: "奇遇", icon: "image", name: "一片空白", desc: "提交了一张空白画布",
      earned: s => nStrokes(s) === 0, blank: true },
    { g: "奇遇", icon: "moon", name: "夜猫子", desc: "晚上九点后画过画",
      earned: s => { const h = hourOf(s); return h >= 21 || (h >= 0 && h < 4); } },
    { g: "奇遇", icon: "sun", name: "早起的鸟", desc: "太阳刚升起时就开始画画",
      earned: s => { const h = hourOf(s); return h >= 4 && h < 7; } },
    { g: "奇遇", icon: "contrast", name: "黑白世界", desc: "整幅画只用了黑、白、灰",
      earned: s => { const c = [...colorsUsed(s)]; return c.length > 0 && nStrokes(s) >= 12 && c.every(isGrey); } },
    { g: "奇遇", icon: "rainbow", name: "把调色板搬空", desc: "使用了调色板中的 10 种以上颜色",
      earned: s => paletteHits(s) >= 10 },
    { g: "奇遇", icon: "eraser", name: "橡皮朋友", desc: "擦除次数比保留下来的笔画还多",
      earned: s => { const e = evOf(s, ["ERASE"]).length; return e >= 8 && e > nStrokes(s); } },
    { g: "奇遇", icon: "ghost", name: "幽灵画家", desc: "清空两次画布后，仍然完成了作品",
      earned: s => evOf(s, ["CLEAR"]).length >= 2 && nStrokes(s) >= 8 },
    { g: "奇遇", icon: "wave", name: "一笔到底", desc: "整幅画只有几笔，每一笔都很长",
      earned: s => { const n = nStrokes(s); const pts = strokePoints(s);
        return n > 0 && n <= 3 && Math.min(...pts) >= 150; } },
    { g: "奇遇", icon: "dense", name: "点点点", desc: "画了 30 笔以上，每一笔都是小点",
      earned: s => { const pts = strokePoints(s);
        return pts.length >= 30 && Math.max(...pts) <= 12; } },
    { g: "奇遇", icon: "feather", name: "越画越轻", desc: "用的笔越来越细",
      earned: s => { const z = strokeSizes(s);
        if (z.length < 10) return false;
        const head = z.slice(0, 5), tail = z.slice(-5);
        return Math.max(...tail) < Math.min(...head); } },
    { g: "奇遇", icon: "fire", name: "最后冲刺", desc: "最后十笔连续画完",
      earned: s => { const t = strokeTimes(s);
        return t.length >= 15 && (t[t.length - 1] - t[t.length - 10]) <= 30000; } },
    { g: "奇遇", icon: "target", name: "贴着画布看", desc: "在 6 倍放大下作画",
      earned: s => zoomMax(s) >= 6 },
    { g: "奇遇", icon: "compass", name: "退后一步", desc: "缩小到能看到整幅画后，继续作画",
      earned: s => zoomMin(s) <= 0.8 && nStrokes(s) >= 10 },
    { g: "奇遇", icon: "loop", name: "故地重游", desc: "同一个任务又画了一次",
      earned: s => timesAtTask(s.quest_id) >= 2 },
    { g: "奇遇", icon: "gift", name: "一天两张", desc: "同一天完成了两幅作品",
      earned: () => twoInOneDay() },
    { g: "奇遇", icon: "fire", name: "连着两天", desc: "连续两天都画了画",
      earned: () => backToBackDays() },
    { g: "奇遇", icon: "heart", name: "起了名字", desc: "给彩点起了一个名字",
      earned: () => !!state.buddyName },
    { g: "奇遇", icon: "key", name: "有名字的人", desc: "注册了账号",
      earned: () => !!(state.account && state.account.account_id) },
    { g: "奇遇", icon: "people", name: "两处都画过", desc: "在两台设备上画过画",
      earned: () => !!(state.account && (state.account.devices || 0) >= 2) },
    { g: "奇遇", icon: "pin", name: "挂上了墙", desc: "有一幅作品在大家的画廊展出",
      earned: () => onTheWall() },
    { g: "奇遇", icon: "crown", name: "满墙的画", desc: "画廊里已有 20 幅作品",
      earned: () => doneRows().length >= 20 },
  ];
  // 每组一个颜色，徽章不再是一片一样的黄
  const BADGE_COLORS = { "色彩与工具": "#f79433", "过程与节奏": "#4db8ef",
                         "观察与细节": "#6cc24a", "探索与坚持": "#b98cf0",
                         "奇遇": "#f2706e", "开始": "#f5c243" };
  // 规则集变了就换版本号：旧 session 上报的那批仍按旧规则算，
  // 已经拿到手的徽章不会因为后来加了新规则而被收回去。
  const BADGE_RULES_VERSION = "badges/3";   // 3：白卷什么都不点亮；结算页只报这次新点亮的

  /** Tell the server what this session lit, so rarity can be counted.
   *  Stored with the rule-set version: tightening a rule later must not take a
   *  badge off a child who already had it. */
  /** 这一局点亮了哪些：白卷一枚都不给——「夜猫子」「起了名字」这类看状态不看画的章，
   *  不该被一张空画布领走。 */
  function earnedNow(session) {
    const pool = badgePool(session);
    if (!nStrokes(session)) return pool.filter(b => b.blank);      // 白卷只有那一枚彩蛋
    return pool.filter(b => !b.blank && (() => { try { return !!b.earned(session); } catch (e) { return false; } })());
  }
  /** 这一局之前就已经亮着的：别的 session 上报过的名单。结算页只报**新**点亮的，
   *  不然「常来的人」「有名字的人」这些跨作品的章每一局都会再报一遍。 */
  /** 这枚章以前亮过几次（别的 session 上报过的次数）。 */
  let curSessionId = null;
  function timesLit(name) {
    return (state.allSessions || []).filter(r => r.session_id !== curSessionId)
      .filter(r => ((r.badges || {}).earned || []).includes(name)).length;
  }
  function litBefore(session) {
    curSessionId = session.session_id;
    const lit = new Set();
    (state.allSessions || []).filter(r => r.session_id !== session.session_id)
      .forEach(r => ((r.badges || {}).earned || []).forEach(n => lit.add(n)));
    return lit;
  }
  async function reportBadges(session) {
    const pool = badgePool(session);
    const earned = earnedNow(session);
    try {
      await api(`${API}/sessions/${session.session_id}/badges`, { method: "POST", body: JSON.stringify({
        earned: earned.map(b => b.name), offered: pool.map(b => b.name),
        version: BADGE_RULES_VERSION }) });
      state.rarity = await api(`${API}/achievements`);
    } catch (e) { /* a badge is not worth failing a session over */ }
  }

  /** The server-wide wall: work a teacher chose to show, across every task.
   *  Curation is the only form of "best" this app has, because it is a human
   *  decision with a name attached — a classroom wall, not a ranking function.
   *  Still consent-gated, and only on the home screen when the condition says
   *  `always`; under `after_submit` seeing other work before drawing would
   *  steer what the child draws and void the task condition. */
  async function renderWall() {
    const el = $("#wall-wrap");
    if ((state.condition.gallery_display || "none") !== "always") { el.classList.add("hidden"); return; }
    let data;
    try { data = await api(`${API}/gallery/featured?k=8`); } catch (e) { el.classList.add("hidden"); return; }
    const cards = (data && data.examples) || [];
    // 空墙也说一句。这面墙需要两个人点头（老师挑 + 本人答应），
    // 整块消失会让人以为功能坏了，而它只是还没有人挑过。
    el.classList.remove("hidden");
    $("#wall-empty").classList.toggle("hidden", !!cards.length);
    $("#wall-count").textContent = cards.length ? `${cards.length} 张` : "";
    const mine = new Set((state.allSessions || []).map(r => r.session_id));
    $("#wall-grid").innerHTML = cards.map(c => {
      const a = c.approach || {};
      const title = c.title || (state.quests.find(q => q.id === c.task_id) || {}).title || c.task_id;
      const by = c.featured_by || "";
      const pin = by.startsWith("buddy/") ? "精灵推荐" : c.curated ? "今日展出" : "老师精选";
      // 谁的画谁才能撤：按钮只出现在自己的作品上，服务器那头也只认本人
      const unpin = mine.has(c.session_id)
        ? `<button class="ghost peer-unpin" data-unpin="${c.session_id}">${icon("pin", 12)}不展示了</button>` : "";
      return `<figure class="peer">
        <div class="peer-shot"><img src="${fileUrl(c.image)}" alt="已分享的作品" loading="lazy"></div>
        <figcaption>
          <b>${escapeHtml(title)}</b>
          <span class="peer-by">${escapeHtml(c.name || "小画家")}</span>
          <div class="peer-chips"><span>${a.strokes} 笔</span><span>${a.colors || 1} 种颜色</span>
            <span>${a.minutes} 分钟</span>${a.zoomed ? "<span>查看时放大过</span>" : ""}</div>
          ${c.why && !by.startsWith("buddy/") ? `<p class="peer-why">${escapeHtml(c.why)}</p>` : ""}
          <div class="p-pin">${icon("pin", 13)}${pin}</div>${unpin}
        </figcaption></figure>`;
    }).join("");
    $("#wall-grid").querySelectorAll("[data-unpin]").forEach(b => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          await api(`${API}/sessions/${b.dataset.unpin}/featured?${whoQuery()}`,
            { method: "POST", body: JSON.stringify({ accept: false }) });
        } catch (e) { b.disabled = false; return; }
        await loadCollection();          // 自己画廊里那颗「已在大家的画廊展出」的钮也要跟着变
        renderWall();
      };
    });
  }

  /** Other people's *approaches* to the same task — chosen for how much they
   *  differ from this child's, never for being better. Only after they have
   *  submitted their own, so it cannot steer what they drew, and only where
   *  the frozen condition allows it. */
  async function renderPeers(session) {
    const el = $("#peers");
    if ((state.condition.gallery_display || "none") !== "after_submit") { el.classList.add("hidden"); return; }
    let data;
    try {
      data = await api(`${API}/gallery/task/${encodeURIComponent(session.quest_id)}?exclude=${session.session_id}&k=3`);
    } catch (e) { el.classList.add("hidden"); return; }
    let cards = (data && data.examples) || [];
    try {
      const pinned = await api(`${API}/gallery/featured?task_id=${encodeURIComponent(session.quest_id)}&k=2`);
      // a pinned drawing may also be one of the diverse picks — show it once,
      // with the teacher's note rather than the process contrast
      const seen = new Set((pinned.examples || []).map(c => c.session_id));
      cards = (pinned.examples || []).concat(cards.filter(c => !seen.has(c.session_id))).slice(0, 4);
    } catch (e) { /* featured is optional */ }
    if (!cards.length) { el.classList.add("hidden"); return; }
    el.classList.remove("hidden");
    $("#peers-note").textContent = `${cards.length} 种做法`;
    $("#peer-grid").innerHTML = cards.map(c => {
      const a = c.approach || {};
      const how = [`${a.strokes} 笔`, `${a.colors || 1} 种颜色`, `${a.minutes} 分钟`,
                   a.zoomed ? "放大过" : null].filter(Boolean).join(" · ");
      return `<div class="peer">
        <img src="${fileUrl(c.image)}" alt="别人的作品" loading="lazy">
        <div class="p-why">${escapeHtml(c.why || "另一种做法")}</div>
        <div class="p-how">${how}</div>
        ${c.featured_by ? `<div class="p-pin">${icon("pin", 13)}老师精选</div>` : ""}</div>`;
    }).join("");
  }

  /** The mission's own rubric, said back as practice rather than as a verdict.
   *  "This one trained imagination, transformation and composition" is a fact
   *  about the task; "you scored 3 on imagination" is a judgement of the child,
   *  and the second one is what we are trying not to put in front of them. */
  function renderTrained(session) {
    const el = $("#trained"); if (!el) return;
    if ((state.condition.growth_display || "full") === "none") { el.classList.add("hidden"); return; }
    const rubric = (session.task || {}).rubric || {};
    const primary = rubric.primary_dimensions || [];
    const na = rubric.not_applicable_dimensions || [];
    if (!primary.length) { el.classList.add("hidden"); return; }
    el.classList.remove("hidden");
    const byKey = Object.fromEntries(state.cfg.dimensions.map(d => [d.key, d]));
    const chip = (k) => {
      const fam = FAMILIES[DIM_FAMILY[k]];
      return `<span class="tchip" style="--tc:${fam.color};--tc-bg:${mixHex(fam.color, 13, "#fff")}`
        + `;--tc-fg:${mixHex(fam.color, 72, "#000")}"><i></i>${dimName(byKey[k]) || k}</span>`;
    };
    el.innerHTML = `<h4>${icon("sprout", 16)}这个任务练习的是</h4><div class="tchips">${primary.map(chip).join("")}</div>`
      + `<div class="tnote">${buddyName()}也成长了一点。`
      + (na.length ? `本任务不考察「${na.map(k => dimName(byKey[k]) || k).join(LIST_SEP)}」。` : "")
      + `</div>`;
  }

  /** Badges this condition can actually offer. One definition, used by both the
   *  display and the rarity report, so the two can never disagree. */
  function badgePool() {
    const quiet = state.condition && state.condition.feedback_source !== "ai";
    const hasRef = !!(state.quest && state.quest.reference) && state.condition.reference_allowed;
    return ALL_BADGES.filter(b => !(quiet && b.evo) && !(b.needs === "reference" && !hasRef));
  }

  /** One badge grid, used by both the end-of-task result and the all-time wall.
   *
   *  **Only lit badges are shown.** A wall of greyed-out ones tells the child
   *  exactly what is coming, which is the opposite of a surprise — and it reads
   *  as a list of things they have failed to do.
   *
   *  剩下多少枚也**不说**。报个数听着无害，其实把发现变回了进度条：
   *  「还有 31 枚」是一张待办清单，孩子会开始数，而不是继续画。
   *  墙尾只留一张「?」——它说还有，但不说有多少。
   */
  const BADGE_ORDER = ["开始", "色彩与工具", "过程与节奏", "观察与细节", "探索与坚持", "奇遇"];
  function badgeGroupsHtml(pool, isOn, { newTag = false, mystery = false, count = false } = {}) {
    // 组的顺序是固定的，不跟着「谁先点亮」走：同一面墙每次打开都该长一个样，
    // 孩子才记得住自己的章排在哪儿。
    //
    // **组的名字不写出来。** 「开始」「色彩与工具」这些是给大人分类用的词，
    // 对着一墙章的孩子只是几行灰字；每枚章底下本来就有名字和说明。
    // 颜色已经把组分出来了（同一组一个色），不用再标一遍。
    const lit = pool.filter(isOn)
      .sort((a, b) => BADGE_ORDER.indexOf(a.g) - BADGE_ORDER.indexOf(b.g));
    const html = lit.map(b => {
      const c = BADGE_COLORS[b.g] || "#f79433";
      const style = `--bc:${c};--bc-l:${mixHex(c, 62, "#fff")};--bc-d:${mixHex(c, 66, "#000")}`;
      // Rarity is about the badge, not about you: "8 % of people have lit this"
      // gives the collecting feeling without comparing anyone's drawing.
      const st = ((state.rarity || {}).badges || {})[b.name];
      const pct = st && st.rarity !== null ? Math.round(st.rarity * 100) : null;
      const rare = pct !== null && pct <= 15;
      // 只有**真的少见**的那几枚才写一句。常见的也挂上百分比的话，
      // 每枚章底下都拖着一行数字，一面墙就读成了统计表。
      const line = !rare ? ""
        : `<div class="rarity">${pct <= 0 ? "还没有人获得" : `已有 ${pct}% 的人获得`}</div>`;
      const isNew = typeof newTag === "function" ? newTag(b) : !!newTag;
      // 角标写第几次：结算页是「以前的次数 + 这一次」，墙上是总次数（count）
      const n = count ? timesLit(b.name)
        : (typeof newTag === "function" && !isNew ? timesLit(b.name) + 1 : 0);
      const art = artFor("badges", b.name);
      return `<div class="badge on${isNew ? " new" : ""}${n > 1 ? " again" : ""}${b.evo ? " evo" : ""}${rare ? " rare" : ""}${art ? " art" : ""}"${n > 1 ? ` data-n="${n}"` : ""}
        style="${style}" title="${b.desc}">
        <div class="b-ico">${art ? `<img src="${art}" alt="">` : icon(b.icon, 30)}</div><div class="b-name">${b.name}</div>
        <div class="b-desc">${b.desc}</div>${line}</div>`;
    }).join("");
    // 墙尾那一枚：说还有，不说有多少。一句话，不再多解释一行。
    const q = mystery ? `<div class="badge mystery">
      <div class="b-ico">${icon("question", 30)}</div>
      <div class="b-name">还有更多徽章</div></div>` : "";
    return `<div class="badge-row">${html}${q}</div>`;
  }

  /** 徽章的说明不常驻：点一枚，贴着它浮出一句（名字、条件、亮了几次、稀有度）。 */
  function wireBadgePops(root) {
    root.querySelectorAll(".badge:not(.mystery)").forEach(bd => bd.onclick = (e) => {
      e.stopPropagation();
      const pop = $("#pop-badge"); if (!pop) return;
      const name = bd.querySelector(".b-name").textContent;
      if (popOpen === pop && pop.dataset.for === name) { closePop(); return; }
      pop.dataset.for = name;
      const n = +bd.dataset.n || 0;
      pop.innerHTML = `<b>${name}</b><p>${bd.title}</p>`
        + (n > 1 ? `<span class="muted small">获得过 ${n} 次</span>` : "")
        + (bd.querySelector(".rarity") ? `<span class="muted small">${bd.querySelector(".rarity").textContent}</span>` : "");
      openPop(pop, bd);
    });
  }

  function renderBadges(session) {
    const el = $("#badges"); if (!el) return;
    // 不给看成长的组：徽章也是「你做到了什么」的反馈，整张卡不出现
    const off = (state.condition.growth_display || "full") === "none";
    $("#badges-card").classList.toggle("hidden", off);
    if (off) { el.innerHTML = ""; return; }
    // A badge the condition makes unreachable is not shown as "not earned":
    // greying it out tells the child they missed something never on offer.
    const pool = badgePool();
    // 入门徽章不在结算页出现：它不是这一局做到的事，每次都挂个「新」上去
    // 就成了噪音，也冲淡了真正刚点亮的那几枚。
    // 这一局做到的都亮出来（一张认真画的画总该有几枚）；第一次亮的才挂「NEW」，
    // 以前亮过又做到的照样算——只有跨作品看状态的那几枚（起了名字、常来的人……）
    // 亮过一次就不再重复报。白卷照旧一枚都没有。
    const before = litBefore(session);
    const got = earnedNow(session).filter(b => !b.welcome && (b.earned.length > 0 || !before.has(b.name)));
    const gotSet = new Set(got);
    // 一行放六枚；多出来的先收着，一颗钮展开——一局点亮十几枚的时候卡不该撑成一面墙
    const FOLD_AT = 6;
    el.classList.toggle("folded", got.length > FOLD_AT);
    el.innerHTML = got.length
      ? badgeGroupsHtml(pool, b => gotSet.has(b), { newTag: b => !before.has(b.name) })
        + (got.length > FOLD_AT ? `<button class="ghost badge-more" id="btn-badge-more">展开其余 ${got.length - FOLD_AT} 枚</button>` : "")
      : `<p class="badge-left">这次没有获得新徽章，也可以试试别的画法。</p>`;
    wireBadgePops(el);
    $("#badges-count").textContent = got.length ? `获得了 ${got.length} 枚` : "";
    const more = $("#btn-badge-more");
    if (more) more.onclick = () => { el.classList.remove("folded"); more.remove(); };
    if (got.length) {
      // one beat of delight, then back to breathing
      document.querySelectorAll("#view-final .sprite").forEach(el => {
        el.classList.remove("cheer"); void el.offsetWidth; el.classList.add("cheer");
      });
    }
  }

  /** 我点亮过哪些章。两个地方要用（徽章墙、「我的」小传），所以只算一次。
   *
   *  两个来源：**上报记录**（每次结算时存到服务器的那份名单，规则以后收紧
   *  也不会把拿到的收回去），加上**不挂在任何一次创作上**的那几枚——
   *  起了名字、有了账号、连着两天来、挂上了墙。后者只读当下的状态，
   *  随时算得出来，不然孩子得再画一张才看得见它们。 */
  function litBadges() {
    const lit = new Set();
    (state.allSessions || []).forEach(r => ((r.badges || {}).earned || []).forEach(n => lit.add(n)));
    ALL_BADGES.filter(b => b.earned.length === 0).forEach(b => {
      try { if (b.earned()) lit.add(b.name); } catch (e) { /* 算不出来就当没有 */ }
    });
    return lit;
  }

  /** 徽章墙：把每次结算时上报给服务器的徽章并起来。
   *  读的是那份上报记录本身，不重算——规则以后收紧，也不会把已经拿到的从孩子手上取走。 */
  async function renderBadgeWall() {
    const el = $("#badge-wall"); if (!el) return;
    // 每次都重新取：徽章是刚刚那一局才上报的，缓存里的名单一定是旧的
    try { state.allSessions = await mySessions(); } catch (e) { /* 离线就先空着 */ }
    const lit = litBadges();
    try { state.rarity = await api(`${API}/achievements`); } catch (e) { /* 稀有度是可选的 */ }
    // 墙上展示的是**已经点亮的**，所以不按当前任务过滤：
    // `badgePool()` 是给「这一局能拿到哪些」用的，拿它筛墙会让「对照高手」
    // 这种要参考图的徽章在没选任务时整枚消失。
    const pool = ALL_BADGES;
    const n = pool.filter(b => lit.has(b.name)).length;
    curSessionId = null;                      // 墙上数的是全部次数
    el.innerHTML = n ? badgeGroupsHtml(pool, b => lit.has(b.name), { mystery: true, count: true })
      : `<p class="badge-left">先画一幅，看看会获得什么徽章。</p>`;
    wireBadgePops(el);
    $("#badge-wall-count").textContent = n ? `${n} 枚` : "";
  }

  $("#btn-again").onclick = async () => {
    await flushLog();
    state.sessionId = null; state.startedAt = null; state.phase = "before"; state.pendingFinal = null;
    $("#intent-text").value = "";
    if (state.study && state.study.sequence) {   // advance to the next task in the assigned order
      state.seqIdx = Math.min(state.seqIdx + 1, state.study.sequence.length - 1);
      renderStudyBar();
    }
    await loadCollection();
    renderQuests();
    // 课堂上画的：回到那节课，接着做下一道，不是回地图
    if (isClassTask(state.quest) && cl.lesson && (state.classroom || {}).from !== "map") { await openTab("class"); await openLesson(cl.lesson.id); }
    else show("quest");
    checkFeatured();
  };

  // 9 维分为 4 个家族，扇形图按家族上色（配色经 dataviz 校验：CVD 全部通过）
  const FAMILIES = {
    color: { label: "色彩", color: "#e8632b" },
    line:  { label: "线条", color: "#2b7de8" },
    comp:  { label: "画面", color: "#2e9e5b" },
    sem:   { label: "表达", color: "#7b4fd6" },
  };
  const DIM_FAMILY = {
    color_richness: "color", color_contrast: "color",
    line_combination: "line", line_texture: "line",
    picture_organization: "comp",
    realism: "sem", deformation: "sem", imagination: "sem", transformation: "sem",
  };
  // 扇区顺序：同家族相邻，读起来成组
  const CHART_ORDER = ["color_richness", "color_contrast", "line_combination", "line_texture",
    "picture_organization", "realism", "deformation", "imagination", "transformation"];

  const polar = (cx, cy, r, deg) => { const t = deg * Math.PI / 180; return [cx + r * Math.cos(t), cy + r * Math.sin(t)]; };
  const fmt = (n) => n.toFixed(2);
  function sectorPath(cx, cy, r, a0, a1) {
    const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
    return `M${cx},${cy} L${fmt(x0)},${fmt(y0)} A${r},${r} 0 0 1 ${fmt(x1)},${fmt(y1)} Z`;
  }
  function arcPath(cx, cy, r, a0, a1) {
    const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
    return `M${fmt(x0)},${fmt(y0)} A${r},${r} 0 0 1 ${fmt(x1)},${fmt(y1)}`;
  }

  // 南丁格尔玫瑰扇形图：每个维度一个扇区，半径 = 分数；baseline 存在时用虚线弧标出修改前的分数
  function roseChart(scores, baseline, focusDims) {
    const max = state.cfg.scale_max, N = CHART_ORDER.length, SLOT = 360 / N, PAD = 2;
    // 画布 480 宽：两侧要放得下 "Picture Organization" 这种两行的英文名，不和邻居叠、不出框
    const W = 480, cx = 240, cy = 200, R = 118, LABEL_R = R + 20;
    // 多词的名字拆成两行，整体对 y 居中；箭头跟在最后一行后面
    const roseLabel = (x, y, anchor, cls, name, arrowHtml) => {
      const words = name.includes(" ") ? name.split(" ") : [name];
      const lines = words.length > 2 ? [words.slice(0, -1).join(" "), words[words.length - 1]] : words;
      const LH = 13, top = y - ((lines.length - 1) * LH) / 2;
      const spans = lines.map((t, i) => `<tspan x="${fmt(x)}" y="${fmt(top + i * LH)}">${escapeHtml(t)}</tspan>`).join("");
      return `<text text-anchor="${anchor}" class="rose-label${cls}">${spans}${arrowHtml || ""}</text>`;
    };
    const dimsByKey = Object.fromEntries(state.cfg.dimensions.map(d => [d.key, d]));
    const focus = new Set(focusDims || (state.quest ? state.quest.focus_dims : []));
    const rOf = (s) => (Math.max(1, Math.min(max, s)) / max) * R;

    let grid = "";
    for (let s = 1; s <= max; s++) grid += `<circle cx="${cx}" cy="${cy}" r="${fmt((s / max) * R)}" class="rose-grid"/>`;
    let sectors = "", marks = "", labels = "";
    CHART_ORDER.forEach((key, i) => {
      const d = dimsByKey[key], sc = scores.dims[key]; if (!d || !sc) return;
      // N/A gets a hollow slot, never a short petal: a small sector would read
      // as a low score for something this task never tested
      if (isNA(sc)) {
        const a0n = -90 + i * SLOT + PAD, a1n = -90 + (i + 1) * SLOT - PAD, midn = (a0n + a1n) / 2;
        const [nx, ny] = polar(cx, cy, LABEL_R, midn);
        const anch = Math.cos(midn * Math.PI / 180) > 0.25 ? "start" : Math.cos(midn * Math.PI / 180) < -0.25 ? "end" : "middle";
        sectors += `<path d="${sectorPath(cx, cy, R, a0n, a1n)}" fill="none" stroke="#e6e0d6" stroke-width="1" stroke-dasharray="3 3"><title>${dimName(d)}：本任务不考察此项</title></path>`;
        labels += roseLabel(nx, ny, anch, " na", dimShort(d), "");
        return;
      }
      const fam = FAMILIES[DIM_FAMILY[key]];
      const a0 = -90 + i * SLOT + PAD, a1 = -90 + (i + 1) * SLOT - PAD, mid = (a0 + a1) / 2;
      const r = rOf(sc.score), isFocus = focus.has(key), ph = isPlaceholder(sc);
      const b = baseline && baseline.dims[key], delta = b ? sc.score - b.score : null;
      sectors += `<path d="${sectorPath(cx, cy, r, a0, a1)}" fill="${fam.color}" fill-opacity="${ph ? 0.26 : isFocus ? 0.95 : 0.72}"`
        + ` stroke="#fff" stroke-width="2"${isFocus && !ph ? ' class="rose-focus"' : ''}>`
        + `<title>${dimName(d)}${ph ? "（等待模型评分）" : ""}</title></path>`;
      if (b && !ph) {  // 修改前的水平：一条虚线弧
        const rb = rOf(b.score);
        marks += `<path d="${arcPath(cx, cy, rb, a0, a1)}" class="rose-before" stroke="${fam.color}"/>`;
      }
      const [lx, ly] = polar(cx, cy, LABEL_R, mid);
      const anchor = Math.cos(mid * Math.PI / 180) > 0.25 ? "start" : Math.cos(mid * Math.PI / 180) < -0.25 ? "end" : "middle";
      const arrow = delta !== null && Math.abs(delta) >= 0.05 ? (delta > 0 ? " ▲" : " ▼") : "";
      labels += roseLabel(lx, ly, anchor, isFocus ? " focus" : "", dimShort(d),
        arrow ? `<tspan dx="3" class="rose-arw ${delta < 0 ? "dn" : "up"}">${arrow}</tspan>` : "");
    });
    const legend = Object.values(FAMILIES).map(f =>
      `<span class="rose-leg"><i style="background:${f.color}"></i>${f.label}</span>`).join("");
    return `<div class="rose-wrap">
      <svg viewBox="0 0 ${W} 400" class="rose" role="img" aria-label="九维能力值扇形图">
        ${grid}${sectors}${marks}
        <circle cx="${cx}" cy="${cy}" r="26" class="rose-hub"/>
        <g transform="translate(${cx - 13},${cy - 13})" style="color:var(--muted)">${icon("palette", 26)}</g>
        ${labels}
      </svg>
      <div class="rose-legend">${legend}${baseline ? '<span class="rose-leg dash"><i></i>修改前</span>' : ""}</div>
    </div>`;
  }

  const isPlaceholder = (s) => /需模型评分/.test(s.note || "");
  /** N/A is not a low score — the task could not elicit this dimension at all. */
  const isNA = (s) => !!(s && (s.na || s.score === null || s.score === undefined));
  function stars(v) { const n = Math.round(Math.max(1, Math.min(state.cfg.scale_max, v))); return `${"★".repeat(n)}<u>${"☆".repeat(state.cfg.scale_max - n)}</u>`; }

  function renderScores(el, scores, baseline) {
    const focus = new Set(state.quest ? state.quest.focus_dims : []);
    const notes = state.cfg.dimensions.map(d => {
      const s = scores.dims[d.key]; if (!s) return "";
      if (isNA(s)) {
        const fam0 = FAMILIES[DIM_FAMILY[d.key]];
        return `<div class="dim na"><div class="name"><span><i class="dot" style="background:#d8d2c8"></i>${dimName(d)}</span>`
          + `<span class="sval"><span class="wait">本任务不考察此项</span></span></div></div>`;
      }
      const ph = isPlaceholder(s);
      const b = baseline && baseline.dims[d.key], delta = b ? s.score - b.score : null;
      const arrow = (!ph && delta !== null && Math.abs(delta) >= 0.05)
        ? ` <span class="delta ${delta < 0 ? "neg" : ""}">${delta > 0 ? "▲ 有进步" : "▼"}</span>` : "";
      const fam = FAMILIES[DIM_FAMILY[d.key]];
      return `<div class="dim${focus.has(d.key) ? " focus" : ""}${ph ? " ph" : ""}">
        <div class="name"><span><i class="dot" style="background:${fam.color}"></i>${dimName(d)}</span>
          <span class="sval">${ph ? '<span class="wait">等待模型评分</span>' : `<span class="st">${stars(s.score)}</span>${arrow}`}</span></div></div>`;
    }).join("");
    el.innerHTML = `<div class="ability-head">${icon("palette", 17)}这次作品的表现</div>`
      + roseChart(scores, baseline)
      // 九项的逐条细节默认收起来：宝藏这一屏要在一块 pad 上放得下，
      // 而且第一眼该是「你的画」和「这次练了什么」，不是一张九行的表。
      + `<details class="dim-fold"><summary>${icon("sliders", 15)}查看九项详情</summary>`
      + `<div class="dim-notes">${notes}</div></details>`;
  }

  // ---------- 「我的」：画过的画 + 这台设备 ----------
  // A child (or their parent) opening this on a phone should see their own
  // drawings, not a research export. `2026-09-15T04:33:28.149+00:00`, `M8_R03`
  // and `before · after · json` are the same facts said in a language nobody
  // here reads — and six columns of them ran straight off the side of a phone.
  // The identifiers are still one fold away, for whoever runs the study on
  // this device.
  const WORK_STATUS = {
    done: null, drawing: { cls: "open", zh: "尚未完成" },
    abandoned: { cls: "open", zh: "绘画中切换了任务" },
  };
  /** Timestamps a person can read: today and yesterday by the clock, then the date. */
  function whenText(iso) {
    const t = new Date(iso);
    if (isNaN(t)) return iso || "";
    const hm = `${t.getHours()}:${String(t.getMinutes()).padStart(2, "0")}`;
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const days = Math.floor((midnight - t) / 86400000);
    if (days < 0) return `今天 ${hm}`;
    if (days < 1) return `昨天 ${hm}`;
    if (t.getFullYear() === new Date().getFullYear()) return `${t.getMonth() + 1}月${t.getDate()}日`;
    return `${t.getFullYear()}年${t.getMonth() + 1}月${t.getDate()}日`;
  }
  /** 「我的」这一屏说的是**你**，不是你的画——画全在画廊里。
   *  这里只有三样：你和伙伴是谁、这些画归在谁名下、以及这台设备的情况。 */
  async function loadSessions() {
    let rows = []; try { rows = await mySessions(); } catch (e) { /* 离线也要画得出壳 */ }
    if (rows.length || !state.allSessions) state.allSessions = rows;
    const mine = (state.allSessions || []).filter(r => r.status !== "withdrawn");

    paintAccount();
    const done = mine.filter(r => r.status === "done");
    renderStory(mine, done);

    $("#anon-badge").textContent = state.anonId + (savedPid() ? ` · ${savedPid()}` : "");
    paintSync(await ArtLog.pending().catch(() => 0), navigator.onLine);
  }

  /** 小传：四个数字 + 一句话。都是**做过的事**，没有一个是对画的评价。 */
  function renderStory(mine, done) {
    const el = $("#story"); if (!el) return;
    const days = new Set(done.map(r => (r.created_at || "").slice(0, 10)).filter(Boolean)).size;
    const fams = new Set(done.map(r => familyOf(r.task_id || r.quest_id)).filter(Boolean)).size;
    const lit = litBadges();
    // 三块数字是**门**，不只是数字：点「画完的画」去画廊，点「点亮的徽章」
    // 去徽章墙。数字后面站着东西，就该让人走过去看。
    const tiles = [
      { icon: "image",    v: done.length, unit: "张", label: "完成的作品",   c: "blue",   go: "dex" },
      { icon: "compass",  v: fams,        unit: "个", label: "体验过的主题", c: "orange", go: "map" },
      { icon: "calendar", v: days,        unit: "天", label: "画画的天数", c: "green" },
      { icon: "medal",    v: lit.size,    unit: "枚", label: "获得的徽章", c: "purple", go: "buddy" },
    ];
    el.innerHTML = `<div class="story-tiles">` + tiles.map(t =>
      `<${t.go ? "button" : "div"} class="stile${t.go ? " jump" : ""}"${t.go ? ` data-go="${t.go}"` : ""}
         style="--tc:var(--${t.c});--tc-l:var(--${t.c}-l)">
         <span class="stile-ico">${icon(t.icon, 18)}</span>
         <b>${t.v}<i>${t.unit}</i></b><span>${t.label}</span>
       </${t.go ? "button" : "div"}>`).join("") + `</div>`;
    el.querySelectorAll(".stile.jump").forEach(b => { b.onclick = () => openTab(b.dataset.go); });
  }

  // 「画还在不在这台设备上」——和顶栏的 recstat 是同一件事，换成孩子看得懂的话
  function paintSync(pending, online) {
    // 只在真有事的时候说话：断网、还没传完。平时什么都不显示——「都收好啦」是一块常驻的灰。
    const me = $("#me-sync"); if (!me) return;
    const busy = !online || pending > 0;
    me.classList.toggle("hidden", !busy);
    me.classList.toggle("warn", busy);
    me.innerHTML = busy ? `<b></b>${!online ? "当前离线，数据暂存在这台设备上" : "正在保存…"}` : "";
  }

  // 点开一张：先看画，再说它是哪个任务。原始文件只在实验模式下露出来。
  const workModal = $("#work-modal");
  function openWork(sid, qid) {
    workModal.dataset.sid = sid;   // 分数是异步到的，到的时候得还是这张画
    const row = (state.allSessions || []).find(r => r.session_id === sid) || {};
    const q = state.quests.find(x => x.id === qid);
    $("#work-title").textContent = (q && q.title) || qid;
    $("#work-sub").textContent = whenText(row.created_at) + (row.status === "done" ? "" : " · 未完成");
    paintWorkDetail(null, row, q);           // 先摆题目；其余的等完整记录到了再补
    const img = $("#work-img");
    img.classList.remove("hidden");
    img.onerror = () => img.classList.add("hidden");
    img.src = `${FILES}/${sid}/after.png`;
    // 画下面一张小扇形图：画完时的九项评估，修改过的用虚线弧标出修改前。
    // 分数单独取（列表只带状态不带分数），取不到、没画完就不摆——不占一块空白。
    const rose = $("#work-rose");
    rose.classList.add("hidden"); rose.innerHTML = "";
    if (row.status === "done") {
      api(`${API}/sessions/${encodeURIComponent(sid)}`).then(full => {
        if (workModal.classList.contains("hidden") || workModal.dataset.sid !== sid) return;
        paintWorkDetail(full, row, q);
        const after = (full.after || {}).scores, before = full.revised ? (full.before || {}).scores : null;
        if (!after || !after.dims) return;
        rose.innerHTML = roseChart(after, before && before.dims ? before : null, q ? q.focus_dims : []);
        rose.classList.remove("hidden");
      }).catch(() => {});
    }
    const raw = $("#work-raw");
    raw.classList.toggle("hidden", !state.study);
    if (state.study) raw.innerHTML = `${qid} · ${sid} · <a href="${API}/sessions/${sid}" target="_blank">json</a>`;
    $("#btn-work-again").classList.toggle("hidden", !q);
    $("#btn-work-again").onclick = () => { workModal.classList.add("hidden"); if (q) chooseQuest(q); };
    // 删掉这张：服务器上也一起删，删了找不回来。只能删自己的（后端照 belongs_to 再查一遍）。
    // 第二步问在卡片里换一组按钮，不弹系统框——系统框会顶着域名出现，像浏览器在警告，
    // 而且「删掉」在里面和「取消」一样大。这里「不删了」才是那颗主钮。
    $("#work-err").classList.add("hidden");
    askDelete(false);
    $("#btn-work-delete").onclick = () => askDelete(true);
    $("#btn-work-delete-no").onclick = () => askDelete(false);
    $("#btn-work-delete-yes").onclick = async () => {
      const yes = $("#btn-work-delete-yes"); yes.disabled = true;
      try {
        await api(`${API}/sessions/${encodeURIComponent(sid)}?${whoQuery()}`, { method: "DELETE" });
        workModal.classList.add("hidden");
        await loadCollection();
        renderQuests();
      } catch (e) {
        $("#work-err").textContent = errText(e); $("#work-err").classList.remove("hidden");
        askDelete(false);
      } finally { yes.disabled = false; }
    };
    workModal.classList.remove("hidden");
  }
  /** 画的详细内容（2026-10-12 用户要的）：当时看到的题面和要做到、画了多久、心情和心愿、彩点说过的话、改没改过。
   *  读的是 session 里冻着的快照（`full.task`），不是现在的题库——题面后来改了，这里仍是孩子当时看到的那句。 */
  function paintWorkDetail(full, row, q) {
    const box = $("#work-detail"); if (!box) return;
    const task = (full && full.task) || q || {};
    const rows = [];
    const famName = task.family_name || (q && q.type) || "";
    if (task.instruction) rows.push(["题目", (famName ? famName + " · " : "") + (task.instruction || "")]);
    if (task.requirements) rows.push(["要做到", task.requirements]);
    if (full) {
      const ms = (full.times || {}).duration_ms;
      if (ms) rows.push(["用时", `约 ${Math.max(1, Math.round(ms / 60000))} 分钟`]);
      const it = full.intent || {};
      if (it.emotion) rows.push(["心情", it.emotion]);
      if (it.text) rows.push(["想画的", it.text]);
      const fb = (full.feedback || {}).text;
      if (fb) rows.push(["彩点说", fb]);
      const hints = (full.events || []).filter(e => e.type === "HINT_SHOW").length;
      if (hints) rows.push(["看过提示", `${hints} 条`]);
      if (full.revised) rows.push(["修改", "完成后修改过一次"]);
      const qn = full.questionnaire || {};
      if (qn.reflection) rows.push(["我的回答", qn.reflection]);
    } else if (row.revised) rows.push(["修改", "完成后修改过一次"]);
    const stim = task.stimulus || {};
    const refFile = (task.reference && task.reference.file) || (stim.kind === "reference" ? stim.file : "") || "";
    const ref = refFile ? `<img class="work-detail-ref" src="${refFile}" alt="参考图">` : "";
    box.innerHTML = `<summary>详细内容</summary>` + ref
      + rows.map(([k, v]) => `<div class="wd-row"><span class="req-k">${k}</span><span>${v}</span></div>`).join("");
    box.classList.toggle("hidden", !rows.length && !ref);
  }
  /** 问 / 不问删除那一步：两组按钮同时只有一组在。 */
  function askDelete(on) {
    $("#work-actions").classList.toggle("hidden", on);
    $("#work-confirm").classList.toggle("hidden", !on);
  }
  $("#btn-work-close").onclick = () => workModal.classList.add("hidden");
  workModal.onclick = (e) => { if (e.target === workModal) workModal.classList.add("hidden"); };
  // recording indicator: what is still only on this device
  ArtLog.onstatus(({ pending, online }) => {
    const el = $("#recstat");
    if (el) {
      // 没在画、没有待传、网也通着的时候它不说话：「等你开画」不携带任何信息，
      // 只是顶栏上常驻的一块灰。真有事的三种情况（正在记、还没传完、断网）
      // 它自己会回来。
      el.classList.toggle("hidden", !state.sessionId && !pending && online);
      el.classList.toggle("warn", !online || pending > 0);
      $("#recstat-text").textContent = !online ? `当前离线 · 暂存本机 ${pending}`
        : pending ? `正在保存 ${pending}` : "我在这里";
    }
    paintSync(pending, online);
  });
  window.addEventListener("beforeunload", (e) => { if (state.sessionId && !$("#view-draw").classList.contains("hidden")) { e.preventDefault(); e.returnValue = ""; } });

  // ---------- 装到主屏之后：外壳存在设备上 ----------
  // Service Worker 只在 HTTPS（或 localhost）下注册，这是浏览器的规矩，不是选择——
  // 所以局域网 http:// 那条路上「装到主屏」装得上，图标点开也能用，
  // 但外壳不会被存下来，断网就是白屏。真要离线得先有域名和证书。
  // 它存的只有外壳；孩子画的每一笔仍然走 ArtLog 的 IndexedDB 队列，两件事不重叠。
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    window.addEventListener("load", async () => {
      let reg;
      try { reg = await navigator.serviceWorker.register("/sw.js"); }
      catch (e) { console.warn("sw:", e.message); return; }

      // 新 SW 装好就自己接手了（见 sw.js 里 install 末尾那句）。这边只管一件事：
      // 接手之后**整页重载一次**，让页面和它的外壳回到同一个版本上——
      // 一半新一半旧比全旧还糟。
      // 但孩子正画着的时候绝不重载：那会把没提交的一笔直接冲掉。
      // 不重载也不要紧，下次冷启动自然就是齐的。
      // 第一次装上（这页之前根本没有 SW 管着）不用重载：没有「旧外壳」可言，页面里
      // 跑的就是刚从网上拿的这一版。以前这里也重载，结果是第一次打开时页面会在几百毫秒
      // 到几秒后无缘无故闪一下——要是孩子已经点进了别的 tab，就被拽回地图。
      let reloading = false, hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController) { hadController = true; return; }
        if (reloading || state.sessionId) return;
        reloading = true;
        location.reload();
      });
    });
  }

  init().catch(e => { document.body.classList.remove("booting"); alert("无法打开：" + e.message); });
})();
