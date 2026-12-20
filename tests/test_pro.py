"""专业版：另一套画笔引擎、图层、自定义画布——以及「按日志能把画逐像素重建出来」。

真浏览器里画一张（换笔、加图层、改混合模式、撤销重做、隐藏、合并、橡皮），
然后只凭服务器上的日志重放，和浏览器画布上的像素逐个比。
"""
import base64
import io
import json
import shutil
import threading
import time
import unittest
import urllib.request

from PIL import Image, ImageChops
from playwright.sync_api import sync_playwright

from . import test_browser as tb
from .env import ADMIN

SHOT = None      # 调试时填一个路径，画完存一张截图


class ProEdition(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import uvicorn

        from artquest.main import app
        cls.port = tb._free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=cls.port, log_level="warning"))
        cls.thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.thread.start()
        for _ in range(100):
            try:
                urllib.request.urlopen(cls.base + "/api/config", timeout=1)
                return
            except Exception:
                time.sleep(0.1)
        raise RuntimeError("server did not start")

    @classmethod
    def tearDownClass(cls):
        cls.server.should_exit = True
        cls.thread.join(timeout=5)

    def _get(self, path):
        return json.load(urllib.request.urlopen(urllib.request.Request(self.base + path, headers=ADMIN)))

    def _ids(self):
        return {r["session_id"] for r in self._get("/api/sessions")}

    def _paint(self, page, size="1200x900"):
        page.add_init_script(f"localStorage.setItem('artquest.edition','pro'); localStorage.setItem('artquest.canvas','{size}')")
        tb.ZoomKeepsStrokesInCanvasSpace._start(self, page, "")
        return tb.ZoomKeepsStrokesInCanvasSpace._canvas_tools(page)

    @unittest.skipUnless(shutil.which("node"), "重放要 Node")
    def test_a_pro_drawing_is_rebuilt_pixel_for_pixel_from_its_log(self):
        from artquest.config import SESSIONS_DIR
        from artquest.reconstruct import check_final, paint_ops, rebuild
        from artquest.storage import session_events, session_strokes

        errors, before = [], self._ids()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            page.on("pageerror", lambda e: errors.append(str(e)))
            screen_of, drag, stroke_from = self._paint(page)

            geom = page.evaluate("() => { const c = document.querySelector('#canvas'); return [c.width, c.height, document.body.classList.contains('pro')] }")
            self.assertEqual(geom, [1200, 900, True])
            tools = page.eval_on_selector_all("#tools button", "e=>e.map(b=>b.dataset.tool)")
            self.assertEqual(tools, ["pencil", "charcoal", "ink", "wash", "oil", "eraser"])

            def curve(cx, cy, w, bend):
                a = screen_of(cx, cy)
                page.mouse.move(*a)
                page.mouse.down()
                for i in range(1, 13):
                    page.mouse.move(a[0] + w * i / 12, a[1] + bend * (i / 12) * (1 - i / 12) * 4)
                page.mouse.up()

            for n, tool in enumerate(["pencil", "charcoal", "ink", "wash"]):
                page.click(f'#tools [data-tool="{tool}"]')
                curve(120, 120 + n * 90, 380, 30)

            page.click("#btn-layers")
            page.click("#lp-add")                                # 图层 2
            page.click('#tools [data-tool="oil"]')
            curve(150, 560, 360, -40)
            curve(250, 480, 60, 120)
            page.select_option("#lp-blend", "multiply")
            page.click('#tools [data-tool="ink"]')
            curve(520, 300, 300, 60)                             # 这一笔会被撤销
            page.keyboard.press("Control+z")
            curve(560, 620, 300, -60)                            # 这一笔撤销后又重做
            page.keyboard.press("Control+z")
            page.keyboard.press("Control+Shift+z")
            page.click("#lp-list .lp-row.active .lp-eye")        # 藏起来
            page.click("#lp-list .lp-row.active .lp-eye")        # 再露出来
            page.click("#lp-add")                                # 图层 3
            page.click('#tools [data-tool="pencil"]')
            curve(700, 150, 300, 50)
            page.click("#lp-merge")                              # 图层 3 压进图层 2
            page.click('#tools [data-tool="eraser"]')
            curve(140, 300, 500, 10)                             # 现在在图层 2 上擦：底下图层 1 的淡墨不该被擦掉
            page.wait_for_timeout(300)

            if SHOT:
                page.screenshot(path=SHOT)
            layers = page.eval_on_selector_all("#lp-list .lp-row", "e=>e.map(r=>r.dataset.layer)")
            url = page.evaluate("() => document.querySelector('#canvas').toDataURL('image/png')")
            page.evaluate("ArtLog.flush()")
            page.wait_for_timeout(1200)
            browser.close()

        self.assertEqual(errors, [])
        self.assertEqual(layers, ["L2", "L1"])
        sid = (self._ids() - before).pop()
        d = SESSIONS_DIR / sid
        strokes, events = session_strokes(d), session_events(d)

        # every stroke says which layer, which seed, which engine
        self.assertEqual(len(strokes), 10)
        for s in strokes:
            self.assertEqual(s["engine"], "paint/1")
            self.assertTrue(s["seed"])
        self.assertEqual([s["layer"] for s in strokes], ["L1"] * 4 + ["L2"] * 4 + ["L3", "L2"])

        kinds = [op["kind"] for op in paint_ops(events, strokes)]
        # the undone stroke is gone, the redone one is back, and the layer steps sit between the strokes
        self.assertEqual(kinds, ["stroke"] * 4 + ["layer_add", "stroke", "stroke", "layer_props", "stroke",
                                 "layer_props", "layer_props", "layer_add", "stroke", "layer_merge", "stroke"])

        built = rebuild(d)
        self.assertEqual((built["engine"], built["replayed"]), ("paint/1", "node"))
        self.assertEqual(built["size"], (1200, 900))
        on_screen = Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))).convert("RGB")
        diff = ImageChops.difference(built["image"], on_screen).getbbox()
        self.assertIsNone(diff, f"replay and screen differ inside {diff}")
        # and it is a drawing, not a blank sheet that trivially matches
        self.assertGreater(len(on_screen.getcolors(maxcolors=1 << 24)), 500)
        self.assertTrue(built["process"], "no process frames")

        (d / "final.png").write_bytes(base64.b64decode(url.split(",", 1)[1]))
        self.assertTrue(check_final(d, built)["exact"])

    @unittest.skipUnless(shutil.which("node"), "重放要 Node")
    def test_a_custom_brush_is_saved_used_and_replayed_pixel_for_pixel(self):
        """「我的笔刷」：从一支内置笔改几项参数存下来；用它画的每一笔带着这份参数进日志，服务器按日志重放和屏幕逐像素一样。"""
        import os
        from artquest.config import SESSIONS_DIR
        from artquest.reconstruct import paint_ops, rebuild
        from artquest.storage import session_events, session_strokes

        shots = os.environ.get("ARTQUEST_SHOTS")
        errors, before = [], self._ids()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            page.on("pageerror", lambda e: errors.append(str(e)))
            screen_of, drag, stroke_from = self._paint(page)

            def curve(cx, cy, w, bend):
                a = screen_of(cx, cy)
                page.mouse.move(*a)
                page.mouse.down()
                for i in range(1, 13):
                    page.mouse.move(a[0] + w * i / 12, a[1] + bend * (i / 12) * (1 - i / 12) * 4)
                page.mouse.up()

            def slide(key, value):
                page.evaluate("""([k, v]) => { const el = document.querySelector(`#bs-params input[data-k="${k}"]`);
                    el.value = v; el.dispatchEvent(new Event('input', {bubbles: true})) }""", [key, value])

            curve(120, 100, 380, 30)                              # 内置铅笔：这一笔不带自定义参数
            self.assertTrue(page.is_visible("#btn-brushes"))
            page.click("#btn-brushes")
            page.wait_for_selector("#brush-modal:not(.hidden) #bs-params input")
            page.click('#bs-bases [data-base="ink"]')
            self.assertEqual(page.eval_on_selector_all("#bs-params input[data-k]", "e=>e.map(x=>x.dataset.k)"),
                             ["size", "spacing", "hard", "flow", "pSize", "pFlow", "tilt", "grainAmt", "bristle", "load", "wet", "smooth"])
            blank = page.evaluate("() => { const c = document.querySelector('#bs-preview'); return c.toDataURL() }")
            slide("size", 4.5); slide("bristle", 1); slide("wet", 0.2); slide("grainAmt", 0.8)
            page.click('#bs-grains [data-grain="rough"]')
            page.wait_for_timeout(200)
            self.assertNotEqual(page.evaluate("() => document.querySelector('#bs-preview').toDataURL()"), blank, "试笔跟着参数变")
            page.fill("#bs-name", "枯笔")
            if shots:
                page.screenshot(path=shots + "/brush_studio.png")
            page.click("#bs-use")
            self.assertFalse(page.is_visible("#brush-modal"))
            self.assertEqual(page.inner_text("#dock-name"), "枯笔")
            self.assertEqual(page.eval_on_selector_all("#tools button.active", "e=>e.length"), 0)
            curve(120, 260, 420, 50)
            curve(200, 420, 380, -60)
            # 再开一次：存着的那支在，还能改；换成油画底子再存一支
            page.click("#btn-brushes")
            self.assertEqual(page.inner_text("#bs-list .bs-chip.on"), "枯笔")
            page.click("#bs-list .bs-chip.new")
            page.click('#bs-bases [data-base="oil"]')
            self.assertIn("pickup", page.eval_on_selector_all("#bs-params input[data-k]", "e=>e.map(x=>x.dataset.k)"))
            slide("relief", 0.3); slide("pickup", 1); slide("size", 6)
            page.fill("#bs-name", "厚涂")
            page.click("#bs-use")
            curve(300, 300, 300, 80)
            page.click('#tools [data-tool="charcoal"]')            # 点回内置的笔：不再是自定义
            self.assertEqual(page.inner_text("#dock-name"), "炭笔")
            curve(150, 600, 400, 20)
            page.wait_for_timeout(300)
            saved = page.evaluate("() => JSON.parse(localStorage.getItem('artquest.brushes')).map(b => [b.name, b.base])")
            url = page.evaluate("() => document.querySelector('#canvas').toDataURL('image/png')")
            page.evaluate("ArtLog.flush()")
            page.wait_for_timeout(1200)
            browser.close()

        self.assertEqual(errors, [])
        self.assertEqual(saved, [["枯笔", "ink"], ["厚涂", "oil"]])
        sid = (self._ids() - before).pop()
        d = SESSIONS_DIR / sid
        strokes, events = session_strokes(d), session_events(d)
        self.assertEqual([s["tool"] for s in strokes], ["pencil", "ink", "ink", "oil", "charcoal"])     # 工具还是它的底子
        self.assertEqual([(s.get("brush") or {}).get("name") for s in strokes], [None, "枯笔", "枯笔", "厚涂", None])
        self.assertNotIn("brush", strokes[0])
        self.assertEqual(strokes[1]["brush"]["p"], {"size": 4.5, "bristle": 1.0, "wet": 0.2, "grainAmt": 0.8, "grain": "rough"})
        ops = paint_ops(events, strokes)
        self.assertEqual([("custom" in op) for op in ops], [False, True, True, True, False])
        built = rebuild(d)
        self.assertEqual(built["replayed"], "node")
        on_screen = Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))).convert("RGB")
        diff = ImageChops.difference(built["image"], on_screen).getbbox()
        self.assertIsNone(diff, f"replay and screen differ inside {diff}")

    def test_a_tall_canvas_is_shown_whole(self):
        """自定义画布不是 1024:704 了：竖幅的也得整张看得见、不变形，落笔还在笔尖底下。"""
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            screen_of, drag, stroke_from = self._paint(page, "1536x2048")
            page.wait_for_timeout(400)
            box = page.evaluate("""() => { const r = document.querySelector('#canvas').getBoundingClientRect(),
                v = document.querySelector('#viewport').getBoundingClientRect(), d = document.querySelector('#view-draw .dock').getBoundingClientRect();
                return {c: [r.left, r.top, r.right, r.bottom], v: [v.left, v.top, v.right, v.bottom], dockTop: d.top, vh: innerHeight} }""")
            page.click('#tools [data-tool="ink"]')
            stroke_from(768, 1024, 60, 0)
            if SHOT:
                page.screenshot(path=SHOT)
            dark = page.evaluate("""() => { const c = document.querySelector('#canvas');
                const d = c.getContext('2d').getImageData(790, 1024, 1, 1).data; return d[0] + d[1] + d[2] }""")
            browser.close()
        c, v = box["c"], box["v"]
        self.assertAlmostEqual((c[2] - c[0]) / (c[3] - c[1]), 1536 / 2048, delta=0.01)      # 没被拉伸
        for i in (0, 1):
            self.assertGreaterEqual(c[i], v[i] - 1)
        for i in (2, 3):
            self.assertLessEqual(c[i], v[i] + 1)                                            # 没被框切掉
        self.assertLessEqual(c[3], box["dockTop"] + 1)
        self.assertLess(box["dockTop"], box["vh"])
        self.assertLess(dark, 600, "the stroke did not land under the pointer")

    def test_the_canvas_is_chosen_before_entering_a_task(self):
        """专业版：点了「开始画」先出一张「选一张画布」，选好了才进任务；在这里也能换回日常版。"""
        import os
        shots = os.environ.get("ARTQUEST_SHOTS")
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            page.set_default_timeout(15000)
            page.add_init_script("localStorage.setItem('artquest.edition','pro'); localStorage.setItem('artquest.tour/2','1'); localStorage.setItem('artquest.acct_prompted','1')")
            page.goto(self.base)
            page.wait_for_selector("#view-world:not(.hidden)", timeout=8000)
            page.click("#btn-enter-world")
            page.wait_for_selector("#quest-grid .quest-card")
            page.click("#quest-grid .quest-card")
            page.click("#btn-today")
            page.wait_for_selector("#canvas-modal:not(.hidden) .cv-tile")
            self.assertFalse(page.is_visible("#view-draw"), "还没选画布，不进任务")
            page.click('.cv-tile[data-v="2048x2048"]')
            self.assertEqual(page.eval_on_selector_all(".cv-tile.on", "e=>e.map(x=>x.dataset.v)"), ["2048x2048"])
            if shots:
                page.wait_for_timeout(400)
                page.screenshot(path=shots + "/canvas_pick.png")
            page.click("#canvas-go")
            page.wait_for_selector("#view-draw:not(.hidden)")
            got = page.evaluate("() => { const c = document.querySelector('#canvas'); return [c.width, c.height, document.body.classList.contains('pro')] }")
            self.assertEqual(got, [2048, 2048, True])
            browser.close()

    def test_a_study_group_locks_the_pro_edition_and_keeps_the_screen_clear(self):
        """工作坊那一组（2026-12-15）：组里锁专业版——浏览器里存的是日常版也照样进专业版，开关收起来；
        竖屏上研究员那一条只占一行；彩点不出场的组不放导览；不给看成长的组交画后没有「新徽章」卡和调试那一行。"""
        import os

        from artquest import study as study_mod
        shots = os.environ.get("ARTQUEST_SHOTS")
        gm = {"ui": "simple", "feedback_source": "none", "dialogue_mode": "none",
              "growth_display": "none", "gallery_display": "none", "edition": "pro", "scoring": "off"}
        self.assertEqual(study_mod.resolve_condition(group="none-such")["edition"], "")
        study_mod.save_study({"groups": {"gm": gm, "bad": {"edition": "huge"}}})
        before = self._ids()
        try:
            self.assertEqual(study_mod.resolve_condition(group="gm")["edition"], "pro")
            self.assertEqual(study_mod.resolve_condition(group="bad")["edition"], "")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome")
                page = browser.new_page(viewport={"width": 820, "height": 1180})
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.set_default_timeout(15000)
                # 没看过导览、浏览器里存的是日常版：两样都是工作坊里真会碰到的
                page.add_init_script("localStorage.setItem('artquest.acct_prompted','1'); localStorage.setItem('artquest.edition','daily');"
                                     "localStorage.setItem('artquest.canvas','1536x2048'); sessionStorage.setItem('artquest.entered','1');")
                page.goto(self.base + "/?study=1&group=gm&pid=T01")
                try:
                    page.wait_for_selector("#view-world:not(.hidden)", timeout=8000)
                    page.click("#btn-enter-world")
                except Exception:
                    pass
                page.wait_for_selector("#quest-grid .quest-card")
                page.wait_for_selector("#studybar:not(.hidden)")
                page.wait_for_timeout(700)
                self.assertTrue(page.is_hidden("#tour"), "彩点不出场的组不自动放导览")
                bar = page.eval_on_selector("#studybar", "e=>e.getBoundingClientRect().height")
                self.assertLess(bar, 44, "研究员那一条只占一行")
                self.assertRegex(page.inner_text("#study-seq"), r"^1 / \d+$")
                if shots:
                    page.screenshot(path=shots + "/gm_map.png")
                page.click('#tabbar [data-tab="me"]')
                page.wait_for_selector("#me-model", state="visible")
                self.assertTrue(page.is_hidden("#edition-box"), "锁住了就不摆开关")
                page.click('#tabbar [data-tab="map"]')
                page.eval_on_selector("#quest-grid .quest-card:not(.locked)", "e => e.click()")
                page.click("#btn-today")
                page.wait_for_selector("#canvas-modal:not(.hidden) .cv-tile")
                self.assertTrue(page.is_hidden("#cv-seg"))
                page.click("#canvas-go")
                page.wait_for_selector("#view-draw:not(.hidden)")
                got = page.evaluate("() => { const c = document.querySelector('#canvas'); return [c.width, c.height, document.body.classList.contains('pro')] }")
                self.assertEqual(got, [1536, 2048, True])
                self.assertEqual(page.evaluate("localStorage.getItem('artquest.edition')"), "daily", "锁不改学生自己存的那个")
                _, _, stroke = tb.ZoomKeepsStrokesInCanvasSpace._canvas_tools(page)
                for i in range(3):
                    stroke(200 + i * 150, 400 + (i % 2) * 300, 160, 120)
                # 右栏收起来：画布长高，四条边都在框里、框在屏幕里；「画好了」搬到 dock 上
                box = "() => { const c = document.querySelector('#canvas').getBoundingClientRect(), v = document.querySelector('#viewport').getBoundingClientRect(), d = document.querySelector('.dock').getBoundingClientRect(); return [c.left, c.top, c.right, c.bottom, v.left, v.top, v.right, v.bottom, d.top, d.bottom, innerWidth, innerHeight] }"
                h0 = page.evaluate(box)
                if shots:
                    page.screenshot(path=shots + "/gm_draw_open.png")
                page.click("#btn-brief")
                page.wait_for_timeout(400)
                h1 = page.evaluate(box)
                if shots:
                    page.screenshot(path=shots + "/gm_draw_closed.png")
                self.assertTrue(page.is_hidden("#view-draw .brief"))
                self.assertGreater(h1[3] - h1[1], (h0[3] - h0[1]) * 1.2, "竖屏上收起右栏画布应该明显变大")
                for i in range(4):
                    self.assertAlmostEqual(h1[i], h1[i + 4], delta=1.5, msg="画布的边要贴着框，不能被切")
                self.assertLessEqual(h1[7], h1[8] + 1, "画布不压到 dock 上")
                self.assertLessEqual(h1[9], h1[11] + 1, "dock 还在屏幕里")
                for i in range(3):
                    stroke(300 + i * 150, 1200 + (i % 2) * 300, 160, 120)
                self.assertTrue(page.is_visible("#btn-submit-dock"))
                page.evaluate("ArtLog.flush()")
                page.wait_for_timeout(1200)
                page.click("#btn-submit-dock")
                for sel in ("#btn-skip-revise", "#btn-survey-skip"):
                    try:
                        page.wait_for_selector(sel + ":visible", timeout=4000)
                        page.click(sel)
                    except Exception:
                        pass
                page.wait_for_selector("#view-final:not(.hidden)", timeout=30000)
                page.wait_for_timeout(1500)
                if shots:
                    page.screenshot(path=shots + "/gm_final.png", full_page=True)
                self.assertTrue(page.is_hidden("#badges-card"), "不给看成长的组没有「新徽章」卡")
                self.assertTrue(page.is_hidden("#final-meta"), "调试那一行不摆给被试")
                self.assertTrue(page.is_hidden("#final-scores"))
                self.assertEqual(errors, [])
                browser.close()
            metas = [self._get(f"/api/sessions/{sid}") for sid in self._ids() - before]
            metas = [m for m in metas if (m.get("participant") or {}).get("participant_id") == "T01" and m.get("status") == "done"]
            self.assertEqual(len(metas), 1)
            meta = metas[0]
            self.assertEqual((meta.get("condition") or {}).get("edition"), "pro")
            self.assertEqual((meta.get("canvas") or {}).get("edition"), "pro")
            # 这一组不打分：画照存，没有一次评分调用，记录里写明是 off（不是失败）
            self.assertEqual(meta["before"]["scores"]["backend"], "off")
            self.assertEqual(meta["before"]["scores"]["dims"], {})
            self.assertEqual([c for c in (meta.get("calls") or []) if c.get("purpose") == "score"], [])
            self.assertLessEqual(set(meta["qc"]["failed"]), {"duration_plausible"})     # 测试里只画了十几秒
        finally:
            study_mod.save_study({"groups": {}})

    def test_the_side_panel_folds_away_in_landscape_too(self):
        """横屏：收起右栏后只剩细条和画布两列，画布不被切、dock 在屏幕里；再点一下右栏回来；刷新后还记得。"""
        import os
        shots = os.environ.get("ARTQUEST_SHOTS")
        box = ("() => { const c = document.querySelector('#canvas').getBoundingClientRect(), v = document.querySelector('#viewport').getBoundingClientRect(),"
               " d = document.querySelector('.dock').getBoundingClientRect(); return [c.left, c.top, c.right, c.bottom, v.left, v.top, v.right, v.bottom, d.top, d.bottom, innerWidth, innerHeight] }")
        for size, view in (("1536x2048", (1194, 834)), ("2732x2048", (1194, 750))):
            with self.subTest(canvas=size), sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome")
                page = browser.new_page(viewport={"width": view[0], "height": view[1]})
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                self._paint(page, size)
                a = page.evaluate(box)
                page.click("#btn-brief")
                page.wait_for_timeout(400)
                b = page.evaluate(box)
                if shots:
                    page.screenshot(path=f"{shots}/brief_off_{size}.png")
                self.assertTrue(page.is_hidden("#view-draw .brief"))
                self.assertTrue(page.is_visible("#btn-submit-dock"))
                self.assertGreaterEqual(b[2] - b[0], a[2] - a[0] - 1, "收起右栏画布不该变小")
                for i in range(4):
                    self.assertAlmostEqual(b[i], b[i + 4], delta=1.5, msg="画布的边要贴着框，不能被切")
                self.assertLessEqual(b[7], b[8] + 1)
                self.assertLessEqual(b[9], b[11] + 1, "dock 还在屏幕里")
                self.assertEqual(page.evaluate("localStorage.getItem('artquest.brief_off')"), "1")
                page.click("#btn-brief")
                page.wait_for_timeout(300)
                self.assertTrue(page.is_visible("#view-draw .brief"))
                self.assertTrue(page.is_hidden("#btn-submit-dock"))
                c = page.evaluate(box)
                for i in range(4):
                    self.assertAlmostEqual(c[i], a[i], delta=1.5, msg="展开后回到原样")
                self.assertEqual(errors, [])
                browser.close()

    @unittest.skipUnless(shutil.which("node"), "重放要 Node")
    def test_a_real_pen_goes_through_the_pressure_curve_and_replays_pixel_for_pixel(self):
        """真笔的力度过一道曲线再给引擎（轻轻画也出墨）：曲线跟着每一笔记进日志，points 里还是原始读数；
        按日志重放和屏幕逐像素一致；同样的力度，过了曲线的那一笔墨更多。鼠标画的没有这一项。"""
        from artquest import reconstruct as rc
        pen = """async ([y, curve]) => {
          localStorage.setItem('artquest.pen_curve2', String(curve));
          const c = document.querySelector('#canvas'), r = c.getBoundingClientRect();
          c.setPointerCapture = () => {}; c.releasePointerCapture = () => {};      // 造出来的指针没法被捕获，真笔可以
          const at = (cx, cy) => [r.left + cx * r.width / c.width, r.top + cy * r.height / c.height];
          const fire = (type, cx, cy, p) => { const [x, y2] = at(cx, cy);
            c.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'pen', isPrimary: true, bubbles: true, cancelable: true,
              clientX: x, clientY: y2, pressure: p, tiltX: 20, tiltY: 10, buttons: type === 'pointerup' ? 0 : 1 })); };
          fire('pointerdown', 150, y, 0.2);
          // iPad 的 Safari 会把同一批采样连着交两次：每个点发两遍，记下来的只能有一遍
          for (let i = 1; i <= 30; i++) { for (let k = 0; k < 2; k++) fire('pointermove', 150 + i * 25, y + (i % 2) * 3, 0.15 + 0.01 * (i % 20)); await new Promise(f => setTimeout(f, 4)); }
          fire('pointerup', 900, y, 0);
        }"""
        before = self._ids()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            _, _, stroke = self._paint(page)
            page.click('#tools [data-tool="ink"]')
            page.evaluate(pen, [200, 0])          # 原样
            page.evaluate(pen, [450, 1])          # 开方
            page.evaluate("localStorage.removeItem('artquest.pen_curve2')")
            page.evaluate(pen.replace("localStorage.setItem('artquest.pen_curve2', String(curve));", ""), [620, 0])   # 没设过：默认那一档（2）
            stroke(200, 800, 300, 40)             # 鼠标
            page.wait_for_timeout(300)
            ink = page.evaluate("""() => { const c = document.querySelector('#canvas'), x = c.getContext('2d');
              const dark = (y0, y1) => { const d = x.getImageData(0, y0, c.width, y1 - y0).data; let n = 0; for (let i = 0; i < d.length; i += 4) n += 255 - d[i]; return n; };
              return [dark(120, 300), dark(370, 550), dark(552, 720)]; }""")
            self.assertGreater(ink[1], ink[0] * 1.4, "过了曲线，同样的力度墨更多")
            self.assertGreater(ink[2], ink[1] * 1.15, "默认那一档比开方再省力")
            shot = page.evaluate("document.querySelector('#canvas').toDataURL('image/png')")
            page.evaluate("ArtLog.flush()")
            page.wait_for_timeout(1500)
            self.assertEqual(errors, [])
            browser.close()
        sid = (self._ids() - before).pop()
        from artquest.config import SESSIONS_DIR
        from artquest.storage import session_strokes
        d = SESSIONS_DIR / sid
        strokes = session_strokes(d)
        self.assertEqual([s.get("pcurve") for s in strokes], [None, 1.0, 2.0, None])
        self.assertEqual([s["pointer"] for s in strokes], ["pen", "pen", "pen", "mouse"])
        self.assertAlmostEqual(strokes[1]["points"][0][3], 0.2, places=3, msg="记下来的力度是原始读数，不是过了曲线的")
        self.assertEqual(len(strokes[0]["points"]), 31, "重复交来的采样只记一遍（落笔 1 + 移动 30）")
        xs = [p[0] for p in strokes[0]["points"]]
        self.assertEqual(xs, sorted(xs), "笔尖没有往回跳")
        ts = [p[2] for p in strokes[0]["points"]]
        self.assertEqual(ts, sorted(ts))
        old = rc.replay_enabled
        rc.replay_enabled = lambda: True
        try:
            built = rc.rebuild(d)
        finally:
            rc.replay_enabled = old
        self.assertEqual(built["replayed"], "node")
        screen = Image.open(io.BytesIO(base64.b64decode(shot.split(",")[1]))).convert("RGB")
        self.assertIsNone(ImageChops.difference(screen, built["image"].convert("RGB")).getbbox(), "重放和屏幕差了像素")

    def test_fit_this_screen_makes_a_canvas_the_shape_of_the_room_it_gets(self):
        """选画布里的「贴合屏幕」：画布的形状就是画画屏留给它的那块地方，进去之后上下左右都摆满。"""
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1194, "height": 802}, device_scale_factor=2)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.set_default_timeout(15000)
            page.add_init_script("localStorage.setItem('artquest.edition','pro'); localStorage.setItem('artquest.tour/2','1'); localStorage.setItem('artquest.acct_prompted','1');"
                                 "localStorage.setItem('artquest.brief_off','1')")
            page.goto(self.base)
            page.wait_for_selector("#view-world:not(.hidden)", timeout=8000)
            page.click("#btn-enter-world")
            page.wait_for_selector("#quest-grid .quest-card")
            page.click("#quest-grid .quest-card")
            page.click("#btn-today")
            page.wait_for_selector("#canvas-modal:not(.hidden) .cv-tile")
            page.click('.cv-tile[data-v="fit"]')
            self.assertEqual(page.eval_on_selector_all(".cv-tile.on", "e=>e.map(x=>x.dataset.v)"), ["fit"])
            page.click("#canvas-go")
            page.wait_for_selector("#view-draw:not(.hidden)")
            page.wait_for_timeout(300)
            m = page.evaluate("""() => { const c = document.querySelector('#canvas'), r = c.getBoundingClientRect(), s = document.querySelector('#view-draw .stage').getBoundingClientRect(),
              d = document.querySelector('.dock').getBoundingClientRect(); return { cw: c.width, ch: c.height, w: r.width, h: r.height, sw: s.width, top: r.top, dockTop: d.top, dockBottom: d.bottom, ih: innerHeight }; }""")
            self.assertGreater(m["w"], 1194 * 0.8, "横屏收起右栏，画布该占掉大半个屏宽")
            self.assertGreater(m["cw"], m["w"] * 1.5, "像素按屏幕密度给，不是按 CSS 尺寸")
            self.assertLess(m["dockTop"] - (m["top"] + m["h"]), 30, "画布底边贴着 dock")
            self.assertLessEqual(m["dockBottom"], m["ih"] + 1)
            self.assertEqual(errors, [])
            browser.close()

    def test_a_submit_cut_off_mid_upload_is_sent_again_without_asking(self):
        """交画时连接断了一下（真机上第一次上传常被掐）：自己再传，不弹「提交失败」；
        第一次其实交成了、只是回信丢了的那种，重传碰到 409，把结果取回来接着走。"""
        for lose in ("request", "response"):
            with self.subTest(lose=lose), sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome")
                page = browser.new_page(viewport={"width": 1366, "height": 900})
                errors, dialogs, seen = [], [], []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("dialog", lambda d: (dialogs.append(d.message), d.accept()))
                _, _, stroke = self._paint(page)
                for i in range(5):
                    stroke(200 + i * 120, 300 + (i % 2) * 200, 200, 90)

                def cut(route):
                    seen.append(1)
                    if len(seen) > 1:
                        return route.continue_()
                    if lose == "response":
                        route.fetch()             # 服务器收到了、也处理了，回信没到
                    route.abort("connectionreset")
                page.route("**/submit", cut)
                page.click("#btn-submit")
                page.wait_for_selector("#view-survey:not(.hidden)", timeout=30000)
                self.assertEqual(dialogs, [], "不该弹提交失败")
                self.assertEqual(len(seen), 2)
                self.assertEqual(errors, [])
                browser.close()

    def test_leaving_without_saving_goes_back_at_once(self):
        """「不保存，直接切换」：马上回任务页，不等服务器；那张画在后台标成放弃，不算完成。"""
        before = self._ids()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            _, _, stroke = self._paint(page)
            for i in range(3):
                stroke(200 + i * 120, 300, 200, 90)
            held = []
            page.route("**/abandon", lambda route: (held.append(route), None)[1])      # 服务器迟迟不回
            page.click("#btn-back-draw")
            page.click("#btn-leave-drop")
            page.wait_for_selector("#view-quest:not(.hidden)", timeout=1500)
            self.assertTrue(page.is_hidden("#overlay") if page.query_selector("#overlay") else True)
            page.wait_for_timeout(1500)
            self.assertEqual(len(held), 1, "招呼还是要打的，只是不让人等")
            held[0].continue_()
            page.wait_for_timeout(1200)
            self.assertEqual(errors, [])
            browser.close()
        sid = (self._ids() - before).pop() if (self._ids() - before) else None
        metas = [self._get(f"/api/sessions/{i}") for i in ([sid] if sid else [])]
        self.assertTrue(metas, "画过的不删，标成放弃")
        self.assertEqual(metas[0]["status"], "abandoned")

    def test_the_pro_edition_skips_scoring_and_asks_a_skippable_self_rating(self):
        """专业版交了画不打分、不出反馈，直接到一张自评；自评可以整张跳过，也可以答。"""
        import os
        shots = os.environ.get("ARTQUEST_SHOTS")
        for answer in (False, True):
            before = self._ids()
            with self.subTest(answer=answer), sync_playwright() as pw:
                browser = pw.chromium.launch(channel="chrome")
                page = browser.new_page(viewport={"width": 1194, "height": 834})
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                _, _, stroke = self._paint(page)
                for i in range(5):
                    stroke(200 + i * 120, 300 + (i % 2) * 200, 200, 90)
                page.click("#btn-submit")
                page.wait_for_selector("#view-survey:not(.hidden)", timeout=30000)
                self.assertTrue(page.is_hidden("#view-result"), "没有打分和反馈那一屏")
                self.assertEqual(page.locator("#survey .sq").count(), 3)
                self.assertTrue(page.is_visible("#btn-survey-skip"))
                if shots and not answer:
                    page.screenshot(path=shots + "/pro_self_rating.png")
                if answer:
                    page.click('#survey .sq[data-key="confidence"] button[data-v="4"]')
                    page.click("#btn-survey-submit")
                else:
                    page.click("#btn-survey-skip")
                page.wait_for_selector("#view-final:not(.hidden)", timeout=15000)
                page.wait_for_timeout(800)
                self.assertTrue(page.is_hidden("#final-scores") or page.inner_text("#final-scores").strip() == "")
                self.assertEqual(errors, [])
                browser.close()
            meta = self._get(f"/api/sessions/{(self._ids() - before).pop()}")
            self.assertEqual(meta["status"], "done")
            self.assertEqual(meta["condition"]["scoring"], "off")
            self.assertEqual(meta["condition"]["feedback_source"], "none")
            self.assertEqual(meta["before"]["scores"]["backend"], "off")
            self.assertEqual([c for c in (meta.get("calls") or []) if c.get("purpose") in ("score", "review")], [])
            if answer:
                self.assertEqual(((meta.get("questionnaire") or {}).get("answers") or meta.get("questionnaire") or {}).get("confidence"), 4)

    def test_the_daily_edition_is_untouched(self):
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel="chrome")
            page = browser.new_page(viewport={"width": 1366, "height": 900})
            page.add_init_script("localStorage.setItem('artquest.canvas','2048x2048')")   # 只有专业版认这个
            tb.ZoomKeepsStrokesInCanvasSpace._start(self, page, "")
            got = page.evaluate("""() => { const c = document.querySelector('#canvas');
                return [c.width, c.height, document.body.classList.contains('pro'),
                        [...document.querySelectorAll('#tools button')].map(b => b.dataset.tool).join(),
                        document.querySelector('#btn-layers').classList.contains('hidden')] }""")
            browser.close()
        self.assertEqual(got, [1024, 704, False, "pencil,brush,marker,eraser", True])


if __name__ == "__main__":
    unittest.main()
