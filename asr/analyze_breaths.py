# -*- coding: utf-8 -*-
"""Find breath ("气口") candidates in a recording.

Calibrated on the user's hand labels (`out/user_breaths.json`, 27 breaths in
`未命名 1.wav`): energy in [-54, -34] dB, spectral centroid >= 1000 Hz,
ZCR >= 0.06, lasting 0.12-1.00 s.  Speech is <= -25 dB with centroid around
200 Hz, a pure pause is below -50 dB, so this band separates the three reliably.

1.2.0 起这里只找气口：silence "gap"（间隙）不再由插件检测，交给 Audition
自己的诊断面板处理。

Output JSON: {"duration": .., "breath": n,
              "items": [{start,end,dur,kind,centroid,zcr,mean_db}]}

Usage:
  python analyze_breaths.py --in a.wav --out breaths.json
"""
import argparse
import json
import wave

import numpy as np


def read_wav(path):
    with wave.open(path, "rb") as w:
        nch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if sw == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v & 0x800000, v - 0x1000000, v)
        d = (v / float(1 << 23)).astype(np.float32)
    elif sw == 2:
        d = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif sw == 4:
        d = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    else:
        raise SystemExit("unsupported sample width %d" % sw)
    if nch > 1:
        d = d.reshape(-1, nch).mean(axis=1)
    return d, sr


def frame_features(d, sr, win=0.025, hop=0.01):
    n, m = int(round(win * sr)), int(round(hop * sr))
    count = max(0, (len(d) - n) // m + 1)
    db = np.empty(count)
    zcr = np.empty(count)
    cen = np.empty(count)
    window = np.hanning(n)
    freqs = np.fft.rfftfreq(n, 1.0 / sr)
    for i in range(count):
        seg = d[i * m:i * m + n].astype(np.float64)
        db[i] = 20 * np.log10(np.sqrt(np.mean(seg * seg)) + 1e-9)
        zcr[i] = np.mean(np.abs(np.diff(np.sign(seg))) > 0)
        p = np.abs(np.fft.rfft(seg * window)) ** 2
        p = p[1:] + 1e-12
        tot = p.sum()
        cen[i] = float((freqs[1:] * p).sum() / tot) if tot > 0 else 0.0
    return db, zcr, cen, hop


def mask_runs(mask, hop, bridge=1):
    """Fill `bridge`-frame holes and return [(start, end, i0, i1)] in seconds."""
    m = mask.copy()
    for _ in range(bridge):
        for i in range(1, len(m) - 1):
            if not m[i] and m[i - 1] and m[i + 1]:
                m[i] = True
    out = []
    i = 0
    while i < len(m):
        if m[i]:
            j = i
            while j < len(m) and m[j]:
                j += 1
            out.append((i * hop, j * hop, i, j))
            i = j
        else:
            i += 1
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="src", required=True)
    ap.add_argument("--out", dest="dst", required=True)
    ap.add_argument("--min", dest="min_dur", type=float, default=0.12)
    ap.add_argument("--max", dest="max_dur", type=float, default=0.90)
    ap.add_argument("--breath-db", dest="breath_db", type=float, nargs=2, default=[-54.0, -34.0])
    ap.add_argument("--breath-cen", dest="breath_cen", type=float, default=1000.0)
    ap.add_argument("--breath-zcr", dest="breath_zcr", type=float, default=0.06)
    args = ap.parse_args()

    d, sr = read_wav(args.src)
    db, zcr, cen, hop = frame_features(d, sr)
    total = len(d) / float(sr)

    bm = ((db >= args.breath_db[0]) & (db <= args.breath_db[1])
          & (cen >= args.breath_cen) & (zcr >= args.breath_zcr))
    items = []
    for (a, b, i0, i1) in mask_runs(bm, hop, bridge=1):
        if not (args.min_dur <= (b - a) <= args.max_dur):
            continue
        items.append({"start": round(a, 3), "end": round(b, 3), "dur": round(b - a, 3),
                      "kind": "breath",
                      "mean_db": round(float(db[i0:i1].mean()), 1),
                      "centroid": int(np.median(cen[i0:i1])),
                      "zcr": round(float(np.median(zcr[i0:i1])), 3)})

    items.sort(key=lambda x: x["start"])
    with open(args.dst, "w", encoding="utf-8") as fh:
        json.dump({"duration": round(total, 3), "breath": len(items), "items": items},
                  fh, ensure_ascii=False, indent=1)
    print("dur %.2fs  breath %d" % (total, len(items)))
    for x in items:
        print("  breath %.2f-%.2f (%.2fs) cen %dHz zcr %.2f" % (x["start"], x["end"], x["dur"],
                                                                x["centroid"], x["zcr"]))


if __name__ == "__main__":
    main()
