# -*- coding: utf-8 -*-
"""au_live.py - 以 60Hz 读取 AU 的选区/视图/时长/编辑事件，发布到 out/state.txt。

定位全部基于签名扫描（见 内存参数说明.md）。多个文档时用「全选」探针判定活动文档，
判定完把原选区写回，用户无感。

编辑检测：文档时长在内存里有若干 qword 副本，全部同步更新（实测 12/26 个命中）。
每帧只读其中一个，变化即视为一次编辑，事件记录 delta 与编辑前的选区。
（「撤销」菜单项文字在 AU 里恒为「撤销(&U)」，不随编辑变化，不能当信号——已否证。）
"""
import ctypes, json, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, 'out')
LIVE = os.path.join(OUT, 'state.txt')
LOG = os.path.join(OUT, 'au_live.log')
DOC = os.path.join(OUT, 'doc.json')            # 面板写：当前文档的真时长（权威）
DOC_LIVE = os.path.join(OUT, 'doc_live.json')   # 本服务写：自己认定的时长（只作记录，不参与判断）
CMD = os.path.join(OUT, 'cut_cmd.json')   # 面板 → 本服务：要删哪些区间（秒）
RES = os.path.join(OUT, 'cut_res.json')   # 本服务 → 面板：删的结果（已换算成秒）
RCAL_CMD = os.path.join(OUT, 'recal_cmd.json')  # 面板 → 本服务：重新校准（重扫选区/视图内存）
RCAL_RES = os.path.join(OUT, 'recal_res.json')  # 本服务 → 面板：校准结果

sys.path.insert(0, HERE)
import au_mem  # noqa: E402
import winutil as ov  # noqa: E402
try:
    import au_batch  # noqa: E402  （进程内直调 WaveDocument::MultiDelete，一次删上百段）
except Exception:  # pragma: no cover
    au_batch = None

u = ctypes.windll.user32
k32 = ctypes.windll.kernel32

PH_POLL = 0.016          # 主循环间隔
RESCAN_EVERY = 60.0      # 定期重扫（结构可能移动）；池子/记录链正常时没必要每 20 秒来一次
POLL_DUR_GAP = 0.08      # 时长轮询间隔（原来每轮都读，约 60 次/秒）
MIN_SCAN_GAP = 1.0       # 两次全量扫描的最短间隔：任何一条自愈逻辑都不该把扫描打成死循环
DUR_GROUP = 6            # 用几个副本一起确认时长变化
WM_COMMAND = 0x0111
CMD_DELETE = 35063        # 编辑 > 删除
CMD_DEL_ALL_MARKS = 35080  # 编辑 > 标记 > 删除所有标记（可撤销，整份重写标记的前置动作）
CMD_DEL_SELECTED = 35079   # 编辑 > 标记 > 删除所选标记（只认标记面板里的选中集）
CMD_NEXT_POINT = 35593     # 编辑 > 标记 > 将播放指示器移至下一点（顺带选中它落到的那条标记）
CMD_PREV_POINT = 35594     # 编辑 > 标记 > 将播放指示器移至上一点
MARK_CMDS = {'next': CMD_NEXT_POINT, 'prev': CMD_PREV_POINT, 'del': CMD_DEL_SELECTED, 'del-all': CMD_DEL_ALL_MARKS}
# 视图 > 缩放（删之前放大到只剩一条标记，标记绘制量最小；删完缩回全文件）
CMD_ZOOM_SEL = 35346       # 缩放到时间选区
CMD_ZOOM_ALL = 35325       # 缩小到整个文件
CMD_ZOOM_FULL = 35326      # 缩小到完整（时间轴）
CMD_ZOOM_IN = 35317        # 放大（时间）
CMD_ZOOM_OUT = 35323       # 缩小（时间）
ZOOM_TARGET = 48           # 删之前把视图缩到 1 ms（48 采样点 @48k）：屏幕上只剩极窄一条，标记一条都看不见
ZOOM_MAX = 90              # 最多按几次「放大」（368 s -> 1 ms 实测 43-45 次）
ZOOM_STEP = 0.012          # 每次「放大」后等多久（实测 12 ms 连按 44 下稳定到 1 ms；10 ms 会丢）
DUR_LIMIT = 5_000_000_000  # 时长的合理上限（采样点，48k 下约 28 小时）；超过它的一定是别的数据（指针/double 位模式）
DOC_SCAN_DELAY = 0.45      # 换文档后隔这么久再重扫内存（AU 还在读盘时扫到的是半成品）


def log(msg):
    try:
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write('%s %s\n' % (time.strftime('%H:%M:%S'), msg))
    except OSError:
        pass


def now_ms():
    return int(time.time() * 1000)


class Live:
    def __init__(self):
        self.pid = None
        self.h = None
        self.hr = None
        self.au = None
        self.sel_addrs = []
        self.sel_addr = None
        self.mir = None
        self.pool = au_mem.StatusPool(log=log) if au_mem else None
        self.sel_t = 0.0
        self.doc_t = 0.0
        self.dur = 0
        self.doc_cells = []      # [(时长地址, 编辑起点地址)]
        self.sr = 48000
        self.edit_n = 0
        self.last_sel = (0, 0)
        self.last_scan = 0.0
        self.pending_scan = 0.0
        self.poll_dur_at = 0.0   # 上一次轮询时长（每 POLL_DUR_GAP 一次，不用每轮都读内存）
        self.dur_cut_at = 0.0     # 刚剪完的那一下：这段时间内不拿面板报的旧时长往回纠  # 换文档后延迟重扫（等 AU 自己把新文档读进来）
        self.pool_retry = 0      # 状态栏池读不到时的快速重试次数（见 scan()）
        self.pid_check = 0.0
        self.dead = 0
        self.viewA = 0
        self.viewB = 0
        self.dur_ready = False
        self.ref = 0             # 面板（JSX）给的参照时长，用来筛掉假单元
        self.ref_mt = 0.0        # doc.json 的 mtime（超过 3 秒就当参照过期，别再纠正自己）
        self.ref_t = 0.0
        self.ref_path = ''       # 面板报的当前文档路径（换文档时靠它认出来）
        self.doc_path = ''       # 已经同步过的文档路径
        self.gen = 0             # 文档代号：换文档时 +1，面板看到它变了就重置播放头/时长
        self.sw_t = 0.0          # 上一次换文档的时刻（防止读错单元时反复 +1）
        self.sw_wait = 0         # 冷却期里已经触发过一次重扫（别每秒都重扫）
        self.ref_dur_val = 0     # 这次换文档时面板报的时长（用来分清「换文档」和「读错单元」）
        self.ph_addrs = []       # 播放头结构地址（删完 AU 把播放头留在删除点）
        self.ph_vals = {}        # 每个候选地址上一次读到的值（用来找出"活着"的那份）
        self.ph_best = None      # 上次确认在变的地址
        self.ph_pos = None       # 最近一次确认的播放头（暂停时保持不变）
        self.ph_sel_prev = None  # 上一次看到的 (选区起点, 选区终点)，暂停时点/拖选区会挪播放头
        self.ph_dur_seen = 0      # 上一次扫播放头时用的「文档时长」，变了要重扫
        self.ph_stale = 0.0       # 候选全都不动（可能是裁剪/换文档后旧副本被换掉）时的时间戳
        self.ph_dirty = 0.0       # 刚剪过/刚换过文档：这段时间里「全都不动」很可能是地址作废
        self.ph_scan_at = 0.0     # 上一次重扫播放头地址的时刻
        self.ph_empty_since = 0.0 # 一个候选都过不了过滤（地址属于上一个文档）的起始时刻
        self.ph_pinned = False     # 当前位置是「钉在选区起点」上的（不是真读到的播放头）
        self.ph_idle_since = 0.0   # 钉住之后一直没人动的起始时刻
        self.ph_cool_until = 0.0   # 重扫后地址没变 -> 一段时间内别再扫
        self.ph_t = 0.0          # 上一次看到内存记录变化的时刻（用来区分「播放中」和「暂停」）
        self.ph_hist = {}        # 每个候选地址最近半秒的变化时刻（判断哪份是真在跟播放头）
        self.batcher = None      # au_batch.BatchDeleter（进程内批量删除，惰性创建）

    # ---------- process / window ----------
    def attach(self):
        # AU 窗口还在就认为进程活着：find_pid() 要起一个 tasklist 进程（~100ms），
        # 每圈都调会把主循环拖到 8Hz，播放位置的采样精度跟着掉到 0.12s。
        if self.h and self.au and u.IsWindow(ctypes.c_void_p(self.au)):
            return True
        now = time.time()
        if now - self.pid_check < 0.5:
            self.au = self.au if (self.au and u.IsWindow(ctypes.c_void_p(self.au))) else ov.find_au()
            return bool(self.h and self.au)
        self.pid_check = now
        pid = au_mem.find_pid()
        if not pid:
            return False
        if pid != self.pid:
            self.close()
            self.pid = pid
            try:
                self.h = au_mem.open_proc(pid)
                self.hr = au_mem.open_proc_rw(pid)
            except Exception:
                self.pid = None
                return False
            log('attached pid=%d' % pid)
            self.dur_ready = False
            self.scan()
        if not self.au or not u.IsWindow(ctypes.c_void_p(self.au)):
            self.au = ov.find_au()
        return self.au is not None

    def close(self):
        for h in (self.h, self.hr):
            try:
                if h:
                    k32.CloseHandle(ctypes.c_void_p(h))
            except Exception:
                pass
        self.h = self.hr = None
        self.pid = None

    def scan(self):
        # 兜底闸门：全量扫一趟要 0.3~0.5 秒，绝不该 1 秒内来两次。曾经出现过
        # 「这份文档里一个播放头候选都找不到」时 ph_scan_at 不刷新，ph_stale 于是
        # 每一轮循环都触发扫描 —— 实测把 au_live 打到 96% CPU。这里再拦一道。
        now0 = time.time()
        if self.last_scan and (now0 - self.last_scan) < MIN_SCAN_GAP:
            if not self.pending_scan:
                self.pending_scan = now0 + MIN_SCAN_GAP
            return
        self.last_scan = t_scan = now0
        # 状态栏时间池能用时就不做全内存扫（一趟全内存扫 0.4~0.5s，会让书签条和
        # 播放头卡一下）。池子挂了才回到老路（locate 全内存找镜像记录）。
        pool_ok = False
        if self.pool is not None:
            try:
                pool_ok = bool(self.pool.state(self.h, self.sr, self.dur))
            except Exception:
                pool_ok = False
        # 选区结构 + 文档信息单元格 + 播放头记录合成一趟扫
        # （原来各扫一遍 392MB：1.18s + 0.42s + 0.39s，现在一趟约 0.45s）
        need_sel = not (self.sel_addrs and pool_ok and (time.time() - self.sel_t) < 300)
        need_doc = not (self.doc_cells and self.dur_ready and not self.dead
                        and (time.time() - self.doc_t) < 120)
        # 播放头结构只用于「猜编辑点」，60 秒刷一次就够
        # 播放头结构 60 秒刷一次就够；但「所有候选都不动」超过 1 秒（真暂停之外的
        # 那种：地址作废）要提前重扫，否则跟随会失灵到下一次例行扫描。两次重扫至少隔 3 秒。
        # 布局 B 的播放头记录要用「本文档时长」锚定（见 au_mem._scan_ph_chunk）：
        # 启动/换文档后的第一扫还拿不到时长，扫了也白扫，所以时长一到位就补扫一次。
        ddur = int(self.dur or 0)
        need_ph = ((not self.ph_addrs and time.time() > self.ph_cool_until)
                   or (time.time() - self.ph_t) > 60
                   or (self.ph_stale and (time.time() - self.ph_scan_at) > 3.0)
                   or bool(ddur and ddur != self.ph_dur_seen))
        if need_sel or need_doc or need_ph:
            sel_hits, doc_hits, ph_hits = [], [], []
            try:
                sel_hits, doc_hits, ph_hits = au_mem.scan_mem(
                    self.h, sr=self.sr or 48000, need_doc=need_doc, need_ph=need_ph,
                    dur=ddur)
            except Exception:
                sel_hits, doc_hits, ph_hits = [], [], []
            if need_sel:
                self.sel_addrs = sel_hits
                self.sel_t = time.time()
            if need_doc and doc_hits:
                self.doc_cells = doc_hits
                self.doc_t = time.time()
            if need_ph:
                self.ph_dur_seen = ddur
                self.ph_pinned = False
                self.ph_idle_since = 0.0
                # 扫过就算扫过（哪怕一条候选都没找到）：不刷新 ph_scan_at 的话，
                # 「等 3 秒再重扫」的判据永远成立，扫描会连成死循环。
                self.ph_scan_at = time.time()
                self.ph_stale = 0.0
                # 重扫本身也算一次尝试：8 秒内别再因为「钉住不动」重复扫，
                # 否则暂停时一分钟能扫十几次（真修好了重扫一次就够）。
                self.ph_cool_until = max(self.ph_cool_until, time.time() + 8.0)
                if not ph_hits:
                    # 这份文档里找不到播放头结构（文档极短 / 刚打开还没建 / AU 换了内部布局）：
                    # 没有候选就别惦记，冷却拉长到 20 秒，否则「没有候选」会变成
                    # 每秒一次的全内存扫描（用户看到的就是任务管理器里那个 96% 的 python）。
                    self.ph_addrs = []
                    self.ph_best = None
                    self.ph_vals = {}
                    self.ph_hist = {}
                    self.ph_cool_until = max(self.ph_cool_until, time.time() + 20.0)
            if need_ph and ph_hits:
                _old_ph = list(self.ph_addrs)
                self.ph_addrs = [x[0] for x in ph_hits][:16]
                if _old_ph and set(_old_ph) == set(self.ph_addrs):
                    # 地址一个都没变：说明结构就在原地，是真的停着（暂停）。
                    # 给一段冷却，别每隔十秒再扫一遍。
                    self.ph_cool_until = time.time() + 60
                    self.ph_idle_since = 0.0
                self.ph_t = time.time()
                self.ph_stale = 0.0
                self.ph_dirty = 0.0
                self.ph_scan_at = time.time()
                # 地址换了，旧地址的采样值/变化记录都不再有意义
                self.ph_pos = None      # 原来钉在选区起点上的值是假的，丢掉重新认
                self.ph_vals = dict((a, v) for a, v in self.ph_vals.items() if a in self.ph_addrs)
                self.ph_hist = dict((a, v) for a, v in self.ph_hist.items() if a in self.ph_addrs)
        locs = []
        if not pool_ok:
            try:
                locs = au_mem.locate(au_mem.open_proc(self.pid))
            except Exception:
                locs = []
        # 多个文档同时打开时，每组文档都有同形状的记录；优先挑「视图/选区都落在当前文档长度内」的那组。
        # self.dur 是上一轮读到的文档长度（首轮可能为 0，那就先用第一组）。
        self.mir = None
        for base, stride, stt in locs:
            if self.mir is None:
                self.mir = (base, stride)
            lim = (self.dur or 0) * 1.001
            if lim and stt["viewEnd"] <= lim and stt["selEnd"] <= lim:
                self.mir = (base, stride)
                break
        # 播放头结构跟选区/文档信息同一趟扫描（见上面的 need_ph）
        self.pick_active()
        self.locate_dur()
        log('scan %.2fs sel=%s mir=%s pool=%d dur=%s doccells=%d ph=%d best=%s' %
            (time.time() - t_scan, [hex(x[0]) for x in self.sel_addrs], self.mir, 1 if pool_ok else 0, self.dur,
             len(self.doc_cells), len(self.ph_addrs), self.ph_best))
        if not pool_ok:
            # 刚打开/刚切换文件时状态栏显示的还是占位符，这一次读到的是空的：
            # 0.6 / 1.2 / 2.4 / 4 秒各再来一次，别等 60 秒的例行扫描。
            # 等不起的原因是面板全靠 state.txt 里的视图/播放头来喂书签条和列表，
            # 这期间什么都是死的（用户看到的就是“打开新文件后十几秒才能选中”）。
            self.pool_retry += 1
            if self.pool_retry <= 4 and not self.pending_scan:
                self.pending_scan = time.time() + min(4.0, 0.6 * (2 ** (self.pool_retry - 1)))
        else:
            self.pool_retry = 0

    # ---------- 快速重扫（删一次之后只用几毫秒刷新选区结构） ----------
    def region_of(self, addr):
        try:
            for base, size in au_mem.regions(self.h):
                if base <= addr < base + size:
                    return (base, size)
        except Exception:
            pass
        return None

    def rescan_sel(self):
        """只扫上一次命中结构所在的那几片堆区；扫不到再退回全内存扫。"""
        t0 = time.time()
        hints = []
        for a in (self.sel_addrs or []):
            base = a[0] if isinstance(a, (tuple, list)) else a
            r = self.region_of(base)
            if r and r not in hints:
                hints.append(r)
        try:
            self.sel_addrs = au_mem.find_selstate(self.h, hints=hints) if hints else au_mem.find_selstate(self.h)
        except Exception:
            self.sel_addrs = []
        self.pick_active()
        return int((time.time() - t0) * 1000)

    # ---------- active document ----------
    def sel_of(self, a):
        try:
            return au_mem.read_selection(self.hr, a)
        except Exception:
            return None

    def pool_claim(self, cands, prev):
        """用 AU 状态栏那 6 个时间串认领「当前选区结构」：内存里同一份选区有好几份
        副本，只有 AU 正在用的那份和状态栏读数一致。读不到 / 对不上就返回 None。"""
        try:
            ps = self.pool.peek(self.h, self.sr) if self.pool else None
        except Exception:
            ps = None
        if not ps:
            return None
        sa = int(ps.get('selStart') or 0)
        sb = int(ps.get('selEnd') or 0)
        # 状态栏那串时间只到毫秒，内存里是采样数：3.249 s 对 155952 采样，
        # 而结构里存的是 155974 —— 差 22 个采样（0.46 ms）。这里必须留容差，
        # 否则「空选区」时永远认不出来，只能退回全选探针（用户看到时间线闪一下全选）。
        tol = max(2, int((self.sr or 48000) * 0.0025))
        hits = []
        for a in cands:
            s = self.sel_of(a)
            if not s:
                continue
            st0, ln0 = int(s['start']), int(s['len'])
            if sa == sb:
                # 没有选区：只认「起点对得上、长度≈0」的那份
                if abs(st0 - sa) <= tol and ln0 <= tol:
                    hits.append(a)
            elif abs(st0 - sa) <= tol and abs((st0 + ln0) - sb) <= tol:
                hits.append(a)
        if not hits:
            return None
        if prev is not None:
            for a in hits:
                if a[0] == prev[0]:
                    return a
        return hits[0]

    def pick_active(self, allow_probe=False):
        # 认领「当前选区结构」。allow_probe=False 时绝不动用户的选区 ——
        # 全选探针会让时间线闪一下全选、还把用户拖好的选区冲掉（用户实测反馈）。
        # 只有真要裁剪（do_cut）发现认不出来时，才允许探一次。

        prev = self.sel_addr
        self.sel_addr = None
        # 面板正在「写内存选区 → 发删除」时不能插进全选探针，否则会把
        # 刚写好的选区冲掉（表现为「删了个寂寞」）。写内存选区的旧实现会置忙碌标记。
        try:
            if time.time() - os.path.getmtime(os.path.join(OUT, "edit_busy.flag")) < 8.0:
                return
        except OSError:
            pass
        cands = [a for a in self.sel_addrs if self.sel_of(a) is not None]
        if not cands:
            return
        if len(cands) == 1:
            self.sel_addr = cands[0]
            return
        # ① 先看状态栏（完全无害，也是唯一常态可用的判据）。
        hit = self.pool_claim(cands, prev)
        if hit is not None:
            self.sel_addr = hit
            log('active sel=0x%x (of %d, by pool)' % (self.sel_addr[0], len(cands)))
            return
        # ② 状态栏读不到：粘住上次认定的结构（它至少曾经对过）。
        # 全选探针会把用户正在拖的选区冲掉（界面上一闪全选、然后选区就没了），
        # 能不用就不用 —— 状态栏读不到几乎都是 AU 忙 / 在读盘 / 在播，等一两百毫秒就好。
        if prev is not None:
            for a in cands:
                if a[0] == prev[0] and self.sel_of(a) is not None:
                    self.sel_addr = a
                    return
        for _ in range(5):
            time.sleep(0.05)
            hit = self.pool_claim(cands, None)
            if hit is not None:
                self.sel_addr = hit
                log('active sel=0x%x (of %d, by pool, waited)' % (self.sel_addr[0], len(cands)))
                return
        if not allow_probe:
            # 认不出来就先不定，下次扫描（或真要裁剪时）再说。刚换文档/刚启动时
            # 状态栏还是占位符，等一会儿就好，不值得为此动用户的选区。
            return
        # ③ 真的认不出来（刚换文档、结构全换了、状态栏又是占位符）才用全选探针：
        # 发「选择所有时间」→ 看哪份副本变成「起点 0、长度=本文档时长」→ 清除选区 → 写回原值。
        saved = {a: self.sel_of(a) for a in cands}
        self.post(35114)  # 全选
        time.sleep(0.25)
        hit = None
        dur0 = int(self.dur or 0)
        for a in cands:
            s = self.sel_of(a)
            if not s or int(s['start']) != 0:
                continue
            ln0 = int(s['len'])
            # 「全选」的长度应当等于当前文档时长；僵尸副本停在上一个文档的长度上
            if ln0 > 0 and (not dur0 or abs(ln0 - dur0) <= max(2, dur0 // 100)):
                hit = a
                break
        self.post(35117)  # 清除时间选区
        time.sleep(0.12)
        for a, s in saved.items():
            try:
                au_mem.write_selection(self.hr, a, s['start'], s['len'])
            except Exception:
                pass
        if hit is None:
            # 探针什么都没探出来（AU 忙到没处理「选择所有时间」）：宁可这次不定，
            # 也不要瞎猜 cands[0] —— 猜错会让 state.txt 报出别的文档残留的选区，
            # 之后写进去的选区 AU 也不理（「执行裁剪 applied=0」）。
            log('active sel: 探针没认出来（of %d），稍后重试' % len(cands))
            self.pending_scan = time.time() + 0.4
            return
        self.sel_addr = hit
        log('active sel=0x%x (of %d, by probe)' % (self.sel_addr[0], len(cands)))

    def post(self, cid):
        if self.au:
            u.PostMessageW(ctypes.c_void_p(self.au), 0x0111, cid, 0)

    # ---------- duration ----------
    def doc_dur(self):
        """初始时长（采样点）：视图贴合整条时 viewB 就是时长（最可靠）；
        否则退回面板写的 out/doc.json。"""
        try:
            with open(DOC, 'r', encoding='utf-8') as f:
                d = json.load(f)
            if d.get('sr'):
                self.sr = int(d['sr'])
            fallback = int(d.get('dur') or 0)
        except Exception:
            fallback = 0
        if self.mir:
            base, stride = self.mir
            va = au_mem.read_qword(self.h, base + 2 * stride) or 0
            vb = au_mem.read_qword(self.h, base + 4 * stride) or 0
            if va == 0 and vb > 0:
                return vb
        return fallback

    def ref_dur(self):
        """面板（JSX）写进 out/doc.json 的真时长，用来过滤内存里的假单元。

        假单元有两类：dur=48000 的缓冲大小、以及另一个文档的旧时长。
        真值就包在参考值附近，超出 0.5x..2.5x 的候选一律不信。
        """
        now = time.time()
        if now - self.ref_t < 1.0:
            return self.ref
        self.ref_t = now
        try:
            try:
                self.ref_mt = os.path.getmtime(DOC)
            except OSError:
                self.ref_mt = 0.0
            with open(DOC, 'r', encoding='utf-8') as f:
                d = json.load(f)
            self.ref = int(d.get('dur') or 0)
            if d.get('sr'):
                self.sr = int(d['sr'])
            # 面板偶尔只写时长不写路径（省一次序列化），空的就当"没说"，保留上次的
            if d.get('path'):
                self.ref_path = str(d['path'])
        except Exception:
            self.ref = 0
        return self.ref

    def sync_dur(self):
        # 刚剪完的一两秒里，面板手里的 doc.json 还是剪之前的时长（它的 JSX 读数比
        # AU 的实际时长慢一拍）。这段窗口里以内存读到的为准，否则会来回打架：
        # 日志里成片的「dur fix A -> B (panel)」「dur B -> A」就是它。
        if self.dur_cut_at and (time.time() - self.dur_cut_at) < 2.5:
            return
        """面板用 ExtendScript 直读出来的时长是唯一权威：和本地挑出来的值不一致就采信它。

        内存里的「文档信息」单元只是缓存，旧文档的单元会一直留在进程里；一旦挑错，
        播放头结构就被这个错时长的精确匹配全部过滤掉（实测 dur 卡在旧文档的 720000，
        内存里真正的播放头 dd=1664755 一条也进不来），表现就是列表不跟随播放。
        ref_dur() 自己带 1 秒缓存，所以这个比对放在 60Hz 的 state() 里也几乎不花钱。
        """
        ref = self.ref_dur()
        if not ref or not self.dur:
            return
        # 面板只认 3 秒内的 doc.json：面板关掉/卡住时文件里的旧时长可能是别的文档的，
        # 拿它纠正就会和 poll_dur 读到的真实时长对打（实测 30 Hz 对打几千行）。
        if not getattr(self, 'ref_mt', 0.0) or time.time() - self.ref_mt > 3.0:
            return
        tol = max(2, int((self.sr or 48000) * 0.02))   # 20 毫秒以内不算“不一致”
        if abs(ref - self.dur) <= tol:
            return
        log('dur fix %d -> %d (panel)' % (self.dur, ref))
        self.dur = ref
        self.dur_ready = True
        self.ph_best = None
        self.ph_vals.clear()
        self.ph_hist.clear()
        self.ph_pos = None

    def save_doc(self):
        # 只写自己的记录（out/doc_live.json）。绝不能写 out/doc.json：那份是面板用
        # ExtendScript 报回来的权威值，服务再把自己的猜测写回去就成了自己喂自己 ——
        # 一旦挑错单元（实测 dur 停在旧文档的 720000 十几分钟）就再也纠正不过来，
        # 而播放头结构又按这个时长过滤，于是列表完全不跟随播放。
        try:
            with open(DOC_LIVE, 'w', encoding='utf-8') as f:
                json.dump({'path': self.doc_path or self.ref_path, 'dur': self.dur, 'sr': self.sr}, f)
        except OSError:
            pass

    # ---------- 换文档 ----------
    def maybe_switch_doc(self):
        """面板换了文档（doc.json 的 path 变了）时，把跟文档绑定的缓存全丢掉。

        不这么做的后果（实测）：换文档后时长地址还指着上一个文档的结构，
        面板看到「时长 −359.43 秒」这条假编辑事件、播放头也按旧时长过滤，
        于是时长来回跳几次、指针乱跳几次，等 120 秒节流到期才稳定。
        """
        self.ref_dur()
        p = self.ref_path
        if not p or p == self.doc_path:
            return
        first = not self.doc_path
        self.doc_path = p
        if first:
            return          # 第一次拿到路径只是初始化，不是换文档
        self.switch_doc()

    def switch_doc(self):
        self.gen += 1
        self.sw_t = time.time()
        self.sw_wait = 0
        self.doc_cells = []
        self.doc_t = 0.0
        self.sel_addrs = []
        self.sel_addr = None
        self.sel_t = 0.0
        self.ph_addrs = []
        self.ph_vals.clear()
        self.ph_best = None
        self.ph_pos = None
        self.ph_sel_prev = None
        self.ph_t = 0.0
        self.ph_dirty = time.time()
        self.mir = None
        self.last_sel = (0, 0)
        self.dur_ready = False
        self.dead = 0
        self.last_scan = 0.0
        # 面板报的时长就是新文档的权威值：拿它当基线，重扫时才能在
        # 「旧文档的时长单元」和「新文档的时长单元」之间挑对（两者的票数会打平）。
        ref = self.ref_dur()
        if ref:
            self.dur = ref
            self.ref_dur_val = ref
            self.dur_ready = False   # 下一次读数只当基线（否则会把几采样的误差报成编辑）
        log('doc switch gen=%d path=%s ref=%d' % (self.gen, self.doc_path, self.dur))
        # 不在这里立刻全扫：AU 自己还在读盘、画波形，这时扫到的是半成品，
        # 而且 find_selstate + find_docinfo 要白烧 1.6 秒 CPU。隔 DOC_SCAN_DELAY 再扫。
        self.last_scan = time.time()
        self.pending_scan = time.time() + DOC_SCAN_DELAY
        self.pool_retry = 0
        # 状态栏池不继承上一份文档的失败退避：新文档是新的开始，马上允许再试一次
        try:
            if self.pool:
                self.pool.kick()
        except Exception:
            pass

    def locate_dur(self):
        """定位「文档信息」结构（相邻两个 qword：编辑起点、文档时长）。

        签名会误中「指针位模式」之类的假单元（实测同一进程里能出现 4 个命中，
        其中两个是 1973236967592 这种地址、还有一个是 double 的位模式），
        所以这里按「值合理 + 多数派 + 离上次时长最近」挑，不能直接取第 0 个。
        """
        # find_docinfo 是 0.3~0.5s 的全内存扫：池子/记录链都正常时没必要每 20s 重来一次，
        # 只有第一次、读失败（dead）或还没拿到基线时才重扫。
        if self.doc_cells and self.dur_ready and not self.dead and (time.time() - self.doc_t) < 120:
            return
        # 单元格快照刚被 scan() 的合并扫描刷新过（1 秒内）就不再扫一遍
        if not (self.doc_cells and (time.time() - self.doc_t) < 1.0):
            self.doc_cells = []
            try:
                self.doc_cells = au_mem.find_docinfo(self.h, sr=self.sr)
            except Exception:
                self.doc_cells = []
            self.doc_t = time.time()
        best = self.pick_dur(self.dur_votes())
        self.dur_ready = False      # 刚定位/重扫：下一次读数只作基线，不算编辑
        if best:
            self.dur = best
        elif not self.dur:
            self.dur = self.doc_dur()

    def dur_votes(self):
        """读一遍所有候选单元，只留合理值。"""
        out = []
        for addr, saddr in self.doc_cells:
            q = au_mem.read_qword(self.h, addr)
            if q is None or q <= 1000 or q > DUR_LIMIT:
                continue
            st = au_mem.read_qword(self.h, saddr) or 0
            if st < 0 or st > q:
                continue
            # 视图一定落在文档里：时长不可能比视图终点还短。
            # 编辑过的会话里会冒出一批 dur=48000 的假单元（缓冲大小），
            # 它们在数量上会盖过真单元，这条不变量正好把它们全挡掉。
            # 视图终点是时长的下界，但它会随编辑一起变（整条视图时 viewB == 时长），
            # 而镜像的更新比 duration 单元慢一拍 —— 用严格比较会把「刚删掉一段」
            # 读成「时长比视图还短」而丢掉这次变化。所以只挡明显荒谬的（差 10% 以上），
            # 这也正好把 dur=48000 的假单元挡掉。
            if self.viewB > 0 and q < int(self.viewB * 0.9):
                continue
            # 再按面板给的真时长收紧：一次编辑不会让文件变成原来的一半以下
            # 或两倍以上，超出这个带宽的候选（另一个文档、缓冲大小）直接丢掉。
            ref = self.ref_dur()
            if ref:
                # 下限原来写死 2 秒（2*sr），短文档（短视频的 1.9 秒音频）会被整体过滤掉：
                # 票数永远为空 -> 判「失效」-> 重扫 -> 永远重扫。改成 0.25 秒后由
                # 上面的「视图终点是时长下界」去挡 48000 这类缓冲大小假单元。
                if q < max(int(self.sr * 0.25), 1000) or q > int(ref * 2.5):
                    continue
            out.append(q)
        return out

    def pick_dur(self, vals):
        """多数派胜出；并列时取离上一次时长最近的那个。"""
        if not vals:
            return 0
        cnt = {}
        for v in vals:
            cnt[v] = cnt.get(v, 0) + 1
        top = max(cnt.values())
        cands = [v for v, n in cnt.items() if n == top]
        if len(cands) == 1:
            return cands[0]
        # 面板给的参照值优先：换文档时旧文档的单元还留在内存里，票数会打平，
        # 按「离上次时长最近」会挑回旧的那个。
        if self.ref:
            near = [v for v in cands if abs(v - self.ref) <= max(2 * self.sr, int(self.ref * 0.02))]
            if near:
                return min(near, key=lambda v: abs(v - self.ref))
        if self.dur:
            return min(cands, key=lambda v: abs(v - self.dur))
        return min(cands)

    def poll_dur(self):
        """返回 True 表示时长发生了变化（= AU 里发生了一次编辑）。"""
        if not self.doc_cells:
            return False
        vals = self.dur_votes()
        if not vals:
            # 一个候选都没有：可能是单元格暂时读不到，也可能是这份文档短到被下面的
            # 下限过滤掉了。别每轮都置 dead（dead 归零又会立刻重扫 —— 实测短文档
            # 1.9 秒时被这个循环打到 96% CPU），最多 5 秒补扫一次。
            if time.time() - self.last_scan > 5.0:
                self.dead = max(self.dead, 1)
            return False
        q = self.pick_dur(vals)
        if not q:
            return False
        if not self.dur_ready:
            # 刚连上 / 刚重扫完 / 刚换文档：这一次读数只当基线，不能当编辑事件发出去，
            # 否则服务重启时会把「时长从 1 秒变成 59 秒」报成一次 58 秒的插入。
            self.dur = q
            self.dur_ready = True
            if self.ref and abs(q - self.ref) > max(2 * self.sr, int(self.ref * 0.02)):
                # 单元挑到了另一个文档的（换文档后旧单元还在内存里）：面板的 JSX 值才是权威
                self.dur = self.ref
            self.save_doc()
            return False
        if q == self.dur:
            return False
        # 一次编辑不可能改掉 35% 的时长：这是换文档（面板还没来得及写 doc.json 时
        # 也会走到这里），按换文档处理，绝不能当成一次巨大的编辑发给面板。
        if self.dur and abs(q - self.dur) > max(2 * self.sr, int(self.dur * 0.35)):
            same_ref = bool(self.ref_dur_val) and abs(self.dur - self.ref_dur_val) <= max(2 * self.sr, int(self.ref_dur_val * 0.02))
            if same_ref:
                # 我们的时长已经和面板报的一致：这多半是内存里挑错了单元，不是换文档。
                # 别去加代号（否则换个文档代号会一路涨），隔一会儿重扫一次找对单元。
                if time.time() - self.last_scan > 30:
                    self.dead = max(self.dead, 1)
                return False
            if time.time() - self.sw_t < 3.0:
                # 刚换过文档：这时候读到的多半还是旧文档的单元，别再加一代。
                # 只让重扫触发一次（重扫是全内存扫，每轮都来会把状态发布卡住）。
                if not self.sw_wait:
                    self.sw_wait = 1
                    self.dead = max(self.dead, 1)
                return False
            self.switch_doc()
            return False
        old, self.dur = self.dur, q
        self.edit_n += 1
        log('dur %d -> %d (edit %d)' % (old, q, self.edit_n))
        self.save_doc()
        return True

    # ---------- 裁剪命令（面板把区间写进 cut_cmd.json，这里毫秒级执行） ----------
    def quick_dur(self, expect=None):
        """读所有时长副本。给了 expect 就优先返回离它最近的那个合理值。"""
        vals = []
        for addr, _start in self.doc_cells:
            try:
                v = au_mem.read_qword(self.h, addr)
            except Exception:
                continue
            if v and 1000 < v < DUR_LIMIT:
                vals.append(v)
        if not vals:
            return 0
        if expect:
            near = [v for v in vals if abs(v - expect) < max(self.sr, expect * 0.5)]
            if near:
                return min(near, key=lambda v: abs(v - expect))
        # 没有参照时用多数派
        best, cnt = 0, 0
        for v in set(vals):
            c = vals.count(v)
            if c > cnt or (c == cnt and v > best):
                best, cnt = v, c
        return best

    def do_batch_cut(self, pairs, sr):
        """进程内直调 WaveDocument::MultiDelete：一次 ExecuteAction 删掉全部区间。

        pairs 是 [(起始采样, 长度采样)]。返回结构同 do_cut（applied 用秒）。
        与逐段删除的区别：整批是一个 MultiAction 事务，AU 里按一次「撤销」全恢复；
        不依赖选区结构，也不受「每段等 30ms 收尾」的串行拖累，上百段仍是百毫秒级。
        """
        t0 = time.time()
        if not au_batch:
            return {'ok': False, 'err': 'batch_unavailable', 'applied': []}
        dur0 = self.dur or self.quick_dur()
        if not dur0:
            return {'ok': False, 'err': 'no_dur', 'applied': []}
        # 合并重叠/紧邻：MultiDelete 从后往前删，重叠区间会算错位置
        merged = []
        for a, b in sorted(pairs):
            if merged and a <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], b))
            else:
                merged.append((a, b))
        total = sum(b - a for a, b in merged)
        try:
            bd = self.batcher
            if bd is None:
                bd = au_batch.BatchDeleter(log=log)
                self.batcher = bd
            # 每次都校验一下：AU 重开过 / 换了文档，缓存的进程句柄和 DocMgr 就作废了
            if not bd.attach():
                self.batcher = None
                return {'ok': False, 'err': 'batch_unavailable', 'applied': []}
            # pairs 是 (起始采样, 结束采样)，MultiDelete 要的是 (起始, 长度)
            res = bd.delete([(a, b - a) for a, b in merged], dur0, sr=sr)
        except Exception as e:
            self.batcher = None
            log('batch error %s' % e)
            return {'ok': False, 'err': 'batch_error', 'msg': str(e), 'applied': []}
        if not res.get('ok'):
            return {'ok': False, 'err': 'batch_steps', 'msg': str(res.get('steps')),
                    'detail': res, 'applied': [], 'dur_before': dur0, 'dur_after': dur0}
        want = dur0 - total
        nd = 0
        t1 = time.time()
        while time.time() - t1 < 1.2:
            nd = self.quick_dur(want)
            if nd == want:
                break
            time.sleep(0.002)
        if nd != want:
            self.dur = nd or dur0
            self.dur_ready = True
            return {'ok': False, 'err': 'duration_mismatch',
                    'msg': 'expect %d got %d' % (want, nd), 'applied': [],
                    'dur_before': dur0, 'dur_after': self.dur}
        self.dur = want
        self.dur_ready = True
        self.last_sel = (0, 0)
        if self.sel_addr:
            try:
                au_mem.write_selection(self.hr, self.sel_addr, 0, 0)   # AU 删完会全选，清掉
            except Exception:
                pass
        self.ph_dirty = time.time()      # 剪完 AU 会把播放头结构搬走，地址要重新认一遍
        self.save_doc()
        log('batch cut ok %d段 共%d采样 dur=%d->%d wall=%dms thread=%sms' %
            (len(merged), total, dur0, want, int((time.time() - t0) * 1000), res.get('thread_ms')))
        return {'ok': True, 'mode': 'batch', 'applied': [[a / sr, b / sr] for a, b in merged],
                'sr': sr, 'dur_before': dur0, 'dur_after': want,
                'ms': int((time.time() - t0) * 1000)}

    def do_cut(self, ranges_sec, force=None):
        """按秒给区间：写内存选区 → 让 AU 自己删。返回结果字典（applied 用秒）。"""
        t0 = time.time()
        sr = self.sr or 48000
        pairs = []
        for a, b in ranges_sec:
            a = max(0, int(round(float(a) * sr)))
            b = max(a, int(round(float(b) * sr)))
            if b - a >= 24:                      # 小于半个毫秒的不要
                pairs.append((a, b))
        if not pairs:
            return {'ok': False, 'err': 'no_range', 'applied': []}
        # 默认走这一条：写内存选区 → AU 在 UI 线程自己删（一段一步撤销）。
        # 曾经的批量入口（au_batch：CreateRemoteThread 在 AU 进程里另起线程直调
        # WaveDocument::MultiDelete）看着快（26 段 0.54 秒），但实测会在 AU 里炸出
        # 「A nullptr was dereferenced.」（type: class abe::Marker，栈在
        # dvaui::ui::UI_Node::UI_DrawSelf ← aui::BeatAccentButton 的析构）：
        # 时间轴上有标记、且标记落在可见范围内时几乎必现，模态框还会卡住所有
        # ExtendScript 调用（面板整片无响应）。对照实验（同一份 185 条标记的文档）：
        #   批量路删 20.0s 处 50 ms → 异常 +1 且弹框；逐段路删同一区间 → 异常 +0 无弹框；
        #   批量路删 300s 处（标记不在可见范围）→ 异常 +0。
        # 所以批量只在显式 force=True 时用（调试用），日常一律走逐段。
        use_batch = bool(force)
        if use_batch:
            r = self.do_batch_cut(pairs, sr)
            if r.get('ok') or r.get('err') != 'batch_unavailable':
                return r
            log('batch 不可用，退回逐段')
        if not self.sel_addr or not self.doc_cells:
            self.scan()
        ranges = list(pairs)
        ranges.sort(key=lambda r: -r[1])         # 从后往前删，前面的时间点不受影响
        if not self.sel_addr:
            self.pick_active(allow_probe=True)
        if not self.sel_addr or not self.doc_cells:
            return {'ok': False, 'err': 'no_struct', 'applied': []}
        dur0 = self.dur or self.quick_dur()
        cur = dur0
        applied = []
        for a, b in ranges:
            want = cur - (b - a)
            try:
                au_mem.write_selection(self.hr, self.sel_addr, a, b - a)
            except Exception as e:
                return {'ok': False, 'err': 'write', 'msg': str(e), 'applied': applied,
                        'dur_before': dur0, 'dur_after': cur}
            got = None
            try:
                got = au_mem.read_selection(self.hr, self.sel_addr)
            except Exception:
                pass
            if not got or int(got['start']) != a or int(got['len']) != b - a:
                return {'ok': False, 'err': 'write_verify', 'msg': str(got), 'applied': applied,
                        'dur_before': dur0, 'dur_after': cur}
            self.post(CMD_DELETE)
            t1 = time.time()
            # AU 收到删除后先把选区清 0（约 30 ms），清完再写下一段，
            # 否则新写的选区会被它的收尾盖掉 → 第二段起「删了个寂寞」。
            # 上限 0.35 s（写内存选区那条老路径一直用这个固定等待）：有的文档里这份
            # 选区结构删完根本不回 0（实测 len 一直停在旧值，是 AU 内部的另一份副本），
            # 以前死等 0.8 秒，结果每段都要付满 0.8 秒，几十段就几十秒。
            while time.time() - t1 < 0.35:
                sv = self.sel_of(self.sel_addr)
                if sv is None:
                    self.rescan_sel()          # 结构搬走了才重扫（正常情况不会）
                    break
                if int(sv.get('len') or 0) == 0:
                    break
                time.sleep(0.004)
            nd = 0
            while time.time() - t1 < 1.2:
                nd = self.quick_dur(want)
                if nd == want:
                    break
                time.sleep(0.004)
            if nd != want:
                # 时长没按预期变：可能删到了别的文档，立刻停手
                self.dur = nd or cur
                self.dur_ready = True
                return {'ok': False, 'err': 'duration_mismatch',
                        'msg': 'expect %d got %d' % (want, nd), 'applied': applied,
                        'dur_before': dur0, 'dur_after': self.dur}
            cur = want
            applied.append([a / sr, b / sr])
            # 实测这个结构地址删完不会变（一直是同一个），没必要每段重扫；
            # 只有读不到时才重扫一次兜底。
            if self.sel_of(self.sel_addr) is None:
                self.rescan_sel()
        self.dur = cur
        self.dur_ready = True
        self.last_sel = (0, 0)
        self.save_doc()
        self.dur_cut_at = time.time()
        return {'ok': True, 'applied': applied, 'sr': sr,
                'dur_before': dur0, 'dur_after': cur,
                'ms': int((time.time() - t0) * 1000)}

    def check_recal(self):
        """面板点「重新校准」→ 写 recal_cmd.json；这里丢掉旧基址、全量重扫一次。"""
        try:
            rc = os.path.getmtime(RCAL_CMD)
        except OSError:
            return False
        try:
            with open(RCAL_CMD, 'r', encoding='utf-8') as f:
                req = json.load(f)
        except Exception:
            req = {}
        try:
            os.remove(RCAL_CMD)
        except OSError:
            pass
        t0 = time.time()
        src = 'chain'
        if self.pool:
            self.pool.forget()          # 视图可能来自状态栏时间池，一起丢掉重找
        self.scan()
        ms = None
        if self.mir:
            try:
                ms = au_mem.read_state(self.h, self.mir[0], self.mir[1])
            except Exception:
                ms = None
        if not ms and self.pool:
            try:
                ms = self.pool.state(self.h, self.sr, self.dur)
            except Exception:
                ms = None
            src = 'status'
        r = {'ts': req.get('ts') or now_ms(), 'ok': bool(ms),
             'pid': self.pid, 'mir': self.mir, 'src': src,
             'base': self.mir[0] if self.mir else None,
             'stride': self.mir[1] if self.mir else None,
             'sr': self.sr, 'dur': self.dur,
             'state': ms, 'wall': int((time.time() - t0) * 1000)}
        if not ms:
            r['err'] = 'not_found'
        tmp = RCAL_RES + '.tmp'
        try:
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(r, f)
            os.replace(tmp, RCAL_RES)
        except OSError:
            pass
        log('recal ok=%s mir=%s dur=%s wall=%dms' %
            (r['ok'], self.mir, self.dur, r['wall']))
        return True

    def zoom_focus(self, target=None):
        """删之前把视图缩到 ZOOM_TARGET（48 采样点 = 1 ms @48k）。
        实测：AU 对连发的 35317 会丢命令（20 ms 间隔连按 64 下一次只到 3 ms），
        所以一次只发一个、间隔 ZOOM_STEP 秒、每下都读视图宽度，够了立刻停。
        播放指示器由面板在发裁剪命令前移到时间轴开头（35317 的缩放中心跟着播放头走），
        这里不再自己跳标记。"""
        tgt = int(target or ZOOM_TARGET)
        t0 = time.time()
        # 面板在发裁剪命令前已把播放指示器移到时间轴开头（缩放中心跟着它走），
        # 这里只管放大，不再自己跳标记
        n = 0
        w = -1
        while n < ZOOM_MAX:
            self.post(CMD_ZOOM_IN)
            n += 1
            time.sleep(ZOOM_STEP)
            try:
                st = self.state()
                w = int(st['viewB']) - int(st['viewA'])
            except Exception:
                w = -1
            if 0 < w <= tgt:
                break
            if w <= 0:
                self.post(CMD_ZOOM_OUT)   # 一下子冲过头（视图宽度 0），退回一格
                time.sleep(0.05)
                try:
                    st = self.state()
                    w = int(st['viewB']) - int(st['viewA'])
                except Exception:
                    pass
                break
        log('zoom focus: 35317 x%d -> view %s samples (%.1f ms), %.0f ms' %
            (n, w, (w / float(self.sr or 48000) * 1000.0) if w > 0 else -1, (time.time() - t0) * 1000))
    def zoom_out_all(self, tries=3):
        """缩回整条文件。删完 AU 还在收尾，第一下 35326 偶尔被吞，所以带重试，
        但节奏要快：每 0.10 s 看一眼宽度，够宽（>= 时长 60%）就走。"""
        want = (self.dur or 0) * 0.6
        for i in range(tries):
            self.post(CMD_ZOOM_FULL if i % 2 == 0 else CMD_ZOOM_ALL)
            time.sleep(0.10)
            try:
                st = self.state()
                w = int(st['viewB']) - int(st['viewA'])
            except Exception:
                w = None
            if w is not None and want and w >= want:
                return
        log('zoom out 没成功（视图没收回去）')
    def check_cmd(self):
        """面板写完 cut_cmd.json 就执行（每个循环看一眼，文件不存在时只有一次 stat）。"""
        if not os.path.exists(CMD):
            return False
        try:
            with open(CMD, 'r', encoding='utf-8') as f:
                req = json.load(f)
        except Exception:
            req = None
        try:
            os.remove(CMD)
        except OSError:
            pass
        if not req:
            return False
        t0 = time.time()
        act = req.get('marks')
        if act in MARK_CMDS:
            # 「实时换标红」：先用 35593 跳到目标标记（AU 会顺手选中它），
            # 再用 35079 只删这一条 —— 不整份重写，一条 Ctrl+Z 就能撤回。
            try:
                self.post(MARK_CMDS[act])
                time.sleep(0.05)
                res = {'ok': True, 'mode': 'marks', 'action': act, 'applied': []}
            except Exception as e:
                res = {'ok': False, 'err': 'marks_fail', 'msg': str(e), 'applied': []}
        elif req.get('zoom'):
            z = req.get('zoom')
            try:
                if z == 'focus':
                    self.zoom_focus(req.get('target'))
                elif z == 'out':
                    self.zoom_out_all()
                elif z == 'in':
                    self.post(CMD_ZOOM_IN)
                elif z == 'full':
                    self.post(CMD_ZOOM_FULL)
                res = {'ok': True, 'mode': 'zoom', 'action': z, 'applied': []}
            except Exception as e:
                res = {'ok': False, 'err': 'zoom_fail', 'msg': str(e), 'applied': []}
        elif req.get('markers') == 'clear':
            # 清空时间轴上的标记：AU 自己的「编辑 > 标记 > 删除所有标记」，
            # 是一次正常编辑，Ctrl+Z 就能撤回，比自己拆内存安全得多。
            try:
                self.post(CMD_DEL_ALL_MARKS)
                time.sleep(0.05)
                res = {'ok': True, 'mode': 'clear', 'applied': []}
            except Exception as e:
                res = {'ok': False, 'err': 'clear_fail', 'msg': str(e), 'applied': []}
        else:
            # zoomFocus：删之前把视图放大到只剩一条标记，删完再缩回整条文件。
            # 起因：进程内 MultiDelete 和标记绘制撞车（abe::Marker / UI_DrawSelf），
            # 而对照实验显示「标记不在可见范围内」时从不复现 —— 缩小可见标记数即可避开。
            zf = bool(req.get('zoomFocus'))
            try:
                if zf:
                    self.zoom_focus()
                res = self.do_cut(req.get('ranges') or [], force=bool(req.get('batch')))
            except Exception as e:
                res = {'ok': False, 'err': 'exception', 'msg': str(e), 'applied': []}
            finally:
                if zf:
                    try:
                        time.sleep(0.08)
                        self.zoom_out_all()
                    except Exception:
                        pass
        res['ts'] = req.get('ts') or now_ms()
        res['wall'] = int((time.time() - t0) * 1000)
        tmp = RES + '.tmp'
        try:
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(res, f)
            os.replace(tmp, RES)
        except OSError:
            pass
        log('%s %s applied=%d dur=%s wall=%dms' %
            (res.get('mode') or 'cut', res.get('err') or 'ok',
             len(res.get('applied') or []), res.get('dur_after'), res['wall']))
        return True

    # ---------- state ----------
    def playhead(self, sel_start=None, sel_end=None):
        """播放指示器的采样点位置（AU 左下角显示的那个数的底值）。

        同一时刻内存里有多份候选结构：只有"活"的那份在跟着播放头走，其余是旧副本，
        所以这里对每个候选地址记住上次读到的值，谁在变就以谁为准（并粘住它）。
        暂停时没有任何一份在变，沿用上次确认的值；但用户此时点/拖选区时 AU 会把
        播放指示器停在选区起点（拖选的锚点），所以选区一变就把起点当新位置。
        """
        # 同一时刻内存里有多份记录：只有一份真在跟播放头，其余是旧副本（值停在
        # 上一次播放/跳转的位置上）。旧副本偶尔也会被 AU 写一下，所以不能"谁变了就以谁为准"，
        # 改看最近 0.5 秒谁变得最勤——真在播放的那份几十毫秒就变一次，旧副本基本不动。
        now = time.time()
        vals = {}
        first = None
        for addr in self.ph_addrs:
            try:
                pos = au_mem.read_qword(self.h, addr)
                dd = au_mem.read_qword(self.h, addr + au_mem.PH_DUR)
            except Exception:
                continue
            if pos is None or self.dur is None:
                continue
            # 剪过几刀之后 AU 会把播放头换成紧凑记录（位置在 +0、时长在 +8，见
            # au_mem._scan_ph_chunk 的布局 B）：这时 +0x58 读到的不是时长，换 +8 再试。
            tol = max(2, int(self.dur * 0.08))
            if dd is None or dd < 1000 or abs(int(dd) - int(self.dur)) > tol:
                dd2 = au_mem.read_qword(self.h, addr + 8)
                if dd2 is not None and abs(int(dd2) - int(self.dur)) <= tol:
                    dd = dd2
            if dd is None:
                continue
            # 播放头记录里的「文档时长」是 AU 上次写这条记录时的快照：暂停状态下
            # 剪一刀，所有记录都还留着剪辑前的时长。以前这里要求 ±2 采样精确相等，
            # 于是剪过之后一条候选都过不了 → vals 空 → pos=None、面板停止跟随，
            # 而且「一个候选都过不了」那条会每 3 秒触发一次全内存重扫（实测一直烧）。
            # 改成容忍 8% 的时长漂移：同一份文档的记录差得很小，别的文档残留的记录
            # （实测 dd=720000，只占当前时长的 4%）靠 viewB 过滤 + 这条 8% 挡住。
            if abs(int(dd) - int(self.dur)) > max(2, int(self.dur * 0.08)):
                continue
            # 当前文档的时长不可能比视图终点还短：dd 明显小于 viewB 的一定是别的文档
            # 留在进程里的旧副本（sync_dur 还没纠正到的那一小段时间也靠这条挡住）。
            if self.viewB and int(dd) < int(self.viewB * 0.98):
                continue
            if not (0 <= pos <= self.dur):
                continue
            prev = self.ph_vals.get(addr)
            self.ph_vals[addr] = pos
            vals[addr] = pos
            if first is None:
                first = pos
            if prev is not None and prev != pos:
                self.ph_hist.setdefault(addr, []).append(now)
        for a in list(self.ph_hist):
            h = [t for t in self.ph_hist[a] if now - t <= 0.5]
            if h:
                self.ph_hist[a] = h
            else:
                self.ph_hist.pop(a, None)
        score = lambda a: len(self.ph_hist.get(a, ()))  # noqa: E731
        def _near(a):
            # 只认「接着上次位置」的候选：裁剪/换文档后内存里会同时留着几份相距几秒的
            # 记录，跳着取会让 pos 在两个值之间来回蹦（实测一次 +3.5s、一次 -2.2s），
            # 面板的「在播放」判定要求相邻两帧差值在 15-500ms，于是一直判不出来。
            if self.ph_pos is None or a not in vals:
                return True
            return abs(int(vals[a]) - int(self.ph_pos)) <= 0.75 * (self.sr or 48000)

        if vals:
            if self.ph_best not in vals:
                self.ph_best = None
            live_all = [a for a in vals if score(a) > 0]
            live = [a for a in live_all if _near(a)]
            if not live:
                live = live_all          # 全都离得远：说明上次的位置才是错的，照旧重挑
            if self.ph_best is None:
                if live:
                    self.ph_best = max(live, key=score)
            else:
                cand = max(live or list(vals), key=score)
                # 旧副本偶尔动一下不算数：要比当前这份多出 3 次变化才换人
                if cand != self.ph_best and score(cand) >= score(self.ph_best) + 3:
                    self.ph_best = cand
            if self.ph_best is not None and score(self.ph_best) > 0:
                self.ph_pos = vals[self.ph_best]
                self.ph_t = self.ph_hist[self.ph_best][-1]
                self.ph_stale = 0.0
                self.ph_pinned = False
                self.ph_idle_since = 0.0
                self.ph_cool_until = 0.0
            elif not live_all:
                # 一份都不动：要么真暂停了，要么手里的地址已经作废（裁剪后 AU 把
                # 播放头结构搬走了，旧地址永远读回同一个值）。记下时间，让 scan()
                # 尽快重扫一遍地址 —— 不重扫的话要等 60 秒例行扫描，用户看到的就是
                # 「剪完/换文件后列表跟随失灵一分多钟」。
                # 只有在「刚剪过 / 刚换过文档」或「位置正钉在选区起点上」时才当成
                # 地址作废：平时暂停时本来就不动，无条件重扫会每几秒烧一次全内存扫描。
                if not self.ph_stale:
                    hot = bool(self.ph_dirty and (now - self.ph_dirty) < 30)
                    if self.ph_pinned:
                        if not self.ph_idle_since:
                            self.ph_idle_since = now
                        elif (now - self.ph_idle_since) > 2.0 and now > self.ph_cool_until                                 and (now - self.ph_scan_at) > 3.0:
                            hot = True
                    else:
                        self.ph_idle_since = 0.0
                    if hot:
                        self.ph_stale = now
                        log('播放头地址疑似作废（pinned=%d，%.0fs 没动）-> 重扫'
                            % (1 if self.ph_pinned else 0, now - (self.ph_idle_since or now)))
        # 一个候选都过不了「时长/视图」过滤：手里的地址还是上一个文档的（换文档后
        # AU 把播放头结构搬到别处了）。这时下面会把位置钉在选区起点上，看起来就是
        # 列表完全不跟随播放；必须尽快重扫地址，否则要等 60 秒的例行扫描。
        if not vals:
            if not self.ph_empty_since:
                self.ph_empty_since = now
            elif (now - self.ph_empty_since > 1.0 and (now - self.ph_scan_at) > 3.0
                  and now > self.ph_cool_until):
                # 冷却（重扫后地址没变 -> 8 秒）也要管住这条：否则「一个候选都过不了」
                # 会变成每 3 秒一次的全内存扫描，静置也一直烧 10% CPU。
                self.ph_stale = now
        else:
            self.ph_empty_since = 0.0

        if (sel_start is not None and (self.ph_sel_prev is None
                                       or self.ph_sel_prev != (sel_start, sel_end))
              and (now - self.ph_t) > 0.25
              and (self.ph_best is None or score(self.ph_best) == 0)):
            # 暂停中点/拖选区：AU 把播放指示器停在选区**起点**（拖选的锚点），
            # 那几份播放头结构此时不刷新，所以用起点当新位置。
            self.ph_pos = int(sel_start)
            self.ph_pinned = True
        if sel_start is not None or sel_end is not None:
            self.ph_sel_prev = (sel_start, sel_end)
        if self.ph_pos is not None:
            return int(self.ph_pos)
        return None if first is None else int(first)

    def state(self):
        self.sync_dur()
        st = {'t': now_ms(), 'selA': 0, 'selB': 0, 'viewA': 0, 'viewB': 0,
              'sr': self.sr, 'dur': self.dur, 'edit': self.edit_n, 'pos': None,
              'gen': self.gen}
        # 1) 第一优先：AU 状态栏那串时间（选区 3 格 + 视图 3 格）。
        #    这是 AU 自己在每次选区/视图变化后重画的文本，等于「AU 发给我们」：
        #    有选区时前两格是选区的开始/结束，没有选区时它们就是播放指示器。
        #    读取成本 0.44 ms/帧（地址缓存住；真失效才重扫，整份 0.7s、带 hint 只要 0.02s）。
        have_pool = False
        if self.pool:
            # peek = 只读缓存地址：这一帧（60Hz）读不到就先空着，重扫留给 scan()。
            # 别让「状态栏暂时显示占位符」把 4 秒的全内存扫拖进主循环（实测跑满单核 3 分钟）。
            ps = self.pool.peek(self.h, self.sr)
            if ps:
                have_pool = True
                st['selA'] = ps['selStart']
                st['selB'] = ps['selEnd']
                st['viewA'] = ps['viewStart']
                st['viewB'] = ps['viewEnd']
                self.viewA = st['viewA']
                self.viewB = st['viewB']
        # 2) 状态栏读不到（换文档/刚重启/池子还没定位）：退回内存记录链。
        #    这条链可能过期（暂停时播放头记录不刷新），只当兜底。
        if not have_pool and self.mir:
            base, stride = self.mir
            try:
                ms = au_mem.read_state(self.h, base, stride)
            except Exception:
                ms = None
            if ms and self.dur and (ms["viewEnd"] > self.dur * 1.001 or ms["selEnd"] > self.dur * 1.001):
                ms = None          # 这是别的文档的记录（长度对不上），丢掉并让下一轮重扫
            if ms:
                st['selA'] = ms['selStart']
                st['selB'] = ms['selEnd']
                st['viewA'] = ms['viewStart']
                st['viewB'] = ms['viewEnd']
                self.viewA = st['viewA']
                self.viewB = st['viewB']
            else:
                self.mir = None
        # 3) 状态栏给不出「有长度的选区」时，看可写的选区结构。
        #    它和状态栏不是一份数据：我们往内存里写选区（按选区裁剪走的就是这条路）
        #    时 AU 的状态栏要等它自己重画才更新，所以有长度就以它为准。
        if self.sel_addr:
            m = self.sel_of(self.sel_addr)
            if m is None:
                self.dead = max(self.dead, 1)
            elif m['len'] > 0 and st['selB'] <= st['selA']:
                st['selA'] = m['start']
                st['selB'] = m['start'] + m['len']
        st['pos'] = self.playhead(st['selA'], st['selB'])
        return st

    def run(self):
        log('start marks22')   # 6：时长以面板为准（sync_dur），修播放头被旧文档时长过滤掉
        # 发布节流：主循环自己按 PH_POLL 跑（扫描/时长/事件都靠它），但 state.txt 没必要 57 次/秒
        # 地写盘+rename —— 面板 40 ms 读一次，30 次/秒足够，稳稳省掉一半的写盘。
        PUB_GAP = 1.0 / 30.0
        next_pub = 0.0
        while True:
            if not self.attach():
                time.sleep(0.5)
                continue
            self.check_recal()
            self.check_cmd()
            self.maybe_switch_doc()
            if self.pending_scan and time.time() >= self.pending_scan:
                self.pending_scan = 0.0
                self.scan()
            st = self.state()
            self.last_st = st
            # 时长轮询：每轮都读一遍文档单元格（几次 ReadProcessMemory），60 次/秒
            # 纯属浪费 —— 人耳/眼睛分辨不出 80 ms 的差别，降到约 12 次/秒。
            nowp0 = time.time()
            if nowp0 - self.poll_dur_at >= POLL_DUR_GAP:
                self.poll_dur_at = nowp0
                if self.poll_dur():
                    st = self.state()
            if st['selB'] > st['selA']:
                self.last_sel = (st['selA'], st['selB'])
            if self.ph_stale and (time.time() - self.ph_scan_at) > 3.0:
                self.scan()          # 播放头地址作废（换文档最常见）：立刻重扫，不等例行扫描
            if self.dead and self.dead < 100:
                self.dead -= 1
                if self.dead == 0:
                    self.scan()          # 编辑后/读取失效后重扫
            elif time.time() - self.last_scan > RESCAN_EVERY:
                self.scan()
            nowp = time.time()
            if nowp >= next_pub:
                next_pub = nowp + PUB_GAP
                tmp = LIVE + '.tmp'
                try:
                    with open(tmp, 'w', encoding='utf-8') as f:
                        json.dump(st, f)
                    os.replace(tmp, LIVE)
                except OSError:
                    pass
            time.sleep(PH_POLL)


# 注：不再抓「历史记录」面板的像素（开发期用过的 hist_watch.py 已删）。
# 面板按 AU 标记指纹（probe.jsx 的 _auMarkerSig）判断历史有没有动过时间轴，
# 不依赖窗口可见性，被遮挡、被最小化都照样能同步。


if __name__ == '__main__':
    # 单实例：面板可能被重载多次，别让多个服务抢着写同一个 state.txt
    k32.CreateMutexW(None, False, "AUSubLiveState_v1")
    if k32.GetLastError() == 183:
        print("already running", flush=True)
        sys.exit(43)
    Live().run()