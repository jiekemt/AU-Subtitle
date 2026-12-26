# -*- coding: utf-8 -*-
"""只读读取 Adobe Audition 进程内存里的「选区 / 视图」参数（单位：采样点）。

定位方法（不硬编码地址，进程重启 / 换文档后自动重扫）
----------------------------------------------------
AU 26 在私有内存里放着一组 4~5 条等间距的记录，单条 0x20 字节：
    +0x00 qword  采样点数值
    +0x08 qword  0 或 1
    +0x10 qword  INT64_MAX（哨兵）
    +0x18 qword  1
这 5 条依次是：
    [0] 选区终点  [1] 选区长度  [2] 视图起点  [3] 视图终点  [4] 视图长度
AU 会把第 5 格（视图长度）拿去复用，实测出现过该格变成指针、只剩 4 格的情况
（此时 viewLen 用 viewEnd - viewStart 算）。所以 locate() 对 4 格链和 5 格链都认。
校验：viewStart + viewLen == viewEnd，selEnd - selLen >= 0，全部非负且 < 2e9。

读一次 = 5 个 qword（约 0.01ms），定位一次约 0.4s（438MB 私有内存），
所以定位后缓存基址，值不合法（换文档 / 关文档 / 退出）时才重扫。

注意：这里给的都是采样点。换算成秒要除以文档采样率（面板从 AU_DOC_INFO2 拿到）。
"""
import ctypes
import re
import struct
import subprocess
import time
from ctypes import byref, c_void_p, c_size_t, POINTER, Structure, wintypes

IMAX = 0x7FFFFFFFFFFFFFFF
MAXV = 2_000_000_000
STRIDE = 0x7C0          # 常见间距，仅作文档参考；实际间距由 locate() 现算
SCAN_CHUNK = 4 << 20

k32 = ctypes.windll.kernel32
k32.OpenProcess.restype = c_void_p
k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
k32.ReadProcessMemory.argtypes = [c_void_p, c_void_p, c_void_p, c_size_t, POINTER(c_size_t)]
k32.ReadProcessMemory.restype = wintypes.BOOL
k32.VirtualQueryEx.argtypes = [c_void_p, c_void_p, c_void_p, c_size_t]
k32.VirtualQueryEx.restype = c_size_t
k32.CloseHandle.argtypes = [c_void_p]


class MBI(Structure):
    _fields_ = [("BaseAddress", c_void_p), ("AllocationBase", c_void_p),
                ("AllocationProtect", wintypes.DWORD), ("PartitionId", wintypes.WORD),
                ("__pad", wintypes.WORD), ("RegionSize", c_size_t), ("State", wintypes.DWORD),
                ("Protect", wintypes.DWORD), ("Type", wintypes.DWORD)]


def find_pid(name="adobe audition"):
    """按进程名前缀找 AU（取第一个）。"""
    try:
        out = subprocess.check_output(["tasklist", "/FO", "CSV", "/NH"],
                                      stderr=subprocess.DEVNULL,
                                      creationflags=0x08000000)
    except Exception:
        return None
    for line in out.decode("mbcs", "ignore").splitlines():
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) >= 2 and parts[0].lower().startswith(name):
            try:
                return int(parts[1])
            except ValueError:
                pass
    return None


def open_proc(pid):
    # PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
    return k32.OpenProcess(0x400 | 0x10, False, pid)


def regions(h):
    out, addr = [], 0
    mbi = MBI()
    while addr < 0x7FFFFFFFFFFF:
        if not k32.VirtualQueryEx(h, c_void_p(addr), byref(mbi), ctypes.sizeof(mbi)):
            break
        base = mbi.BaseAddress or 0
        # MEM_COMMIT + MEM_PRIVATE + 可读（RW / W^C / RO）
        if mbi.State == 0x1000 and mbi.Type == 0x20000 and mbi.Protect in (0x04, 0x08, 0x40):
            out.append((base, mbi.RegionSize))
        addr = base + mbi.RegionSize
    return out


def read_qword(h, addr):
    buf = ctypes.create_string_buffer(8)
    got = c_size_t()
    if not k32.ReadProcessMemory(h, c_void_p(addr), buf, 8, byref(got)) or got.value < 8:
        return None
    return struct.unpack("<q", buf.raw[:8])[0]




def find_docinfo(h, sr=48000, limit=40):
    """定位「文档信息」结构里的时长单元格：v[-3]==sr, v[-2] 是小 2 的幂(缓冲), v[-1]=编辑起点(0..dur), v[0]=时长。
    返回 [(dur_addr, start_addr)]，两者相邻 8 字节。注意：可能返回多个（副本 + 假命中），
    调用方要按「多数派 + 离上次时长最近」挑，不能直接取第 0 个。"""
    import numpy as np
    hits = []
    for base, size in regions(h):
        o = 0
        while o < size:
            n = min(SCAN_CHUNK, size - o)
            buf = ctypes.create_string_buffer(n)
            got = c_size_t()
            if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
                v = np.frombuffer(buf.raw, dtype=np.int64)
                if v.size > 8:
                    dur = v[3:]
                    st = v[2:-1]
                    bs = v[1:-2]
                    s = v[:-3]
                    # 时长上限：48k 下 28 小时。上限不是可有可无的——同一个进程里
                    # 实测会多出「指针位模式」「double 位模式」这种假命中（例如 1973236967592
                    # 正好是另一个结构的地址），不设上限就会把它们当文档时长。
                    m = ((dur > 1000) & (dur < 5000000000) & (st >= 0) & (st <= dur) & (s == sr)
                         & (bs > 0) & (bs <= (1 << 20)) & ((bs & (bs - 1)) == 0))
                    for i in np.nonzero(m)[0]:
                        hits.append((base + o + (int(i) + 3) * 8, base + o + (int(i) + 2) * 8))
                        if len(hits) >= limit:
                            return hits
            o += n
    return hits


def find_hits(h):
    """返回所有满足单条记录格式的 qword 地址。"""
    import numpy as np
    hits = []
    for base, size in regions(h):
        o = 0
        while o < size:
            n = min(SCAN_CHUNK, size - o)
            buf = ctypes.create_string_buffer(n)
            got = c_size_t()
            if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
                v = np.frombuffer(buf.raw, dtype=np.int64)
                if v.size > 4:
                    m = ((v[:-3] >= 0) & (v[:-3] <= MAXV)
                         & (v[1:-2] >= 0) & (v[1:-2] <= 1)
                         & (v[2:-1] == IMAX) & (v[3:] == 1))
                    for i in np.nonzero(m)[0]:
                        hits.append(base + o + int(i) * 8)
            o += n
    return sorted(hits)


# ---- 播放头记录（另一组结构）----
# 相对基址：+0x00 播放头（采样点）、+0x08/+0x10 为 0、
#           +0x58 文档总长度（采样点）、+0x68 光标（最后提交的位置）、+0x70 同 +0x68、
#           +0x78 / +0x80 都是 INT64_MAX 哨兵。
# 同一文档通常有 2~3 份副本、值同步；不同文档的副本靠 +0x58（总长度）区分。
# 播放中 +0x00 每 256 采样点（5.3ms）前进一次；暂停 / 点击 seek 后 +0x00 不再变，
# 那时真正的位置在 +0x68（等价于五连记录里的 selEnd）。
PH_DUR = 0x58
PH_CUR = 0x68


def find_playheads(h):
    """返回所有播放头记录候选 [(addr, pos, dur, cur)]。"""
    import numpy as np
    out = []
    for base, size in regions(h):
        o = 0
        while o < size:
            n = min(SCAN_CHUNK, size - o)
            buf = ctypes.create_string_buffer(n)
            got = c_size_t()
            if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
                v = np.frombuffer(buf.raw, dtype=np.int64)
                if v.size > 20:
                    n0 = v.size - 16
                    v0 = v[0:n0]
                    v1 = v[1:1 + n0]
                    v2 = v[2:2 + n0]
                    dur = v[11:11 + n0]
                    c1 = v[13:13 + n0]
                    c2 = v[14:14 + n0]
                    s1 = v[15:15 + n0]
                    s2 = v[16:16 + n0]
                    
                    m = ((v1 == 0) & (v2 == 0)
                         & (dur > 0) & (dur < MAXV)
                         & (c1 == c2) & (s1 == IMAX) & (s2 == IMAX)
                         & (v0 >= 0) & (v0 <= dur))
                    for i in np.nonzero(m)[0]:
                        a = base + o + int(i) * 8
                        out.append((a, int(v0[i]), int(dur[i]), int(c1[i])))
            o += n
    return out


def _mk_state(vals):
    """把 4 或 5 个 cell 值变成 state；不合法返回 None。

    5 格：[selEnd, selLen, viewStart, viewEnd, viewLen]
    4 格：[selEnd, selLen, viewStart, viewEnd]（第 5 格被 AU 复用后就是这样，
           viewLen 用 viewEnd - viewStart 算）"""
    if len(vals) == 5:
        se, sl, vs, ve, vl = vals
        if vs + vl != ve:
            return None
    else:
        se, sl, vs, ve = vals
        vl = ve - vs
    if sl < 0 or vl <= 0 or vs < 0 or se - sl < 0 or se > MAXV:
        return None
    if vs > MAXV or ve > MAXV or vl > MAXV:
        return None
    return {"selStart": se - sl, "selEnd": se, "selLen": sl,
            "viewStart": vs, "viewEnd": ve, "viewLen": vl}


def locate(h):
    """返回所有候选 [(base, stride, state)]。

    链可能是 5 格（带视图长度），也可能只剩 4 格——AU 会把第 5 个 cell 拿去复用，
    实测就出现过 viewLen 那格变成指针的情况（此时 5 格校验永远匹配不上）。"""
    hits = find_hits(h)
    out = []
    seen = set()
    n = len(hits)
    for i in range(n - 3):
        for k in (5, 4):
            if i + k > n:
                continue
            seq = hits[i:i + k]
            gaps = [seq[j + 1] - seq[j] for j in range(k - 1)]
            if gaps[0] <= 0 or len(set(gaps)) != 1:
                continue
            vals = [read_qword(h, x) for x in seq]
            if None in vals:
                continue
            st = _mk_state(vals)
            if not st:
                continue
            key = (seq[0], gaps[0])
            if key in seen:
                continue
            seen.add(key)
            out.append((seq[0], gaps[0], st))
    return out


def read_state(h, base, stride=STRIDE):
    vals = [read_qword(h, base + i * stride) for i in range(5)]
    if None in vals:
        return None
    st = _mk_state(vals)
    return st or _mk_state(vals[:4])


# ---- 状态栏时间文本池：AU 自己把「视图 / 选区」的秒数画在右下角，这里直接读那串字符 ----
# 实测布局：6 格 × 0x20，每格一个 UTF-16LE 时间串 "M:SS.mmm"：
#   +0x00 视图持续  +0x20 视图结束  +0x40 视图开始
#   +0x60 选区持续  +0x80 选区结束  +0xA0 选区开始
# 地址在同一 AU 会话里稳定（缩放、滚动、改选区都不搬家），AU 重开 / 换文档才可能变；
# 一整套扫描约 0.7s（numpy 粗筛；老的正则写法要 4.2s），而且换文档时通常只扫
# 「上次命中那一片区」，几毫秒就回来了，所以只在「记录链读不到」或池子失效时才扫。
POOL_GAP = 0x20
POOL_CELLS = 6


def read_time_str(h, addr, maxlen=32):
    buf = ctypes.create_string_buffer(maxlen)
    got = c_size_t()
    if not k32.ReadProcessMemory(h, c_void_p(addr), buf, maxlen, byref(got)) or got.value < 4:
        return None
    raw = buf.raw[:got.value]
    out = []
    for i in range(0, len(raw) - 1, 2):
        lo, hi = raw[i], raw[i + 1]
        if lo == 0 and hi == 0:
            break
        if hi != 0:          # 不是 ASCII 的 UTF-16 时间串
            return None
        out.append(chr(lo))
    s = "".join(out)
    return s or None

def parse_time(s):
    """'M:SS.mmm' / 'H:MM:SS.mmm' -> 秒；不是时间返回 None。"""
    if not s or "." not in s:
        return None
    try:
        parts = s.strip().split(":")
        if len(parts) == 2:
            hh, mm, rest = 0, parts[0], parts[1]
        elif len(parts) == 3:
            hh, mm, rest = int(parts[0]), parts[1], parts[2]
        else:
            return None
        return hh * 3600 + int(mm) * 60 + float(rest)
    except Exception:
        return None


def read_pool_state(h, addr):
    """读 6 格时间串 -> 秒（viewStart/viewEnd/viewLen/selStart/selEnd/selLen）。"""
    vals = []
    for i in range(POOL_CELLS):
        s = read_time_str(h, addr + i * POOL_GAP)
        v = parse_time(s) if s else None
        if v is None:
            return None
        vals.append(v)
    view_len, view_end, view_start, sel_len, sel_end, sel_start = vals
    if view_len <= 0 or view_start < -0.001 or view_start > MAXV:
        return None
    if abs(view_start + view_len - view_end) > 0.01:
        return None
    if abs(sel_start + sel_len - sel_end) > 0.01:
        return None
    return {"viewStart": view_start, "viewEnd": view_end, "viewLen": view_len,
            "selStart": sel_start, "selEnd": sel_end, "selLen": sel_len}


def _pool_chunk_starts(v, mv, n):
    """一块内存里找 'M:SS.mmm'（UTF-16LE）的起点偏移。

    以前用正则逐块 finditer，392MB 要 4.2s；这里用 numpy 做两趟字节比较
    （'.' + 0 与它前面第 6 个字节的 ':' + 0），再对少数候选逐字节校验，
    同样 392MB 只要 0.7s（0.05s 是 ReadProcessMemory，0.64s 是掩码）。
    """
    import numpy as np
    m = n
    dot = (v[:-1] == 0x2E) & (v[1:] == 0)
    col = np.zeros(m - 1, bool)
    col[6:] = (v[0:m - 7] == 0x3A) & (v[1:m - 6] == 0)
    idx = np.nonzero(dot & col)[0]
    if not idx.size:
        return ()
    idx = idx[(idx >= 8) & (idx + 8 < m)]
    if not idx.size:
        return ()
    dig = ((v[idx - 4] >= 0x30) & (v[idx - 4] <= 0x39) & (v[idx - 3] == 0)
           & (v[idx - 2] >= 0x30) & (v[idx - 2] <= 0x39) & (v[idx - 1] == 0)
           & (v[idx + 2] >= 0x30) & (v[idx + 2] <= 0x39) & (v[idx + 3] == 0)
           & (v[idx + 4] >= 0x30) & (v[idx + 4] <= 0x39) & (v[idx + 5] == 0)
           & (v[idx + 6] >= 0x30) & (v[idx + 6] <= 0x39) & (v[idx + 7] == 0))
    out = []
    for j in idx[dig].tolist():
        k = j - 8                     # 分钟位那一格（数字 + 0 双字节）
        cnt = 0
        while k >= 1 and 0x30 <= mv[k] <= 0x39 and mv[k - 1] == 0:
            k -= 2
            cnt += 1
        if 1 <= cnt <= 3:
            out.append(k + 2)
    return out


def _pool_scan_region(h, base, size, seen, buf, got):
    """扫一片内存，把候选起点并进 seen 集合。"""
    import numpy as np
    o = 0
    while o < size:
        n = min(SCAN_CHUNK, size - o)
        if n < 24:
            o += n
            continue
        if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
            mv = memoryview(buf).cast('B')[:n]
            v = np.frombuffer(mv, np.uint8)
            for off in _pool_chunk_starts(v, mv, n):
                seen.add(base + o + off)
        o += n


def _pool_pick(h, seen, dur, sr):
    """候选里挑最好的那个：六格要等距、内容自洽，取视图终点最大的。"""
    addrs = [a for a in seen
             if all((a + POOL_GAP * i) in seen for i in range(1, POOL_CELLS))]
    best = None
    best_end = -1.0
    for a in addrs:
        st = read_pool_state(h, a)
        if not st:
            continue
        if dur and sr and st["viewEnd"] * sr > dur * 1.01:
            continue
        if st["viewEnd"] > best_end:
            best, best_end = a, st["viewEnd"]
    return best


def find_pool(h, dur=None, sr=None, hint=None):
    """找状态栏时间池，返回地址（找不到 None）。

    hint = 上次的池地址：先只扫它所在的那一片区，命中就直接返回（十几毫秒）；
    池子只是「换文档后暂时读不到」时，通常原地就能重新命中，不用全内存扫。
    """
    rg = regions(h)
    buf = ctypes.create_string_buffer(SCAN_CHUNK)
    got = c_size_t()
    seen = set()
    if hint:
        for base, size in rg:
            if base <= hint < base + size:
                _pool_scan_region(h, base, size, seen, buf, got)
                a = _pool_pick(h, seen, dur, sr)
                if a:
                    return a
                break
    for base, size in rg:
        _pool_scan_region(h, base, size, seen, buf, got)
    return _pool_pick(h, seen, dur, sr)


def _pool_samples(st, sr):
    sr = sr or 48000
    out = {}
    for k in ("viewStart", "viewEnd", "viewLen", "selStart", "selEnd", "selLen"):
        out[k] = int(round(st[k] * sr))
    return out


class StatusPool:
    """缓存状态栏时间池地址。

    读不到时不立刻丢掉地址：AU 换文档、重画波形那几百毫秒里状态栏显示的是占位符，
    以前一失败就丢地址 + 立刻重扫 + 14 秒退避，自激成单核跑满好几分钟
    （实测 19:45 连续 18 次「扫描 3.80s -> None」）。现在给 MISS_GRACE 秒宽限，
    真失效才带着旧地址当 hint 重扫，失败按指数退避（2/4/8/16/32 秒，封顶 60）。
    """

    REFRESH_GAP = 2.0
    MISS_GRACE = 3.0

    def __init__(self, log=None):
        self.log = log or (lambda *a: None)
        self.addr = None
        self.last_addr = None
        self.t_scan = 0.0
        self.hits = 0
        self.fails = 0
        self.miss_t = 0.0

    def forget(self):
        self.addr = None
        self.last_addr = None
        self.miss_t = 0.0

    def kick(self):
        """换文档 / 刚附着进程：马上允许再试一次，别继承上一轮的失败次数。"""
        self.fails = 0
        self.t_scan = 0.0
        self.miss_t = 0.0

    def peek(self, h, sr=None):
        """只读缓存地址（60Hz 的每帧路径用）：读不到就返回 None，绝不触发扫描。"""
        if not h or self.addr is None:
            return None
        st = read_pool_state(h, self.addr)
        if st:
            self.miss_t = 0.0
            return _pool_samples(st, sr)
        if not self.miss_t:
            self.miss_t = time.time()
        return None

    def state(self, h, sr=None, dur=None):
        if not h:
            return None
        if self.addr is not None:
            ps = self.peek(h, sr)
            if ps:
                return ps
            waited = time.time() - (self.miss_t or time.time())
            if waited < self.MISS_GRACE:
                return None            # 宽限期内：只是占位符，地址先留着
            self.log("au_mem: 状态栏池连续 %.1fs 读不到，判定失效" % waited)
            self.last_addr = self.addr
            self.addr = None
            self.miss_t = 0.0
        now = time.time()
        # 退避 1/2/4/8 秒封顶 8：以前封顶 60 秒，打开新文件时状态栏还在占位符，
        # 一次失败就把「视图/播放头」冻住一分钟（书签条点不动、列表不跟随）。
        # 每次失败的重扫带 hint 通常只有 17ms，真全扫也才 0.7s，8 秒一次不算负担。
        if now - self.t_scan < min(8.0, 1.0 * (2 ** min(3, self.fails))):
            return None
        self.t_scan = now
        t0 = time.time()
        addr = find_pool(h, dur, sr, hint=self.last_addr)
        self.log("au_mem: 状态栏池扫描 %.2fs -> %s" % (time.time() - t0,
                                                    "0x%x" % addr if addr else "None"))
        if not addr:
            self.fails = min(8, self.fails + 1)
            self.t_scan = time.time()
            return None
        self.addr = addr
        self.fails = 0
        self.hits += 1
        st = read_pool_state(h, addr)
        return _pool_samples(st, sr) if st else None


class Reader:
    """缓存 pid / 句柄 / 记录基址，每帧只读 5 个 qword。"""

    RESCAN_GAP = 1.0        # 失效后最多每 1s 重扫一次
    PID_CHECK_GAP = 1.0     # 每 1s 核对一次 pid（AU 重启）

    def __init__(self, log=None):
        self.log = log or (lambda *a: None)
        self.pid = None
        self.h = None
        self.base = None
        self.stride = None
        self.cands = []
        self.t_rescan = 0.0
        self.t_pid = 0.0
        self.scans = 0
        self.fail_streak = 0    # 连续扫不到「5 连记录」的次数（用来退避）
        self.pool = StatusPool(log=self.log)   # 状态栏时间池（记录链读不到时的兜底）
        self.ph_addrs = []      # 播放头记录的地址（同文档的副本）
        self.ph_dur = 0         # 该记录对应的文档总长度（采样点）
        self.t_ph = 0.0

    def close(self):
        if self.h:
            try:
                k32.CloseHandle(self.h)
            except Exception:
                pass
        self.h = None
        self.pid = None
        self.base = None
        self.cands = []
        self.ph_addrs = []
        self.ph_dur = 0
        if self.pool:
            self.pool.forget()

    # ---- 内部 ----
    def _open(self):
        pid = find_pid()
        self.t_pid = time.time()
        if pid is None:
            if self.h:
                self.close()
            return False
        if pid != self.pid:
            self.close()
            self.h = open_proc(pid)
            self.pid = pid
            if not self.h:
                self.log("au_mem: OpenProcess(%d) 失败" % pid)
                self.pid = None
                return False
            self.log("au_mem: pid=%d" % pid)
        return True

    def _rescan(self):
        now = time.time()
        if now - self.t_rescan < self.RESCAN_GAP:
            return False
        self.t_rescan = now
        self.base = None
        self.stride = None
        t0 = time.time()
        cands = locate(self.h)
        self.scans += 1
        self.cands = cands
        self.log("au_mem: 扫描 %.3fs 命中 %d 组" % (time.time() - t0, len(cands)))
        for base, stride, v in cands:
            st = read_state(self.h, base, stride) or v
            if st:
                self.base, self.stride = base, stride
                self.fail_streak = 0
                self.log("au_mem: base=0x%x stride=0x%x view=%d..%d sel=%d" %
                         (base, stride, st["viewStart"], st["viewEnd"], st["selEnd"]))
                return True
        # 连续扫不到就把重扫间隔拉长（一次扫 0.2s，会顶住书签条的点击/重绘）
        self.fail_streak = int(getattr(self, "fail_streak", 0)) + 1
        self.t_rescan = now + min(8.0, self.RESCAN_GAP * (1 + self.fail_streak))
        return False

    def recal(self):
        """手动重新校准：丢掉旧基址、立刻重扫一次，返回找到的基址与状态。

        面板上的「重新校准」按钮就是走这里（写 out/recal.flag，主进程看到就调一次）。
        返回 {"ok", "pid", "cands", "base", "stride", "state"}；不 ok 时带 "err"。"""
        self.t_rescan = 0.0
        self.t_pid = 0.0
        self.base = None
        self.stride = None
        self.cands = []
        self.fail_streak = 0
        if self.pool:
            self.pool.forget()          # 视图来源可能是状态栏时间池，一起丢掉重找
        if not self._open():
            return {"ok": False, "err": "no_au"}
        self._rescan()                  # 找不到也没关系，下面还有时间池兜底
        st = self.state()
        if not st:
            return {"ok": False, "err": "not_found", "pid": self.pid,
                    "cands": len(self.cands)}
        return {"ok": True, "pid": self.pid, "cands": len(self.cands),
                "base": self.base, "stride": self.stride, "state": st,
                "src": ("chain" if self.base else "status"),
                "err": None}

    def playhead(self, dur):
        """dur = 文档总长度（采样点）。返回 {"pos": 播放头, "cur": 光标} 或 None。

        播放中 pos 每 5.3ms 前进一次；暂停 / seek 后 pos 停住，真实位置在 cur
        （点击 seek 时只有 cur 会变）。两者都由调用方按「谁变了」来挑。
        """
        now = time.time()
        if self.h is None or now - self.t_pid > self.PID_CHECK_GAP:
            if not self._open():
                return None
        if not dur or dur <= 0:
            return None
        if self.ph_dur != dur or not self.ph_addrs:
            if now - self.t_ph < self.RESCAN_GAP:
                return None
            self.t_ph = now
            t0 = time.time()
            hits = find_playheads(self.h)
            self.ph_addrs = [a for (a, _p, d, _c) in hits if abs(d - dur) <= 2][:3]
            self.ph_dur = dur
            self.log("au_mem: 播放头记录 %.3fs 命中 %d/%d" % (time.time() - t0, len(self.ph_addrs), len(hits)))
        if not self.ph_addrs:
            return None
        vals = []
        for a in self.ph_addrs:
            v = read_qword(self.h, a)
            c = read_qword(self.h, a + PH_CUR)
            if v is not None and c is not None:
                vals.append((v, c))
        if not vals:
            self.ph_addrs = []
            return None
        spread = max(v[0] for v in vals) - min(v[0] for v in vals)
        pos, cur = vals[0]
        if spread > 4096:      # 有副本落后，取最靠前的那份
            pos = max(v[0] for v in vals)
            cur = max(v[1] for v in vals)
        return {"pos": pos, "cur": cur}

    # ---- 对外 ----
    def state(self, sr=None):
        """返回 {selStart,selEnd,selLen,viewStart,viewEnd,viewLen} 或 None。

        只认「5 连记录」。读不到时返回 None，由书签条自己用截屏 + 播放头两点标定兜底
        （状态栏时间文本池也试过：它每帧重新分配，全内存扫一次要 20~40s，不实用）。"""
        now = time.time()
        if self.h is None or now - self.t_pid > self.PID_CHECK_GAP:
            if not self._open():
                return None
        if self.base is not None:
            st = read_state(self.h, self.base, self.stride)
            if st:
                return st
            self.log("au_mem: 记录失效，重扫")
            self.base = None
            self.t_rescan = 0.0
        # 记录链彻底不存在时（AU 换了另一种表示），退到状态栏文本池：
        # 那串秒数是 AU 自己算好画上去的，缩放/滚动都跟着变。
        st = self.pool.state(self.h, sr, self.ph_dur or None)
        if st:
            return st
        if self._rescan():
            return read_state(self.h, self.base, self.stride)
        return None


if __name__ == "__main__":
    import json
    r = Reader(log=lambda *a: print(*a, file=__import__("sys").stderr))
    t0 = time.time()
    st = r.state()
    t1 = time.time()
    lat = 0.0
    if st:
        t2 = time.time()
        for _ in range(200):
            r.state()
        lat = (time.time() - t2) / 200
    print(json.dumps({"pid": r.pid, "base": None if r.base is None else hex(r.base),
                      "stride": None if r.stride is None else hex(r.stride),
                      "first_s": round(t1 - t0, 3), "read_ms": round(lat * 1000, 3),
                      "cands": len(r.cands), "state": st}, ensure_ascii=False))

# ---- 权威选区结构（可写）----
# 布局（相对对象首址 S）：
#   +0x00..+0x48  5 组 (p, p-0x10) 指针对
#   +0x50 qword 0
#   +0x58 qword INT64_MAX（哨兵）
#   +0x60 qword 选区起点（采样点）
#   +0x68 qword 选区长度（采样点）
#   +0x70 指针
#   +0x78 qword 上一次的起点（点击 seek 时的播放头）
# 签名不依赖选区内容/文档长度：5 组 (p, p-0x10) + 0 + INT64_MAX。实测全进程唯一。
# 写这组字段再发 WM_COMMAND 35063（删除），AU 就按写入的区间删——已实测：
#   写 start=192000 len=24000 → 文档时长正好 -24000；撤销后精确复原。
SEL_START = 0x60
SEL_LEN = 0x68
SEL_PREV = 0x78


def open_proc_rw(pid):
    """PROCESS_VM_OPERATION|VM_WRITE|VM_READ|QUERY_INFORMATION"""
    return k32.OpenProcess(0x0008 | 0x0020 | 0x0010 | 0x0400, False, pid)


def _scan_sel_chunk(v, addr0, hits):
    """自一块 int64 视图里找「选区状态」结构（布局 A/B 都认），命中地址追加到 hits。

    做法：先用「哨兵 + 0」两个整块比较挑出候选位置（392MB 里通常只有个位数到几十个），
    再逐个在 Python 里核对指针关系。整块做 5 组 / 3 组指针比较要造十几个 390MB 的临时
    布尔数组，实测 1.2s；改成候选法后整趟扫描变成纯读内存，约 0.4s。
    """
    import numpy as np
    n = v.size
    # --- 布局 A：IMAX 在 +0x58、0 在 +0x50，命中点 = 记录起点 ---
    if n > 13:
        for i in np.nonzero((v[11:] == IMAX) & (v[10:n - 1] == 0))[0].tolist():
            for k in range(5):
                a1 = int(v[i + 2 * k])
                b1 = int(v[i + 2 * k + 1])
                if not (0x10000 < a1 < 0x7FFF00000000 and a1 - b1 == 0x10):
                    break
            else:
                hits.append((addr0 + i * 8, SEL_START, SEL_LEN))
    # --- 布局 B：IMAX 在 +0x38、计数在 +0x30 ---
    if n > 9:
        for i in np.nonzero(v[7:n - 1] == IMAX)[0].tolist():
            for k in range(3):
                a1 = int(v[i + 2 * k])
                b1 = int(v[i + 2 * k + 1])
                if not (0x10000 < a1 < 0x7FFF00000000 and a1 - b1 == 0x10):
                    break
            else:
                cnt = int(v[i + 6])
                if 0 < cnt < 10000000:
                    hits.append((addr0 + i * 8, 0x40, 0x48))


def _scan_doc_chunk(v, addr0, sr, hits):
    """自一块 int64 视图里找「文档信息」单元格（相邻两格：编辑起点、时长）。"""
    import numpy as np
    if v.size <= 8:
        return
    dur = v[3:]
    st = v[2:-1]
    bs = v[1:-2]
    s = v[:-3]
    m = ((dur > 1000) & (dur < 5000000000) & (st >= 0) & (st <= dur) & (s == sr)
         & (bs > 0) & (bs <= (1 << 20)) & ((bs & (bs - 1)) == 0))
    for i in np.nonzero(m)[0]:
        hits.append((addr0 + (int(i) + 3) * 8, addr0 + (int(i) + 2) * 8))


def _scan_ph_chunk(v, addr0, out, sr=48000, docdur=0):
    """自一块 int64 视图里找「播放头记录」。两种布局都认：

    A) 双哨兵 IMAX 在 +0x78/+0x80，时长在 +0x58 ——「没剪过」的文档用这个；
    B) [堆指针][采样率][块长][位置][时长][0][0][0][0] ——在 Audition 里剪过几刀、
       或文档被重新载入之后，同一份播放头会搬成这种紧凑记录（实测 2026-11-08：
       剪完之后 A 布局的记录整份消失，只剩别的文档留下的旧副本，于是 pos 一直是
       None、列表停止跟随）。这种记录位置在 +0，时长在 +8（不是 +0x58）。
    """
    import numpy as np
    n = v.size
    if n <= 18:
        return
    for i in np.nonzero((v[15:n - 1] == IMAX) & (v[16:] == IMAX))[0].tolist():
        dur = int(v[i + 11])
        if dur <= 0 or dur >= MAXV:
            continue
        if int(v[i + 1]) != 0 or int(v[i + 2]) != 0:
            continue
        if int(v[i + 13]) != int(v[i + 14]):
            continue
        v0 = int(v[i])
        if v0 < 0 or v0 > dur:
            continue
        out.append((addr0 + i * 8, v0, dur, int(v[i + 13])))
    # --- 布局 B：剪过几刀 / 重新载入文档之后，AU 把播放头换成这种紧凑记录 ---
    # [指针][块长=2^n][位置][时长=本文档时长][...]；不同副本前面还夹着采样率之类
    # 的字段，偏移不固定，所以只能拿「本文档的时长」当锚点：时长前面一格是音频
    # 缓冲块长（1024 / 8192 这种 2 的幂），再前面一格就是位置。实测全库只有 5 处
    # 命中，其中在动的那两份正是播放头（2026-11-08 加：剪过之后布局 A 的记录整份
    # 消失，只剩别的文档的旧副本，pos 一直是 None、列表停止跟随）。
    if docdur and docdur > 1000 and v.size > 3:
        m = v.size - 1
        ok = (v[1:1 + m] == docdur) & (v[0:m] >= 0) & (v[0:m] <= docdur)
        for i in np.nonzero(ok)[0].tolist():
            if i < 2:
                continue
            blk = int(v[i - 1])
            if blk <= 0 or blk > (1 << 20) or (blk & (blk - 1)) != 0:
                continue
            out.append((addr0 + i * 8, int(v[i]), int(docdur), 0))


def scan_mem(h, sr=48000, hints=None, need_doc=True, need_ph=True, dur=0):
    """一趟内存扫过，同时找「选区结构」「文档信息单元格」「播放头记录」。

    早先 find_selstate / find_docinfo / find_playheads 各扫一遍 392MB
    （实测 1.18s + 0.42s + 0.39s）：同一份内存读三遍、numpy 建三遍视图。
    这里只读一次，三个掩码都套上（实测 0.45s 全给）。
    返回 (sel_hits, doc_hits, ph_hits)；hints 给了就只扫那几片，doc/ph 结果不完整
    （这时 need_doc / need_ph 一律忽略，只拿 sel）。
    """
    import numpy as np
    sel, doc, ph = [], [], []
    used_hints = bool(hints)
    full = not used_hints
    for base, size in (hints if used_hints else regions(h)):
        o = 0
        while o < size:
            n = min(SCAN_CHUNK, size - o)
            buf = ctypes.create_string_buffer(n)
            got = c_size_t()
            if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
                v = np.frombuffer(buf.raw, dtype=np.int64)
                if v.size > 4:
                    _scan_sel_chunk(v, base + o, sel)
                    if full and need_doc:
                        _scan_doc_chunk(v, base + o, sr, doc)
                    if full and need_ph:
                        _scan_ph_chunk(v, base + o, ph, sr, dur)
            o += n
    return ((_dedup(sel) if sel else []), (doc[:40] if doc else []),
            (sorted(ph) if ph else []))


def _scan_region(h, base, size, hits):
    """扫一片区域，把命中的选区结构地址追加到 hits（布局 A/B 都认）。"""
    import numpy as np
    o = 0
    while o < size:
        n = min(SCAN_CHUNK, size - o)
        buf = ctypes.create_string_buffer(n)
        got = c_size_t()
        if k32.ReadProcessMemory(h, c_void_p(base + o), buf, n, byref(got)) and got.value == n:
            v = np.frombuffer(buf.raw, dtype=np.int64)
            # --- 布局 A：IMAX 在 +0x58 ---
            m = v.size - 12
            if m > 0:
                ok = (v[11:11 + m] == IMAX) & (v[10:10 + m] == 0)
                for k in range(5):
                    a1 = v[2 * k:2 * k + m]
                    b1 = v[2 * k + 1:2 * k + 1 + m]
                    ok &= (a1 > 0x10000) & (a1 < 0x7FFF00000000) & ((a1 - b1) == 0x10)
                for i in np.nonzero(ok)[0]:
                    hits.append((base + o + int(i) * 8, SEL_START, SEL_LEN))
            # --- 布局 B：IMAX 在 +0x38 ---
            m2 = v.size - 8
            if m2 > 0:
                ok2 = (v[7:7 + m2] == IMAX)
                for k in range(3):
                    a1 = v[2 * k:2 * k + m2]
                    b1 = v[2 * k + 1:2 * k + 1 + m2]
                    ok2 &= (a1 > 0x10000) & (a1 < 0x7FFF00000000) & ((a1 - b1) == 0x10)
                ok2 &= (v[6:6 + m2] > 0) & (v[6:6 + m2] < 10000000)
                for i in np.nonzero(ok2)[0]:
                    hits.append((base + o + int(i) * 8, 0x40, 0x48))
        o += n


def find_selstate(h, hints=None):
    """返回所有「选区状态」结构：[(基址, 起点偏移, 长度偏移)]（通常每个文档一个）。

    hints 给了「先扫这些区域」（[(base, size), ...]），命中就直接返回 —— 删一次之后
    AU 会在同一个堆区里重建这个结构，只扫那一片几毫秒就够，不用全内存扫 1 秒。

    实测 AU 26 里存在两种布局，都要认：
    A（旧）5 组 (p, p-0x10) 指针 + 0 + INT64_MAX，选区在 +0x60/+0x68；
    B（新）3 组 (p, p-0x10) 指针 + 计数 + INT64_MAX，选区在 +0x40/+0x48。
    写这套结构能直接决定 AU 的选区（写 1000000/4800 再发删除，时长精确 -4800，已实测）。
    """
    hits = []
    if hints:
        for base, size in hints:
            _scan_region(h, base, size, hits)
        if hits:
            return _dedup(hits)
    for base, size in regions(h):
        _scan_region(h, base, size, hits)
    return _dedup(hits)


def _dedup(hits):
    seen, out = set(), []
    for base, so, lo in hits:
        if base in seen:
            continue
        seen.add(base)
        out.append((base, so, lo))
    return out


def read_selection(h, sel):
    """读选区 (起点, 长度)（采样点）。sel 可以是 (基址, 起点偏移, 长度偏移) 或裸地址。"""
    if isinstance(sel, (tuple, list)):
        base, so, lo = sel
    else:
        base, so, lo = sel, SEL_START, SEL_LEN
    s = read_qword(h, base + so)
    n = read_qword(h, base + lo)
    if s is None or n is None:
        return None
    return {"start": s, "len": n}


def write_qword(h, addr, val):
    buf = struct.pack("<q", int(val))
    got = c_size_t()
    ok = k32.WriteProcessMemory(h, c_void_p(addr), buf, 8, byref(got))
    return bool(ok and got.value == 8)


def write_selection(h, sel, start, length):
    """把选区写进权威结构（先写长度再写起点，避免中间态越界）。"""
    if isinstance(sel, (tuple, list)):
        base, so, lo = sel
    else:
        base, so, lo = sel, SEL_START, SEL_LEN
    start = max(0, int(start))
    length = max(0, int(length))
    if not write_qword(h, base + lo, length):
        return False
    if not write_qword(h, base + so, start):
        return False
    return True
