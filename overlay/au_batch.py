# -*- coding: utf-8 -*-
"""au_batch.py - 在 AU 进程内直接调 WaveDocument::MultiDelete，一次删掉任意多个区间。

原理（逆向自 AuApplication.dll + dvaaudiotoolkit.dll，详见 内存参数说明_批量删除.md）：
  WaveDocument::MultiDelete(desc, SilenceParam*, IntrusivePtr, start, end)
  - 区间来自 param+0x20 指向的「外层数组」：每个元素是 24 字节的内层 vector{begin,end,cap}，
    内层元素是 16 字节 {int64 start; int32 len; int32 pad}（采样点）。
  - param[0x4d]=0 → 整段删除（不做「缩短静音」的 100ms 修剪）；param[0x48] 是修剪毫秒。
  - 内部走 ExecuteAction → MultiAction：**整批 = 一次撤销**。
  - start/end 传 (0, 文档长度)；end 传 -1 会退化成「选区长度」→ 空选区时什么都不做。

实现要点：
  - 不依赖编译器/keystone：机器码是预汇编好的模板（301 字节），运行时只 patch 立即数。
  - 只在目标进程里 VirtualAllocEx 一块内存放 param/区间/字符串/机器码，跑完 VirtualFreeEx 释放，
    不碰 AU 自己的堆数据（改堆会被 AU 复用/崩溃）。
"""
import ctypes, os, struct, time
from ctypes import wintypes as wt

k32 = ctypes.WinDLL('kernel32', use_last_error=True)

TH32CS_SNAPPROCESS = 0x2
TH32CS_SNAPMODULE = 0x8
TH32CS_SNAPMODULE32 = 0x10
PROCESS_ALL = 0x1F0FFF
MEM_COMMIT_RESERVE = 0x3000
PAGE_RWX = 0x40
PAGE_RW = 0x04
MEM_RELEASE = 0x8000

k32.OpenProcess.restype = wt.HANDLE
k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
k32.VirtualAllocEx.restype = ctypes.c_void_p
k32.VirtualAllocEx.argtypes = [wt.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wt.DWORD, wt.DWORD]
k32.VirtualFreeEx.restype = wt.BOOL
k32.VirtualFreeEx.argtypes = [wt.HANDLE, ctypes.c_void_p, ctypes.c_size_t, wt.DWORD]
k32.WriteProcessMemory.restype = wt.BOOL
k32.WriteProcessMemory.argtypes = [wt.HANDLE, ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
k32.ReadProcessMemory.restype = wt.BOOL
k32.ReadProcessMemory.argtypes = [wt.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
k32.CreateRemoteThread.restype = wt.HANDLE
k32.CreateRemoteThread.argtypes = [wt.HANDLE, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD)]
k32.CreateToolhelp32Snapshot.restype = wt.HANDLE
k32.CreateToolhelp32Snapshot.argtypes = [wt.DWORD, wt.DWORD]
k32.WaitForSingleObject.restype = wt.DWORD
k32.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
k32.GetExitCodeThread.restype = wt.BOOL
k32.GetExitCodeThread.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
k32.CloseHandle.restype = wt.BOOL
k32.CloseHandle.argtypes = [wt.HANDLE]

AU_EXE = 'Adobe Audition.exe'

# ---- 预汇编的机器码模板（keystone 一次生成，哨兵立即数在运行时被替换）----
CODE_TEMPLATE = bytes.fromhex(
    '53564883ec4848bb111111111111111148be222222222222222248b833333333'
    '3333333348c7000a00000048b91111111111111111488b01ff90b801000048b9'
    '33333333333333334889410848b8333333333333333348c7000b00000048b944'
    '4444444444444448ba555555555555555549c7c0eeffc00048b8666666666666'
    '6666ffd048b8333333333333333348c7000c0000004889d948ba444444444444'
    '44444989f049b9888888888888888848c74424200000000048c7442428dec0ad'
    '0b48b87777777777777777ffd048b8333333333333333348c7000d00000048b9'
    '444444444444444448b89999999999999999ffd048b91111111111111111488b'
    '01ff90b801000048b933333333333333334889411048b8333333333333333348'
    'c7000e0000004883c4485e5bc3'
)
# 哨兵值 → 字节偏移（8 字节立即数）
SENT = {
    'doc':   (0x1111111111111111, [0x8, 0x2d, 0xf6]),
    'param': (0x2222222222222222, [0x12]),
    'step':  (0x3333333333333333, [0x1c, 0x40, 0x4e, 0x86, 0xcf, 0x109, 0x117]),
    'str':   (0x4444444444444444, [0x5f, 0x9a, 0xe0]),
    'chr':   (0x5555555555555555, [0x69]),
    'ctor':  (0x6666666666666666, [0x7a]),
    'multi': (0x7777777777777777, [0xc3]),
    'intr':  (0x8888888888888888, [0xa7]),
    'dtor':  (0x9999999999999999, [0xea]),
}
SENT_END = (0x0BADC0DE, [0xbd])       # 4 字节：文档长度（MultiDelete 的 end 参数）
SENT_DLEN = (0x0C0FFEE, [0x74])       # 4 字节：描述串长度

DESC = b'AU.Subtitle batch delete'

# 导出符号（mangled）
SYM_DOCMGR = '?Get@DocumentManager@app@@SAAEAV12@XZ'
SYM_GETDOC = ('?GetActiveDocument@DocumentManager@app@@QEBA?AV?$IntrusivePtr@VDocument@app@@@'
              'RefCountedInterface@utility@dvacore@@XZ')
SYM_MULTI = ('?MultiDelete@WaveDocument@app@@QEAAXAEBV?$basic_string@EU?$char_traits@E@std@@'
             'U?$STLAllocator@E@allocator@dvacore@@@std@@PEBUSilenceParam@nosilence@dvaaudiotoolkit@@'
             'V?$IntrusivePtr@VRefCountedObject@utility@dvacore@@@RefCountedInterface@utility@dvacore@@_J3@Z')
SYM_SCTOR = ('??0?$basic_string@EU?$char_traits@E@std@@U?$STLAllocator@E@allocator@dvacore@@@std@@'
             'QEAA@QEBE_K@Z')
SYM_SDTOR = ('??1?$basic_string@EU?$char_traits@E@std@@U?$STLAllocator@E@allocator@dvacore@@@std@@QEAA@XZ')


# ---------------- 进程/内存 ----------------
def find_pid(name=AU_EXE):
    class PE32(ctypes.Structure):
        _fields_ = [('dwSize', wt.DWORD), ('cntUsage', wt.DWORD), ('th32ProcessID', wt.DWORD),
                    ('th32DefaultHeapID', ctypes.POINTER(ctypes.c_ulong)), ('th32ModuleID', wt.DWORD),
                    ('cntThreads', wt.DWORD), ('th32ParentProcessID', wt.DWORD),
                    ('pcPriClassBase', ctypes.c_long), ('dwFlags', wt.DWORD),
                    ('szExeFile', ctypes.c_char * 260)]
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or int(snap) == -1:
        return None
    pe = PE32()
    pe.dwSize = ctypes.sizeof(PE32)
    found = None
    ok = k32.Process32First(snap, ctypes.byref(pe))
    while ok:
        exe = pe.szExeFile.decode('mbcs', 'replace')
        if exe.lower() == name.lower():
            found = pe.th32ProcessID
            break
        ok = k32.Process32Next(snap, ctypes.byref(pe))
    k32.CloseHandle(snap)
    return found


def open_proc(pid):
    h = k32.OpenProcess(PROCESS_ALL, False, pid)
    if not h:
        raise OSError('OpenProcess failed %d' % ctypes.get_last_error())
    return h


def modules(pid):
    class ME32(ctypes.Structure):
        _fields_ = [('dwSize', wt.DWORD), ('th32ModuleID', wt.DWORD), ('th32ProcessID', wt.DWORD),
                    ('GlblcntUsage', wt.DWORD), ('ProccntUsage', wt.DWORD),
                    ('modBaseAddr', ctypes.c_void_p), ('modBaseSize', wt.DWORD),
                    ('hModule', ctypes.c_void_p), ('szModule', ctypes.c_char * 256),
                    ('szExePath', ctypes.c_char * 260)]
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid)
    out = {}
    if not snap or int(snap) == -1:
        return out
    me = ME32()
    me.dwSize = ctypes.sizeof(ME32)
    ok = k32.Module32First(snap, ctypes.byref(me))
    while ok:
        out[me.szModule.decode('mbcs', 'replace')] = (me.modBaseAddr or 0, me.modBaseSize,
                                                      me.szExePath.decode('mbcs', 'replace'))
        ok = k32.Module32Next(snap, ctypes.byref(me))
    k32.CloseHandle(snap)
    return out


def read_mem(h, addr, size):
    buf = ctypes.create_string_buffer(size)
    n = ctypes.c_size_t(0)
    if not k32.ReadProcessMemory(h, ctypes.c_void_p(addr), buf, size, ctypes.byref(n)):
        raise OSError('ReadProcessMemory %x failed %d' % (addr, ctypes.get_last_error()))
    return buf.raw[:n.value]


def write_mem(h, addr, data):
    n = ctypes.c_size_t(0)
    if not k32.WriteProcessMemory(h, ctypes.c_void_p(addr), data, len(data), ctypes.byref(n)):
        raise OSError('WriteProcessMemory %x failed %d' % (addr, ctypes.get_last_error()))
    return n.value


def alloc(h, size, prot=PAGE_RWX):
    p = k32.VirtualAllocEx(h, None, size, MEM_COMMIT_RESERVE, prot)
    if not p:
        raise OSError('VirtualAllocEx failed %d' % ctypes.get_last_error())
    return int(p)


def free(h, p):
    try:
        k32.VirtualFreeEx(h, ctypes.c_void_p(p), 0, MEM_RELEASE)
    except Exception:
        pass


def run_thread(h, code, timeout=20000):
    p = alloc(h, len(code) + 16)
    try:
        write_mem(h, p, code)
        tid = wt.DWORD()
        th = k32.CreateRemoteThread(h, None, 0, ctypes.c_void_p(p), None, 0, ctypes.byref(tid))
        th = int(th) if th else 0
        if not th:
            raise OSError('CreateRemoteThread failed %d' % ctypes.get_last_error())
        t0 = time.time()
        k32.WaitForSingleObject(th, timeout)
        code_ = wt.DWORD()
        k32.GetExitCodeThread(th, ctypes.byref(code_))
        k32.CloseHandle(th)
        return code_.value, int((time.time() - t0) * 1000)
    finally:
        free(h, p)


# ---------------- PE 导出（从磁盘上的 dll 读，不走网络） ----------------
_exp_cache = {}


def pe_exports(path):
    if path in _exp_cache:
        return _exp_cache[path]
    d = open(path, 'rb').read()
    e = struct.unpack_from('<I', d, 0x3c)[0]
    coff = e + 4
    nsec = struct.unpack_from('<H', d, coff + 2)[0]
    optsz = struct.unpack_from('<H', d, coff + 16)[0]
    opt = coff + 20
    magic = struct.unpack_from('<H', d, opt)[0]
    ddoff = opt + (112 if magic == 0x20b else 96)
    exp_rva, exp_sz = struct.unpack_from('<II', d, ddoff)
    secs = []
    so = opt + optsz
    for i in range(nsec):
        b = so + i * 40
        vsz, va, rsz, ra = struct.unpack_from('<IIII', d, b + 8)
        secs.append((va, vsz, ra, rsz))

    def r2o(rva):
        for va, vsz, ra, rsz in secs:
            if va <= rva < va + max(vsz, rsz):
                return ra + (rva - va)
        return None

    out = {}
    o = r2o(exp_rva)
    if o:
        nfunc = struct.unpack_from('<I', d, o + 20)[0]
        funcs = struct.unpack_from('<I', d, o + 28)[0]
        nnames = struct.unpack_from('<I', d, o + 24)[0]
        names = struct.unpack_from('<I', d, o + 32)[0]
        ords = struct.unpack_from('<I', d, o + 36)[0]
        fo, no, oo = r2o(funcs), r2o(names), r2o(ords)
        for i in range(nnames):
            nr = struct.unpack_from('<I', d, no + i * 4)[0]
            ordi = struct.unpack_from('<H', d, oo + i * 2)[0]
            rr = struct.unpack_from('<I', d, fo + ordi * 4)[0]
            p2 = r2o(nr)
            end = d.index(b'\0', p2)
            out[d[p2:end].decode('latin1')] = rr
    _exp_cache[path] = out
    return out


# ---------------- 对外 ----------------
class BatchDeleter:
    """一次删多段。用法：
        bd = BatchDeleter()
        r = bd.delete([(start_samples, len_samples), ...], doclen)
    """

    def __init__(self, log=None):
        self.log = log or (lambda m: None)
        self.pid = None
        self.h = None
        self.au_dir = None
        self.base = {}

    def attach(self):
        pid = find_pid()
        if not pid:
            self.close()
            return False
        if self.h and pid == self.pid:
            return True
        self.close()
        self.pid = pid
        self.h = open_proc(pid)
        mods = modules(pid)
        self.base = mods
        for name, (b, sz, path) in mods.items():
            if name.lower() == 'adobe audition.exe':
                self.au_dir = os.path.dirname(path)
        if not self.au_dir:
            # 不再回退到写死的安装路径：找不到就如实失败，由调用方报 no_au
            self.log('找不到 Audition 安装目录（进程模块里没有 Adobe Audition.exe）')
            self.close()
            return False
        return True

    def close(self):
        if self.h:
            try:
                k32.CloseHandle(self.h)
            except Exception:
                pass
        self.h = None
        self.pid = None

    def addr(self, dll, sym):
        ent = self.base.get(dll)
        if not ent:
            raise OSError('module %s not found' % dll)
        rva = pe_exports(os.path.join(self.au_dir, dll))[sym]
        return ent[0] + rva

    def active_doc(self):
        """返回活动 WaveDocument*（没有文档时 0）"""
        sc = alloc(self.h, 0x20)
        try:
            write_mem(self.h, sc, b'\0' * 0x20)
            dm_get = self.addr('AuApplication.dll', SYM_DOCMGR)
            get_doc = self.addr('AuApplication.dll', SYM_GETDOC)
            code = bytearray()
            code += b'\x48\x83\xEC\x38'                       # sub rsp, 0x38
            code += b'\x48\xBB' + struct.pack('<Q', sc)        # mov rbx, sc
            code += b'\x48\xB8' + struct.pack('<Q', dm_get)    # mov rax, dm_get
            code += b'\xFF\xD0'                                # call rax
            code += b'\x48\x89\xC1'                            # mov rcx, rax
            code += b'\x48\x8D\x54\x24\x20'                    # lea rdx, [rsp+0x20]
            code += b'\x48\xB8' + struct.pack('<Q', get_doc)   # mov rax, get_doc
            code += b'\xFF\xD0'                                # call rax
            code += b'\x48\x8B\x44\x24\x20'                    # mov rax, [rsp+0x20]
            code += b'\x48\x89\x03'                            # mov [rbx], rax
            code += b'\x48\x83\xC4\x38'                        # add rsp, 0x38
            code += b'\xC3'                                    # ret
            run_thread(self.h, bytes(code))
            return struct.unpack('<Q', read_mem(self.h, sc, 8))[0]
        finally:
            free(self.h, sc)

    def delete(self, ranges, doclen, sr=48000):
        """ranges: [(start_samples, len_samples)]；doclen: 文档总采样点数。返回 dict。"""
        t0 = time.time()
        doclen = int(doclen)
        pairs = sorted((int(a), int(b)) for a, b in ranges)
        ranges = []
        for a, b in pairs:
            if b < 24 or a >= doclen:
                continue                       # 空区间 / 起点越界：直接丢
            if a + b > doclen:
                b = doclen - a                 # 越界的尾巴夹到文档末尾
            if b < 24:
                continue
            if ranges and a <= ranges[-1][0] + ranges[-1][1]:
                prev_a, prev_l = ranges[-1]    # 重叠/相邻合并，否则从后往前删会错位
                end = max(prev_a + prev_l, a + b)
                ranges[-1] = (prev_a, end - prev_a)
            else:
                ranges.append((a, b))
        if not ranges:
            return {'ok': False, 'err': 'no_range'}
        doc = self.active_doc()
        if not doc:
            return {'ok': False, 'err': 'no_doc'}
        n = len(ranges)
        total = sum(b for a, b in ranges)
        param = alloc(self.h, 0x60)
        arr1 = alloc(self.h, 0x40)
        arr2 = alloc(self.h, n * 16)
        outer = alloc(self.h, 0x20)
        strb = alloc(self.h, 0x40)
        chr_ = alloc(self.h, 0x40)
        intr = alloc(self.h, 0x20)
        step = alloc(self.h, 0x40)
        try:
            p = bytearray(0x60)
            struct.pack_into('<f', p, 0x00, float(sr))
            struct.pack_into('<i', p, 0x04, 1)
            struct.pack_into('<Q', p, 0x08, arr1)
            struct.pack_into('<Q', p, 0x10, arr1 + 24)
            struct.pack_into('<Q', p, 0x18, arr1 + 24)
            struct.pack_into('<Q', p, 0x20, outer)
            struct.pack_into('<Q', p, 0x28, outer + 24)
            struct.pack_into('<Q', p, 0x30, outer + 24)
            struct.pack_into('<f', p, 0x38, -48.0)
            struct.pack_into('<f', p, 0x3c, 120.0)
            struct.pack_into('<f', p, 0x40, -40.0)
            struct.pack_into('<f', p, 0x44, 25.0)
            struct.pack_into('<f', p, 0x48, 0.0)     # 修剪毫秒 = 0
            p[0x4c] = 0
            p[0x4d] = 0                               # 0 → 整段删除
            write_mem(self.h, param, bytes(p))
            write_mem(self.h, arr1, b'\0' * 24)
            arr = bytearray(n * 16)
            for i, (s, l) in enumerate(ranges):
                struct.pack_into('<Qi', arr, i * 16, s, l)
            write_mem(self.h, arr2, bytes(arr))
            write_mem(self.h, outer, struct.pack('<QQQ', arr2, arr2 + n * 16, arr2 + n * 16))
            write_mem(self.h, strb, b'\0' * 0x40)
            write_mem(self.h, chr_, DESC + b'\0')
            write_mem(self.h, intr, b'\0' * 0x20)
            write_mem(self.h, step, b'\0' * 0x40)

            code = bytearray(CODE_TEMPLATE)
            vals = {
                'doc': doc,
                'param': param,
                'step': step,
                'str': strb,
                'chr': chr_,
                'ctor': self.addr('dvacore.dll', SYM_SCTOR),
                'multi': self.addr('AuApplication.dll', SYM_MULTI),
                'intr': intr,
                'dtor': self.addr('dvacore.dll', SYM_SDTOR),
            }
            for k, (sent, offs) in SENT.items():
                b = struct.pack('<Q', vals[k])
                for o in offs:
                    code[o:o + 8] = b
            for o in SENT_END[1]:
                code[o:o + 4] = struct.pack('<I', doclen & 0xFFFFFFFF)
            for o in SENT_DLEN[1]:
                code[o:o + 4] = struct.pack('<I', len(DESC))
            ec, el = run_thread(self.h, bytes(code), timeout=60000)
            sv = struct.unpack('<QQQ', read_mem(self.h, step, 0x18))
                # 故意不 VirtualFreeEx：AU 的 MultipleDeleteAction 会把 param/数组的内存
                # 记进撤销/重做记录，释放后再编辑就踩空崩进程（实测打死过两次 AU）。
                # 每次几百字节，泄漏可忽略。
        finally:
            pass
        steps = [x for x in sv]
        ok = steps[0] == 14
        return {'ok': ok, 'ranges': n, 'total': total, 'steps': steps,
                'exit': ec, 'thread_ms': el, 'ms': int((time.time() - t0) * 1000)}


# ---------------- 命令行（面板在没有常驻服务时一次性调用） ----------------
def _parse_ranges(text):
    """'a:b,c:d'（秒）→ [(起采样, 长度采样)]"""
    pairs = []
    for part in str(text or "").split(','):
        part = part.strip()
        if not part:
            continue
        try:
            x, y = part.split(':')
            a, b = float(x), float(y)
        except ValueError:
            continue
        if b < a:
            a, b = b, a
        if b - a < 0.004:
            continue
        pairs.append((a, b))
    return pairs


if __name__ == '__main__':
    import argparse
    import json as _json
    ap = argparse.ArgumentParser()
    ap.add_argument('--ranges', default='', help='"a:b,c:d"（秒）')
    ap.add_argument('--dur', type=float, default=0.0, help='文档总时长（秒）')
    ap.add_argument('--sr', type=float, default=48000.0)
    ap.add_argument('--doclen', type=int, default=0, help='文档总采样点（优先于 --dur）')
    a = ap.parse_args()
    sr = a.sr or 48000.0
    pairs = _parse_ranges(a.ranges)
    doclen = int(a.doclen or 0)
    if not doclen:
        doclen = int(round((a.dur or 0) * sr))
    out = {'ok': False, 'err': '', 'applied': [], 'sr': sr, 'mode': 'batch'}
    if not pairs:
        out['err'] = 'no_range'
        print(_json.dumps(out, ensure_ascii=False))
        raise SystemExit(0)
    if doclen <= 0:
        out['err'] = 'no_dur'
        print(_json.dumps(out, ensure_ascii=False))
        raise SystemExit(0)
    bd = BatchDeleter()
    try:
        if not bd.attach():
            out['err'] = 'no_au'
            print(_json.dumps(out, ensure_ascii=False))
            raise SystemExit(0)
        r = bd.delete([(int(round(x * sr)), int(round((y - x) * sr))) for x, y in pairs], doclen, sr=sr)
        out.update(r)
        out['mode'] = 'batch'
        if r.get('ok'):
            # 删除是按「从后往前」做的，applied 用原始秒区间即可
            out['applied'] = [[x, y] for x, y in pairs]
    except Exception as e:
        out['err'] = 'batch_error'
        out['msg'] = str(e)
    finally:
        try:
            bd.close()
        except Exception:
            pass
    print(_json.dumps(out, ensure_ascii=False))
