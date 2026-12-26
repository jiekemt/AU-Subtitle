# -*- coding: utf-8 -*-
"""Snap sentence head/tail timestamps onto the audio/silence boundary.

The ASR word timestamps are usually a few frames off: a sentence may start
after the first syllable (missing audio) or end inside trailing silence.
This module looks at a +/-0.45 s window around each boundary and moves it to
the nearest energy edge (speech <-> silence), then enforces the panel rules:

* sentences never overlap each other;
* a sentence may not run into silence it does not own (it is clamped by the
  neighbouring sentences, which act as hard limits).

Breaths are NOT touched here; the panel clips them against the snapped
sentences afterwards (a sentence may push them out, never the other way).

Usage (from transcribe.py):
    from snap import snap_sentences
    snap_sentences(sentences, wav_path)
"""
import wave

import numpy as np

HOP = 0.01          # 10 ms frames
WIN = 0.025         # 25 ms window
PREROLL = 0.02      # keep a little audio before the detected onset
POSTROLL = 0.03     # keep a little audio after the detected offset
MIN_DUR = 0.05
MIN_SHIFT = 0.005   # below this it is noise, do not bother
HOLE = 0.10         # a dip shorter than this is not a boundary...
HOLE_DEPTH = 8.0    # ...if it is also shallower than this (dB below threshold)
BLIP = 0.15         # and the audio after it is just a blip (syllable), not a sentence


def _fmt_tag(path):
    """1 = PCM, 3 = IEEE float; only the 'fmt ' chunk matters here."""
    try:
        with open(str(path), "rb") as fh:
            raw = fh.read(4096)
    except OSError:
        return 1
    i = 12
    while i + 8 <= len(raw):
        cid = raw[i:i + 4]
        size = int.from_bytes(raw[i + 4:i + 8], "little")
        if cid == b"fmt " and size >= 2:
            return int.from_bytes(raw[i + 8:i + 10], "little")
        i += 8 + size + (size & 1)
    return 1


def read_wav(path):
    tag = _fmt_tag(path)
    with wave.open(str(path), "rb") as w:
        sr, ch, sw, n = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()
        raw = w.readframes(n)
    if sw == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v & 0x800000, v - 0x1000000, v)
        d = (v / float(1 << 23)).astype(np.float32)
    elif sw == 2:
        d = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif sw == 4 and tag == 3:
        d = np.frombuffer(raw, dtype="<f4").astype(np.float32)
    elif sw == 4:
        d = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        d = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    if ch > 1:
        d = d.reshape(-1, ch).mean(axis=1)
    return d, sr


def envelope(path, hop=HOP, win=WIN):
    """Per-frame RMS level in dBFS (10 ms hop, 25 ms window)."""
    d, sr = read_wav(path)
    total = len(d) / float(sr)
    n_h, n_w = max(1, int(hop * sr)), max(1, int(win * sr))
    if len(d) < n_w:
        return np.array([-120.0], dtype=np.float32), hop, total
    cs = np.concatenate(([0.0], np.cumsum(d.astype(np.float64) ** 2)))
    starts = np.arange(0, len(d) - n_w + 1, n_h)
    energy = (cs[starts + n_w] - cs[starts]) / float(n_w)
    db = (10.0 * np.log10(energy + 1e-18)).astype(np.float32)
    return db, hop, total


# 用户设置里的「默认音频底噪」dBFS 换算成吸附用的静音阈值：阈值 = 底噪 + 这个偏移。
# 10 dB 是原来自动估算时的等效值（自适应结果几乎总被夹到 -38，也就是底噪 -48 时 +10）。
NOISE_TO_SNAP = 10.0


def pick_threshold(db, noise_floor=None):
    """Speech/silence split: a bit above the noise floor, never too high.

    给了 noise_floor（面板设置「默认音频底噪」，dBFS）就按它算：
    静音阈值 = 底噪 + NOISE_TO_SNAP，用户由此定义什么声音算静音；
    没给才按这段音频自己的能量分布估（10 分位 + 12 dB，夹在 -55..-38）。
    """
    if noise_floor is not None:
        try:
            nf = float(noise_floor)
        except (TypeError, ValueError):
            nf = None
        if nf is not None and nf == nf and nf < 0:
            return min(max(nf + NOISE_TO_SNAP, -80.0), -20.0)
    floor = float(np.percentile(db, 10))
    return min(max(floor + 12.0, -55.0), -38.0)


def speech_mask(db, thr, bridge=2):
    m = db >= thr
    for _ in range(bridge):
        if len(m) < 3:
            break
        holes = (~m[1:-1]) & m[:-2] & m[2:]
        m[1:-1] |= holes
    return m


def _runs(mask, hop):
    """[(start_sec, end_sec)] of every True run in the speech mask."""
    out = []
    i, n = 0, len(mask)
    while i < n:
        if mask[i]:
            j = i
            while j < n and mask[j]:
                j += 1
            out.append((i * hop, j * hop))
            i = j
        else:
            i += 1
    return out


def _run_at(runs, t):
    for a, b in runs:
        if a <= t <= b:
            return (a, b)
    return None


def _nearest_run(runs, t, window):
    best, best_d = None, None
    for a, b in runs:
        d = 0.0 if a <= t <= b else min(abs(a - t), abs(b - t))
        if d <= window and (best_d is None or d < best_d):
            best, best_d = (a, b), d
    return best


def _bridge(db, thr, runs, run, forward, cap):
    """Extend a speech run across short shallow dips that only separate syllables.

    A dip is bridged when it is short (<= HOLE), shallow (depth < HOLE_DEPTH) and
    what follows is a blip, not another sentence (<= BLIP seconds). Extends at
    most cap seconds in total, so a boundary can never jump onto a neighbour.
    """
    if run is None:
        return None
    a, b = run
    idx = runs.index(run)
    moved = 0.0
    while moved < cap:
        if forward:
            j = idx + 1
            if j >= len(runs):
                break
            gap_a, gap_b = b, runs[j][0]
            blip = runs[j][1] - runs[j][0]
            if gap_b - gap_a > HOLE:
                break
            i0, i1 = int(round(gap_a / HOP)), int(round(gap_b / HOP))
            seg = db[max(0, i0):max(0, i1)]
            if len(seg) == 0 or (thr - float(np.min(seg))) >= HOLE_DEPTH:
                break
            if blip > BLIP:
                break
            if (runs[j][1] - b) + moved > cap:
                break
            moved += runs[j][1] - b
            b = runs[j][1]
            idx = j
        else:
            j = idx - 1
            if j < 0:
                break
            gap_a, gap_b = runs[j][1], a
            blip = runs[j][1] - runs[j][0]
            if gap_b - gap_a > HOLE:
                break
            i0, i1 = int(round(gap_a / HOP)), int(round(gap_b / HOP))
            seg = db[max(0, i0):max(0, i1)]
            if len(seg) == 0 or (thr - float(np.min(seg))) >= HOLE_DEPTH:
                break
            if blip > BLIP:
                break
            if (a - runs[j][0]) + moved > cap:
                break
            moved += a - runs[j][0]
            a = runs[j][0]
            idx = j
    return (a, b)


def snap_sentences(sentences, wav_path, window=0.45, thr=None, log=print, noise_floor=None):
    """Move each sentence's head/tail onto the speech<->silence boundary.

    A sentence's own speech is located by anchoring 0.12 s inside its current
    boundaries, so a boundary can never jump onto the neighbouring sentence:
    only the run that contains the sentence itself is considered.
    """
    if not sentences:
        return sentences
    try:
        db, hop, total = envelope(wav_path)
    except Exception as exc:  # noqa: BLE001
        log(f"[!] 时间戳吸附失败（{exc}），保持原时间戳")
        return sentences
    from_noise = False
    explicit = thr is not None and thr == thr
    if explicit:
        # 面板给的绝对值也夹到工作区间：dB >= thr 算有声，
        # thr 高到 -10 会把整段都判成静音，吸附就没边界可找了。
        _t = float(thr)
        _c = min(max(_t, -80.0), -20.0)
        if abs(_c - _t) >= 0.5:
            log("[!] 吸附交界阈值 %.0f dB 超出可用范围，按 %.0f dB 计算" % (_t, _c))
        thr = _c
    else:
        thr = pick_threshold(db, noise_floor)
        from_noise = bool(noise_floor is not None and float(noise_floor) < 0)
    runs = _runs(speech_mask(db, thr), hop)
    if not runs:
        log("[!] 没找到语音段，跳过时间戳吸附")
        return sentences

    moved = 0
    total_shift = 0.0
    work = []
    for i, s in enumerate(sentences):
        a, b = float(s["start"]), float(s["end"])
        na, nb = a, b
        guard = min(0.12, max(0.02, (b - a) / 3.0))
        ra = _run_at(runs, a + guard) or _nearest_run(runs, a + guard, window)
        rb = _run_at(runs, b - guard) or _nearest_run(runs, b - guard, window)
        if ra is not None:
            ra = _bridge(db, thr, runs, ra, False, window)
            na = max(0.0, ra[0] - PREROLL)
            # 边界太远说明这个窗口里根本没有"这句话的开头"，保持不动，
            # 而不是硬拉到窗口边上（那只是个人为的位置，不是交界）
            if na < a - window or na > a + window:
                na = a
        if rb is not None:
            rb = _bridge(db, thr, runs, rb, True, window)
            nb = min(total, rb[1] + POSTROLL)
            if nb < b - window or nb > b + window:
                nb = b
        # 规则一的前半：一句话的边界不能伸进邻居原来的地盘。
        # 连读的几句本来就在同一段语音里，锚点找不到"自己的"边界，
        # 这时宁可不吸附，也不要吃掉下一句的开头。
        if i > 0:
            na = max(na, float(sentences[i - 1]["end"]) + 0.005)
        if i < len(sentences) - 1:
            nb = min(nb, float(sentences[i + 1]["start"]) - 0.005)
        if na >= nb - MIN_DUR:
            na, nb = a, b
        if abs(na - a) >= MIN_SHIFT or abs(nb - b) >= MIN_SHIFT:
            moved += 1
            total_shift += abs(na - a) + abs(nb - b)
        work.append([s, na, nb, a, b])

    # 规则一：句子之间不能叠加。
    # 两句交界处没有静音可吸附（语音是连着的）时，在交界两侧各留 5 ms，
    # 既保证不重叠，也让两句话的边界点不重合。
    for i in range(len(work) - 1):
        cur, nxt = work[i], work[i + 1]
        if nxt[1] <= cur[2] + 0.001:
            g = (nxt[1] + cur[2]) / 2.0
            cur[2] = g - 0.005
            nxt[1] = g + 0.005
            if cur[2] <= cur[1] + MIN_DUR:
                cur[1], cur[2] = cur[3], cur[4]
            if nxt[2] <= nxt[1] + MIN_DUR:
                nxt[1], nxt[2] = nxt[3], nxt[4]

    for item in work:
        item[0]["start"] = round(item[1], 3)
        item[0]["end"] = round(item[2], 3)

    if explicit:
        src = "面板「音频」"
    elif from_noise:
        src = ("底噪 %.0f dB + %.0f" % (float(noise_floor), NOISE_TO_SNAP))
    else:
        src = "自动估算"
    if moved:
        log(f"时间戳吸附静音边界：{moved}/{len(sentences)} 句，累计移动 {total_shift:.2f}s（阈值 {thr:.1f} dB，{src}）")
    else:
        log(f"时间戳吸附静音边界：全部已对齐，无需移动（阈值 {thr:.1f} dB，{src}）")
    return sentences
