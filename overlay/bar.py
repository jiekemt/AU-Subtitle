# -*- coding: utf-8 -*-
"""AU 书签条：压在时间轴窗口顶端的一条可点击时间轴。

面板通过 stdin 逐行发 JSON：
  {"cmd":"init","dy":57,"h":29,"alpha":0,"font":14,"sr":48000}
  {"cmd":"items","list":[{"t0":1.2,"t1":3.4,"kind":"seg|dup|breath","text":"...","sel":0}]}
  {"cmd":"frame","sr":48000,"dur":<采样点>,"vi":<视图起点>,"vl":<视图长度>}
本进程向 stdout 逐行打：
  {"click":12.345}              用户点了书签条上的某个时间
  {"geo":[w,h],"scale":1.25}    布局变化（调试用）

位置：时间轴窗口顶端（概览条下、时间标尺上）。窗口不可点击穿透，
点一下就能把播放头跳到对应时间——这是它取代 marker 的核心交互。

时间→像素直接读 AU 进程内存里的「选区 / 视图」记录（见 au_mem.py），
视图起点/长度是精确的采样点，所以缩放、滚动、翻页都不需要重新标定，也不会漂；
面板每 200 ms 也发一份同样的视图参数（state.txt 快照），内存读不到时用它。

书签条不画播放头（Audition 自己那条红线就够了），所以这里不再需要播放时间：
1.2.0 起没有截图找播放头的兜底标定，也没有面板喂 t 的通道。
"""
import sys, os, json, math, time, queue, threading, ctypes
import ctypes.wintypes as wt
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import winutil as ov
# 面板通过 stdin 写 UTF-8 JSON，本进程也按 UTF-8 回话。
# 这段原来藏 overlay.py 的模块级（浮窗进程自己的设置，import 时顺手替 bar 也设了）；
# 1.2.0 删掉 overlay.py 后必须在这里显式设一次，否则 stdin 按系统代码页(GBK)解码，
# 书签条上的中文就会变成一堆随机汉字。
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass
try:
    import au_mem
except Exception:
    au_mem = None

u = ctypes.windll.user32
k = ctypes.windll.kernel32
g = ctypes.windll.gdi32

TITLE = "AU Bookmark Bar"
_OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "out")
DEVLOG = os.path.join(_OUT, "bar_dev.log")
RCAL_CMD = os.path.join(_OUT, "recal_cmd.json")   # 面板 → 这里：重新校准内存定位
RCAL_RES = os.path.join(_OUT, "recal_res.json")   # 这里 → 面板：校准结果
# 记住「上次认定哪一路是播放头」，重启后暂停态不会退回旧光标位置


def dbg(*a):
    try:
        if os.path.getsize(DEVLOG) > 2 * 1024 * 1024:
            os.remove(DEVLOG)
    except Exception:
        pass
    try:
        with open(DEVLOG, "a", encoding="utf-8") as f:
            f.write("%.2f %s\n" % (time.time() % 100000, " ".join(str(x) for x in a)))
    except Exception:
        pass


WS_POPUP = ov.WS_POPUP
WS_EX_LAYERED = ov.WS_EX_LAYERED
WS_EX_TOPMOST = ov.WS_EX_TOPMOST
WS_EX_NOACTIVATE = ov.WS_EX_NOACTIVATE
WS_EX_TOOLWINDOW = ov.WS_EX_TOOLWINDOW
PM_REMOVE = 1
# 自绘窗口必须用自己的窗口类：'STATIC' 类的 WM_NCHITTEST 返回 HTTRANSPARENT，
# 真实鼠标点击会穿透到下层窗口（PostMessage 能收到、SendInput 收不到）。
BAR_CLASS = "AUBookmarkBarClass"
_WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_longlong, ctypes.c_void_p, ctypes.c_uint,
                              ctypes.c_ulonglong, ctypes.c_longlong)
WM_LBUTTONDOWN = 0x0201
WM_LBUTTONUP = 0x0202
WM_RBUTTONDOWN = 0x0204
DT_LEFT = 0
DT_VCENTER = 4
DT_SINGLELINE = 0x20
DT_NOPREFIX = 0x800
DT_END_ELLIPSIS = 0x8000

COL = {
    "seg": (74, 163, 255),
    "dup": (255, 82, 82),
    "breath": (226, 194, 92),
}
BG = (11, 12, 16)
# 选中底：跟面板列表一致 —— --panel(#26272B) 上叠 .seg-cursor 的半透明色（按条目种类）
PANEL_BG = (0x26, 0x27, 0x2B)
SEL_TINT = {
    "seg": ((74, 158, 255), 0.13),
    "dup": ((255, 82, 82), 0.14),
    "breath": ((226, 194, 92), 0.14),
}
LANE_TOP_DIP = 32.0     # 从编辑器顶部到 marker 标签行
SEL_TAU = 0.045         # 选中状态过渡的时间常数（秒），约 3τ≈135ms 到位
# 选中底的填充不透明度：留出 45% 的透光，Audition 自己的播放指示器（红线）才能透过来
SEL_FILL_A = 0.55
LANE_H_DIP = 24.0

# 时间轴映射（实测 AU 26.0.0.56 @125% DPI）：
#   x(从编辑器内区左边算) = X0 + (采样点 - viewStart) * W / viewLen
# W = 内区宽 - 88*DPI（右侧振幅刻度/工具区占掉的宽度），X0 ≈ 0.9px。
# 书签条窗口左边比内区左边多 8px，所以窗口内坐标还要减 8。
MAP_RIGHT_DIP = 88.0
MAP_X0 = 8.9          # 视图起点相对编辑器内区左边的像素偏移
BAR_LEFT_PAD = 8
EMPTY_GAP = 0.14        # 列表空时降到约 7 fps（没有书签可画，50 fps 空转纯浪费）
PANE_TTL = 0.25         # au_panes() 的结果缓存（0.73 ms/次，窗口几何不会 20 ms 一变）


def kill_stale():
    return ov.kill_stale(TITLE)


def _blend(img, x0, y0, x1, y1, rgb, a):
    """把不透明色 rgb(RGB 顺序) 按 alpha a 混进预乘 BGRA 背景图 img。"""
    if a <= 0.002:
        return
    x0 = max(0, int(x0))
    y0 = max(0, int(y0))
    x1 = min(img.shape[1], int(x1))
    y1 = min(img.shape[0], int(y1))
    if x1 <= x0 or y1 <= y0:
        return
    al = min(1.0, float(a))
    sub = img[y0:y1, x0:x1, :]
    sub[:, :, 0] = sub[:, :, 0] * (1.0 - al) + rgb[2] * al
    sub[:, :, 1] = sub[:, :, 1] * (1.0 - al) + rgb[1] * al
    sub[:, :, 2] = sub[:, :, 2] * (1.0 - al) + rgb[0] * al
    sub[:, :, 3] = sub[:, :, 3] * (1.0 - al) + 255.0 * al


def _mixref(a, b, w):
    """两个 COLORREF(0x00BBGGRR) 按 w 混合，用于文字/划线颜色过渡。

    注意 COLORREF 的排列是 0x00BBGGRR：最低字节是 R、最高字节是 B。
    这里必须按字节所在的位置各自插值——早先版本把 R 和 B 的位置写反了，
    结果所有非白色目标都被换成了「红蓝对调」的颜色（蓝句变橙、气口变浅蓝）。
    """
    rr = (a & 255) + (((b & 255) - (a & 255)) * w)
    gg = ((a >> 8) & 255) + ((((b >> 8) & 255) - ((a >> 8) & 255)) * w)
    bb = ((a >> 16) & 255) + ((((b >> 16) & 255) - ((a >> 16) & 255)) * w)
    return (int(round(rr)) & 255) | ((int(round(gg)) & 255) << 8) | ((int(round(bb)) & 255) << 16)


def draw_bar(w, h, items, sel, offset, scale, font_px, radius, alpha_bg, selw=None):
    """返回预乘 alpha 的 BGRA 图。"""
    img = np.zeros((h, w, 4), np.float32)
    pa = alpha_bg / 255.0
    img[:, :, 0] = BG[2] * pa
    img[:, :, 1] = BG[1] * pa
    img[:, :, 2] = BG[0] * pa
    img[:, :, 3] = pa * 255.0

    hdcs = u.GetDC(None)
    hdc = g.CreateCompatibleDC(hdcs)
    hbmp, bits = ov.make_dib(hdc, w, h)
    old = g.SelectObject(hdc, hbmp)

    font = ov.make_font(font_px, False)
    oldf = g.SelectObject(hdc, font)
    g.SetBkMode(hdc, 1)

    # 注意：这里曾经在最后一行画一条 1px 的 #202020 深灰线（当作跟波形区的分界），
    # 但那条线是固定不透明色，透明度调低时它反而最显眼，像贴在条子底下的一道灰边。
    # 现在整条完全由底色 + 预乘 alpha 决定，跟 AU 界面无缝贴在一起。

    for ii, it in enumerate(items):
        x0 = int(round(offset + scale * float(it["t0"])))
        x1 = int(round(offset + scale * float(it["t1"])))
        if x1 <= 0 or x0 >= w:
            continue
        if x1 - x0 < 2:
            x1 = x0 + 2
        bx0 = max(0, x0)
        bx1 = min(w, x1)
        kind = it.get("kind", "seg")
        cutp = bool(it.get("cut"))
        dup_cut = cutp and kind == "dup"   # 重复句 + 待剪：跟列表一样「暗红文字 + 灰划线」
        c = COL.get(kind, COL["seg"])
        if cutp:
            # 待剪：色条压成灰；重复句保留暗红，一眼还能看出它是重复补录
            c = (112, 56, 56) if dup_cut else (128, 128, 128)
        color = (c[2] << 16) | (c[1] << 8) | c[0]
        if selw is not None and ii < len(selw):
            ws = max(0.0, min(1.0, float(selw[ii])))
        else:
            ws = 1.0 if it.get("sel") else 0.0
        top = 3
        bot = h - 3
        if ws > 0.002:
            # 选中底：跟面板列表一致（--panel + .seg-cursor 的 13~14% 种类色），按权重淡入
            tn, ta = SEL_TINT.get(kind, SEL_TINT["seg"])
            sb = tuple(int(PANEL_BG[i] * (1 - ta) + tn[i] * ta) for i in range(3))
            # 半透明填充：整块压不透明会把 AU 自带的播放指示器红线盖住
            _blend(img, bx0, top, bx1, bot, sb, ws * SEL_FILL_A)
            # 选中描边：上下左右四条 1px（颜色用条目自己的种类色，保持「蓝句/红重复/灰待剪」的区分）
            _blend(img, bx0, top, bx1, top + 1, c, ws)                            # 上
            _blend(img, bx0, bot - 1, bx1, bot, c, ws)                            # 下
            _blend(img, bx0, top, bx0 + 1, bot, c, ws)                            # 左
            _blend(img, max(bx0, bx1 - 1), top, bx1, bot, c, ws)                  # 右
        if ws < 0.998:
            # 未选中时的左侧 2px 种类色条；被选中后随权重淡出（选中态改用描边）
            _blend(img, bx0, top, min(bx0 + 2, bx1), bot, c, 1.0 - ws)
        txt = str(it.get("text") or "")
        if txt and bx1 - bx0 >= 14:
            if cutp:
                if dup_cut:
                    # COLORREF = 0x00BBGGRR：#FF8A8A（选中，压在暗红底上够亮）/ #703434（未选中）
                    g.SetTextColor(hdc, _mixref(0x00343470, 0x008A8AFF, ws))
                else:
                    g.SetTextColor(hdc, _mixref(0x00909090, 0x00D0D0D0, ws))
            else:
                g.SetTextColor(hdc, _mixref(color, 0x00FFFFFF, ws))
            rc = wt.RECT(bx0 + 4, 0, bx1 - 2, h)
            u.DrawTextW(hdc, txt, -1, ctypes.byref(rc), DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS)
            if cutp:
                # 删除线：横穿文字中线，跟列表里的「划线 + 变灰」对应
                my = h // 2
                lc = _mixref(0x009A9A9A, 0x00C0C0C0, ws) if dup_cut else 0x00B0B0B0
                br = g.CreateSolidBrush(lc)
                u.FillRect(hdc, ctypes.byref(wt.RECT(bx0 + 3, my, bx1 - 3, my + 1)), br)
                g.DeleteObject(br)

    # 播放指示器不画：用户把书签条透明度调低，直接看 Audition 波形上自带的那条红线

    g.GdiFlush()
    raw = ctypes.string_at(bits, w * h * 4)
    ink = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 4).astype(np.float32)
    g.SelectObject(hdc, oldf)
    g.DeleteObject(font)
    g.SelectObject(hdc, old)
    g.DeleteObject(hbmp)
    g.DeleteDC(hdc)
    u.ReleaseDC(None, hdcs)

    lum = ink[:, :, :3].max(axis=2) / 255.0
    out = np.empty((h, w, 4), np.float32)
    out[:, :, :3] = ink[:, :, :3] + img[:, :, :3] * (1.0 - lum[:, :, None])
    out[:, :, 3] = lum * 255.0 + img[:, :, 3] * (1.0 - lum)
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def main():
    # 单实例：面板被重载多次时会有多个进程抢着画同一条书签条
    k.CreateMutexW(None, False, "AUBookmarkBar_v1")
    if k.GetLastError() == 183:
        print("already running", flush=True)
        return 43

    line_q = queue.Queue()

    def reader():
        for line in sys.stdin:
            line = line.strip()
            if line:
                line_q.put(line)
        line_q.put(None)

    threading.Thread(target=reader, daemon=True).start()

    st = {"dy": 57, "h": LANE_H_DIP, "alpha": 0, "font": 14, "sr": 0, "dur": 0}
    items = []
    scale = None            # 秒 -> 像素
    offset = None           # t=0 的窗口内 x
    xoff = MAP_X0 - BAR_LEFT_PAD
    view = {"start": 0, "len": 0}
    mem = au_mem.Reader(log=dbg) if au_mem else None
    mem_bad = 0
    geo = None
    last_paint_key = None
    click_t = None
    last_log = 0.0
    recal_at = 0.0          # 上次看「重新校准」命令文件的时刻
    sel_sig = None          # 上一次上报给面板的选区（采样点），变了才发
    selw = {}               # 选中权重动画：key(种类,t0,t1) -> 0..1
    last_paint_t = None     # 上一次算权重动画的时刻
    # 面板随 frame 发来的 [视图起点, 视图长度, 收到时刻]（书签条唯一的映射依据）
    fview = [0, 0, 0.0]

    dbg("start pid=%d mem=%s noborder" % (os.getpid(), "on" if mem else "off"))
    n = kill_stale()
    if n:
        print("[bar] killed stale instance(s): %d" % n, flush=True)
    # 注册自己的窗口类（DefWindowProc 的 WM_NCHITTEST 返回 HTCLIENT → 能收到真实点击）
    class WNDCLASSW(ctypes.Structure):
        _fields_ = [("style", ctypes.c_uint), ("lpfnWndProc", _WNDPROC),
                    ("cbClsExtra", ctypes.c_int), ("cbWndExtra", ctypes.c_int),
                    ("hInstance", ctypes.c_void_p), ("hIcon", ctypes.c_void_p),
                    ("hCursor", ctypes.c_void_p), ("hbrBackground", ctypes.c_void_p),
                    ("lpszMenuName", ctypes.c_wchar_p), ("lpszClassName", ctypes.c_wchar_p)]
    u.DefWindowProcW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_ulonglong, ctypes.c_longlong]
    u.DefWindowProcW.restype = ctypes.c_longlong
    u.RegisterClassW.argtypes = [ctypes.c_void_p]
    u.RegisterClassW.restype = ctypes.c_ushort
    k32 = ctypes.windll.kernel32   # GetModuleHandleW 在 kernel32（别叫 k：main 里的互斥体也用了 k）
    k32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
    k32.GetModuleHandleW.restype = ctypes.c_void_p
    u.CreateWindowExW.argtypes = [ctypes.c_ulong, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_ulong,
                                  ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                  ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    u.CreateWindowExW.restype = ctypes.c_void_p
    WNDPROC_FN = _WNDPROC(lambda h, m, w, l: u.DefWindowProcW(h, m, w, l))
    wc = WNDCLASSW()
    wc.style = 0
    wc.lpfnWndProc = WNDPROC_FN
    wc.hInstance = k32.GetModuleHandleW(None)
    wc.lpszClassName = BAR_CLASS
    if not u.RegisterClassW(ctypes.byref(wc)):
        dbg("RegisterClassW failed err=%d (可能已注册)" % ctypes.get_last_error())
    hwnd = u.CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        BAR_CLASS, TITLE, WS_POPUP, 0, 0, 10, 10, None, None, None, None)
    print("[bar] ready hwnd=%s" % hwnd, flush=True)

    shown = False
    pane_cache = [0.0, None]      # [时刻, au_panes 结果]；None = 还没算过或上次没找到 AU
    while True:
        # ---- 收命令 ----
        while True:
            try:
                line = line_q.get_nowait()
            except queue.Empty:
                break
            if line is None:
                dbg("stdin EOF -> exit")
                u.DestroyWindow(hwnd)
                return
            try:
                o = json.loads(line)
            except Exception:
                continue
            cmd = o.get("cmd")
            if cmd == "quit":
                u.DestroyWindow(hwnd)
                return
            if cmd in ("init", "style"):
                for kk in ("dy", "h", "alpha", "font"):
                    if kk in o:
                        st[kk] = o[kk]
                if o.get("sr"):
                    st["sr"] = int(o["sr"])
                if o.get("dur"):
                    st["dur"] = float(o["dur"])
            elif cmd == "items":
                items = o.get("list") or []
                last_paint_key = None
            elif cmd == "frame":
                # 1.2.0 起 frame 只带视图参数：书签条不画播放指示线，用不上播放头时间。
                if o.get("sr"):
                    st["sr"] = int(o["sr"])
                if o.get("dur"):
                    st["dur"] = float(o["dur"])
                if o.get("vi") is not None and o.get("vl"):
                    fview[0] = int(o["vi"])
                    fview[1] = int(o["vl"])
                    fview[2] = time.time()

        now = time.time()
        # ---- 空列表：没有书签可画，彻底歇着 ----
        # 面板清空列表时会发 items=[]。这条路径把窗口藏起来并跳过几何/视图/内存读取：
        # 50 fps 空转实测要 ~4% 单核（大头是 au_panes 0.73 ms/次），降到 7 fps 后接近 0。
        if not items:
            if shown:
                u.ShowWindow(hwnd, 0)
                shown = False
            time.sleep(EMPTY_GAP)
            continue
        # ---- 几何 ----
        # au_panes 每帧要枚举 AU 窗口 + 查进程名（0.73 ms）；窗口位置不会 20 ms 一变，缓存 0.25 s。
        panes = pane_cache[1]
        if panes is None or (now - pane_cache[0]) > PANE_TTL:
            panes = ov.au_panes()
            pane_cache[0] = now
            pane_cache[1] = panes if panes else None
        if not panes:
            if shown:
                u.ShowWindow(hwnd, 0)
                shown = False
            time.sleep(0.05)
            continue
        au, ed, inner = panes
        il, it, iw, ih = inner
        sc = ov.dpi_scale(au)
        # 右端对齐 AU 波形/标尺的实际显示范围（时间轴右界 = 内区宽 - 88dip），不再压到 dB 刻度上
        W = max(240, int(round(xoff + (iw - MAP_RIGHT_DIP * sc))))
        H = max(18, int(round(float(st["h"]) * sc)))
        X = il + BAR_LEFT_PAD
        Y = it + int(round(LANE_TOP_DIP * sc)) + int(st["dy"])
        if geo != (X, Y, W, H):
            geo = (X, Y, W, H)
            u.SetWindowPos(hwnd, -1, X, Y, W, H, 0x10 | 0x40)
            print(json.dumps({"geo": [W, H], "scale": round(sc, 2)}), flush=True)
            last_paint_key = None

        # ---- 面板「重新校准」：丢掉旧基址、全量重扫一次（换文档/重启 AU 后不跟随就用它）----
        if mem is not None and now - recal_at > 0.25:
            recal_at = now
            req = None
            try:
                with open(RCAL_CMD, "r", encoding="utf-8") as f:
                    req = json.load(f)
            except (OSError, ValueError):
                req = None
            if req is not None:
                try:
                    os.remove(RCAL_CMD)
                except OSError:
                    pass
                t0 = time.time()
                r = mem.recal()
                r["ts"] = req.get("ts") or int(time.time() * 1000)
                r["sr"] = int(st["sr"] or 0)
                r["dur"] = st["dur"]
                r["wall"] = int((time.time() - t0) * 1000)
                try:
                    tmp = RCAL_RES + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as f:
                        json.dump(r, f)
                    os.replace(tmp, RCAL_RES)
                except OSError:
                    pass
                dbg("recal ok=%s base=%s wall=%dms" % (r.get("ok"), r.get("base"), r["wall"]))

        # ---- 映射：读 AU 内存里的视图参数（0.01ms）----
        sr = int(st["sr"] or 0)
        mst = None
        if mem is not None and sr > 0:
            mst = mem.state()
            # 多文档时可能读到别的文档的视图（长度对不上），丢掉这帧。
            # 同时把记录基址扔掉：不扔的话每一帧都能“成功”读到旧文档那份记录，
            # 永远不会重扫 —— 换文档后书签条一直映射不出坐标（点哪儿都没反应，
            # 实测要等十几秒到一分钟，直到面板的 frame 视图重新接上）。
            if mst and float(st["dur"] or 0) > 0 and mst["viewEnd"] > float(st["dur"]) * sr * 1.01:
                mst = None
                try:
                    mem.base = None
                    mem.t_rescan = 0.0
                except Exception:
                    pass
        fok = fview[2] > 0 and (now - fview[2]) < 0.3 and fview[1] > 0
        if fok and st["dur"] > 0 and (fview[0] + fview[1]) > st["dur"] * sr * 1.01:
            fok = False       # 面板那份视图是别的文档的，别用
        if fok:
            mem_bad = 0
            mapw = max(200.0, iw - MAP_RIGHT_DIP * sc)
            pps = mapw / float(fview[1])
            scale = pps * sr
            offset = xoff - fview[0] * pps
            view["start"], view["len"] = fview[0], fview[1]
        elif mst and mst["viewLen"] > 0:
            mem_bad = 0
            mapw = max(200.0, iw - MAP_RIGHT_DIP * sc)
            pps = mapw / float(mst["viewLen"])       # 每采样点像素
            scale = pps * sr
            offset = xoff - mst["viewStart"] * pps
            view["start"], view["len"] = mst["viewStart"], mst["viewLen"]
        else:
            mem_bad += 1
            if mem_bad == 40 and mem is not None:
                dbg("mem unavailable (%.1fs) sr=%d" % (mem_bad * 0.045, sr))

        # ---- 选区：同一份内存记录里就有，顺手报给面板（变了才发）----
        if mst:
            sig = (mst["selStart"], mst["selEnd"])
            if sig != sel_sig:
                sel_sig = sig
                print(json.dumps({"sel": [mst["selStart"], mst["selEnd"]], "sr": sr}), flush=True)

        # ---- 可见性：AU 在前台且没最小化才显示 ----
        try:
            fg = ov._proc_name(u.GetForegroundWindow())[1].lower().startswith("adobe audition")
        except Exception:
            fg = False
        vis = bool(fg and not u.IsIconic(au) and scale is not None)
        if vis != shown:
            u.ShowWindow(hwnd, 5 if vis else 0)
            shown = vis
        if not vis:
            time.sleep(0.08)
            continue

        # ---- 鼠标 ----
        msg = wt.MSG()
        while u.PeekMessageW(ctypes.byref(msg), hwnd, 0, 0, PM_REMOVE):
            if msg.message == WM_LBUTTONDOWN:
                cx = ctypes.c_short(msg.lParam & 0xFFFF).value
                if scale:
                    tt = (cx - offset) / scale
                    if tt >= 0:
                        click_t = round(tt, 3)
                        dbg("click cx=%d -> %.3f (scale=%.2f offset=%.1f)" % (cx, tt, scale, offset))
                        print(json.dumps({"click": click_t}), flush=True)

        # 每 2 秒打一行（只为排错看映射对不对；书签条不画播放头，没有别的可记）
        if now - last_log > 2.0:
            last_log = now
            dbg("M sr=%d view=[%d,%d] scale=%.2f off=%.1f mem=%d"
                % (sr, view["start"], view["len"], scale, offset, 0 if mst else 1))

        # ---- 选中状态过渡：权重按时间指数趋近目标（约 140ms 到 95%），过渡中每帧重绘 ----
        pdt = 0.0 if last_paint_t is None else max(0.0, min(0.2, now - last_paint_t))
        last_paint_t = now
        wlist = []
        animating = False
        keys_now = set()
        for it2 in items:
            kk = (it2.get("kind"), round(float(it2["t0"]), 3), round(float(it2["t1"]), 3))
            keys_now.add(kk)
            tgt = 1.0 if it2.get("sel") else 0.0
            cur = selw.get(kk, tgt)
            if pdt > 0.0 and abs(tgt - cur) > 0.002:
                cur = cur + (tgt - cur) * (1.0 - math.exp(-pdt / SEL_TAU))
                if abs(tgt - cur) < 0.002:
                    cur = tgt
                else:
                    animating = True
            selw[kk] = cur
            wlist.append(cur)
        for kk in [k3 for k3 in selw if k3 not in keys_now]:
            selw.pop(kk, None)

        # ---- 绘制 ----
        # 重绘判据里**不含播放头**：书签条不自己画播放指示线（用户直接看 AU 波形上那条红线，
        # 见 draw_bar 末尾的注释），所以播放头移动时这帧画出来的像素和上一帧一模一样。
        # 早先把 phx / t_use 也塞进 key，导致播放中每帧都白重画一遍（实测 15% 单核）；
        # 现在只有内容变了（选中跨句、缩放/滚动、列表变化、选中过渡动画）才重画。
        key = (tuple((it2.get("kind"), round(it2["t0"], 3), round(it2["t1"], 3),
                      it2.get("text"), bool(it2.get("sel"))) for it2 in items),
               int(round(offset)), round(scale, 2),
               H, W, int(st["dy"]))
        if key != last_paint_key or animating:
            last_paint_key = key
            arr = draw_bar(W, H, items, None, offset, scale,
                           max(9, int(round(float(st["font"]) * sc))), 4, int(st["alpha"]), wlist)
            ov.paint(hwnd, X, Y, W, H, arr)
        time.sleep(0.020)


if __name__ == "__main__":
    try:
        _rc = main()
    except Exception:
        import traceback
        dbg("CRASH\n" + traceback.format_exc())
        raise
    sys.exit(_rc or 0)
