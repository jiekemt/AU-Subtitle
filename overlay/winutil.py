# -*- coding: utf-8 -*-
"""Win32 / GDI 公共工具（书签条、内存服务、精确删除都用它）。

原 overlay.py（字幕浮窗渲染进程）在 1.2.0 被删掉了，这里只留下三方共用的
基础设施：DPI 感知、找 Audition 主窗、分层窗口绘制、字体与 DIB。
"""
import ctypes, ctypes.wintypes as wt, time
from ctypes import byref, sizeof, Structure, c_int, c_byte, c_long
import numpy as np

u = ctypes.windll.user32
k = ctypes.windll.kernel32
g = ctypes.windll.gdi32

def _dpi_aware():
    """尽早声明 DPI 感知，否则 125%/150% 缩放下拿到的窗口坐标是被虚拟化过的。"""
    try:
        u.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        if u.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):  # PER_MONITOR_AWARE_V2
            return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE
        return
    except Exception:
        pass
    try:
        u.SetProcessDPIAware()
    except Exception:
        pass


_dpi_aware()


def dpi_scale(hwnd):
    """窗口所在显示器的缩放（96dpi = 1.0）。"""
    try:
        d = u.GetDpiForWindow(hwnd)
        if d:
            return max(0.5, min(4.0, d / 96.0))
    except Exception:
        pass
    try:
        d = u.GetDpiForSystem()
        if d:
            return max(0.5, min(4.0, d / 96.0))
    except Exception:
        pass
    return 1.0

WS_POPUP = 0x80000000
WS_EX_LAYERED = 0x80000
WS_EX_TRANSPARENT = 0x20
WS_EX_TOPMOST = 0x8
WS_EX_NOACTIVATE = 0x8000000
WS_EX_TOOLWINDOW = 0x80
ULW_ALPHA = 2
AC_SRC_ALPHA = 1
DT_LEFT = 0
DT_CENTER = 1
DT_RIGHT = 2
DT_VCENTER = 4
DT_SINGLELINE = 0x20
DT_NOPREFIX = 0x800

# DrawTextW 在 user32 而不是 gdi32，且必须声明 argtypes（否则 64 位句柄被截断）
u.DrawTextW.argtypes = [ctypes.c_void_p, wt.LPCWSTR, c_int, ctypes.POINTER(wt.RECT), wt.UINT]
u.DrawTextW.restype = c_int
g.GetTextExtentPoint32W.argtypes = [ctypes.c_void_p, wt.LPCWSTR, c_int, ctypes.POINTER(wt.SIZE)]
g.GetTextExtentPoint32W.restype = wt.BOOL

DEFAULT_FACE = "\u7b49\u7ebf"


class BITMAPINFOHEADER(Structure):
    _fields_ = [("biSize", wt.DWORD), ("biWidth", c_long), ("biHeight", c_long),
                ("biPlanes", wt.WORD), ("biBitCount", wt.WORD), ("biCompression", wt.DWORD),
                ("biSizeImage", wt.DWORD), ("biXPelsPerMeter", c_long), ("biYPelsPerMeter", c_long),
                ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD)]


class BITMAPINFO(Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER), ("bmiColors", wt.DWORD * 3)]


class BLENDFUNCTION(Structure):
    _fields_ = [("BlendOp", c_byte), ("BlendFlags", c_byte),
                ("SourceConstantAlpha", c_byte), ("AlphaFormat", c_byte)]


ENUM = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)


def _proc_name(hwnd):
    pid = wt.DWORD()
    u.GetWindowThreadProcessId(hwnd, byref(pid))
    h = k.OpenProcess(0x1000, False, pid.value)
    buf = ctypes.create_unicode_buffer(1024)
    size = wt.DWORD(1024)
    k.QueryFullProcessImageNameW(h, 0, buf, byref(size))
    k.CloseHandle(h)
    return pid.value, buf.value.split("\\")[-1]


def _rect(hwnd):
    r = wt.RECT()
    u.GetWindowRect(hwnd, byref(r))
    return (r.left, r.top, r.right - r.left, r.bottom - r.top)


def _class(hwnd):
    b = ctypes.create_unicode_buffer(256)
    u.GetClassNameW(hwnd, b, 256)
    return b.value


def find_au():
    tops = []

    @ENUM
    def cb(h, l):
        if u.IsWindowVisible(h):
            try:
                if _proc_name(h)[1].lower().startswith("adobe audition"):
                    tops.append(h)
            except Exception:
                pass
        return True

    u.EnumWindows(cb, 0)
    return max(tops, key=lambda h: _rect(h)[2] * _rect(h)[3]) if tops else None


PROCESS_TERMINATE = 0x0001
SYNCHRONIZE = 0x00100000


def kill_stale(title=None):
    """关掉上一轮残留的同名窗口进程（书签条用）。

    面板重载时 CEP 不一定会触发 beforeunload，子进程可能残留；两条书签条叠在
    同一位置会互相盖住。这里按窗口标题找到旧实例的进程并结束它，保证屏上只有
    一条、且跑的是最新代码。只认标题完全一致 + 该 pid 确实拥有这个窗口。
    """
    if not title:
        return 0
    u.EnumWindows.argtypes = [ENUM, wt.LPARAM]
    u.EnumWindows.restype = wt.BOOL
    k.OpenProcess.restype = wt.HANDLE
    k.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
    targets = []

    @ENUM
    def cb(h, l):
        b = ctypes.create_unicode_buffer(64)
        u.GetWindowTextW(h, b, 64)
        if b.value == title:
            pid = wt.DWORD()
            u.GetWindowThreadProcessId(h, ctypes.byref(pid))
            targets.append(pid.value)
        return True

    u.EnumWindows(cb, 0)
    n = 0
    for pid in targets:
        if not pid:
            continue
        hproc = k.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, False, pid)
        if not hproc:
            continue
        try:
            k.TerminateProcess(hproc, 0)
            k.WaitForSingleObject(hproc, 800)
            n += 1
        finally:
            k.CloseHandle(hproc)
    if n:
        time.sleep(0.15)
    return n


def biggest_child(parent):
    kids = []

    @ENUM
    def cb(h, l):
        r = _rect(h)
        if u.IsWindowVisible(h) and not _class(h).startswith("com.dsh"):
            kids.append((r[2] * r[3], h))
        return True

    u.EnumChildWindows(parent, cb, 0)
    return max(kids)[1] if kids else None


def au_panes():
    au = find_au()
    if not au or u.IsIconic(au):
        return None
    ed = biggest_child(au)
    if not ed:
        return None
    inner = biggest_child(ed) or ed
    return au, _rect(ed), _rect(inner)


def make_dib(hdc, w, h):
    bi = BITMAPINFO()
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER)
    bi.bmiHeader.biWidth = w
    bi.bmiHeader.biHeight = -h
    bi.bmiHeader.biPlanes = 1
    bi.bmiHeader.biBitCount = 32
    bi.bmiHeader.biCompression = 0
    bits = ctypes.c_void_p()
    hbmp = g.CreateDIBSection(hdc, byref(bi), 0, byref(bits), None, 0)
    return hbmp, bits




def make_font(size, bold, face=None):
    weight = 700 if bold else 400
    name = (face or "").strip() or DEFAULT_FACE
    f = g.CreateFontW(-int(size), 0, 0, 0, weight, 0, 0, 0, 1, 4, 0, 4, 0, name)
    if not f:
        f = g.CreateFontW(-int(size), 0, 0, 0, weight, 0, 0, 0, 1, 4, 0, 4, 0, DEFAULT_FACE)
    return f


_PC = {"w": 0, "h": 0, "hscreen": 0, "hdc": 0, "hbmp": 0, "bits": None, "old": 0}


def _paint_free():
    c = _PC
    if c["hdc"]:
        try:
            if c["hbmp"] and c["old"]:
                g.SelectObject(c["hdc"], c["old"])
            if c["hbmp"]:
                g.DeleteObject(c["hbmp"])
            g.DeleteDC(c["hdc"])
        except Exception:
            pass
    c["w"] = 0
    c["h"] = 0
    c["hdc"] = 0
    c["hbmp"] = 0
    c["bits"] = None
    c["old"] = 0


def paint(hwnd, x, y, w, h, arr):
    c = _PC
    if c["w"] != w or c["h"] != h or not c["hdc"]:
        _paint_free()
        if not c["hscreen"]:
            c["hscreen"] = u.GetDC(None)
        hdc = g.CreateCompatibleDC(c["hscreen"])
        hbmp, bits = make_dib(hdc, w, h)
        old = g.SelectObject(hdc, hbmp)
        c.update({"w": w, "h": h, "hdc": hdc, "hbmp": hbmp, "bits": bits, "old": old})
    buf = arr.tobytes() if isinstance(arr, np.ndarray) else arr
    ctypes.memmove(c["bits"], buf, len(buf))
    bf = BLENDFUNCTION(0, 0, 255, AC_SRC_ALPHA)
    pt_dst = wt.POINT(x, y)
    sz = wt.SIZE(w, h)
    pt_src = wt.POINT(0, 0)
    u.UpdateLayeredWindow(hwnd, c["hscreen"], byref(pt_dst), byref(sz), c["hdc"], byref(pt_src), 0, byref(bf), ULW_ALPHA)
